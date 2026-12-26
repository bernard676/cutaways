import { ApiError, throwClean } from "./errors.ts";
import { logApiUsage } from "./apiUsage.ts";
import { throwIfKeyProblem } from "./ownKey.ts";

// Plain fetch against OpenAI's Responses API (https://api.openai.com/v1/responses).
// One model for knowledge, chat, and vision (identify + hotspots).

export const TEXT_MODEL = Deno.env.get("OPENAI_TEXT_MODEL") ?? "gpt-4.1";
const ENDPOINT = "https://api.openai.com/v1/responses";

export interface ContentBlock {
  type: string;
  text?: string;
  // deno-lint-ignore no-explicit-any
  input?: any;
}

export interface Turn {
  role: string;
  content: string;
}

// deno-lint-ignore no-explicit-any
async function callResponses(
  payload: Record<string, unknown>,
  scope: string,
  silent = false,
  userId?: string | null,
  ownKey?: string | null,
): Promise<any> {
  const key = ownKey ?? Deno.env.get("OPENAI_API_KEY");
  if (!key) {
    throw new ApiError(
      "The server is missing its OpenAI API key.",
      scope,
      "OpenAI",
      0,
      false,
    );
  }

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    // A hung request must end before the Edge worker does (150 s), so the job can be retried.
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const body = await res.text();
    if (ownKey) throwIfKeyProblem(res.status, body);
    throwClean({
      scope,
      provider: "OpenAI",
      status: res.status,
      url: ENDPOINT,
      body,
      silent,
    });
  }

  const json = await res.json();
  const usage = json?.usage;
  // These rows feed Loupe's daily budget, so what someone pays for themselves stays out.
  if (usage && !ownKey) {
    await logApiUsage({
      userId,
      scope,
      model: TEXT_MODEL,
      kind: "text",
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
    });
  }
  return json;
}

// deno-lint-ignore no-explicit-any
function extractBlocks(json: any): ContentBlock[] {
  const output: Array<Record<string, unknown>> = Array.isArray(json?.output) ? json.output : [];
  const blocks: ContentBlock[] = [];
  for (const item of output) {
    if (item.type === "message") {
      const parts: Array<Record<string, unknown>> = Array.isArray(item.content)
        ? (item.content as Array<Record<string, unknown>>)
        : [];
      for (const p of parts) {
        if (p.type === "output_text" && typeof p.text === "string") {
          blocks.push({ type: "text", text: p.text });
        }
      }
    } else if (item.type === "function_call") {
      let input: unknown = null;
      try {
        input = JSON.parse(typeof item.arguments === "string" ? item.arguments : "{}");
      } catch {
        input = null;
      }
      blocks.push({ type: "tool_use", input });
    }
  }
  return blocks;
}

// Plain multi-turn text conversation (chat, explain). No structured output.
export async function messages(
  opts: { system?: string; turns: Turn[]; maxTokens?: number; userId?: string | null; ownKey?: string | null },
  scope: string,
  silent = false,
): Promise<ContentBlock[]> {
  const json = await callResponses(
    {
      model: TEXT_MODEL,
      ...(opts.system ? { instructions: opts.system } : {}),
      input: opts.turns.map((t) => ({ role: t.role, content: t.content })),
      max_output_tokens: opts.maxTokens ?? 1024,
    },
    scope,
    silent,
    opts.userId,
    opts.ownKey,
  );
  return extractBlocks(json);
}

// Models sometimes wrap JSON in prose or a ```json fence despite the instruction.
export function extractJSON(text: string): string {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

// "Send an image + a prompt, get JSON back" — port of Loupe's AI/VisionClient.swift.
export async function visionAskJSON(opts: {
  scope: string;
  prompt: string;
  imageBase64: string;
  contentType: string;
  silent?: boolean;
  userId?: string | null;
  ownKey?: string | null;
  // deno-lint-ignore no-explicit-any
}): Promise<any | null> {
  const json = await callResponses(
    {
      model: TEXT_MODEL,
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: `${opts.prompt}\n\nReturn only the raw JSON object.` },
            {
              type: "input_image",
              image_url: `data:${opts.contentType};base64,${opts.imageBase64}`,
              detail: "high",
            },
          ],
        },
      ],
      max_output_tokens: 1024,
    },
    opts.scope,
    opts.silent,
    opts.userId,
    opts.ownKey,
  );

  const text = extractBlocks(json).find((b) => b.type === "text")?.text;
  if (!text) return null;
  try {
    return JSON.parse(extractJSON(text));
  } catch {
    return null;
  }
}

// "Send text + an optional image/PDF attachment, force a tool call, get structured JSON back."
// Used by knowledge generation and the notebook pipeline (pdf/image/text sources) alike.
export async function askForStructuredJSON(opts: {
  scope: string;
  system?: string;
  textPrompt: string;
  attachment?: { type: "image" | "document"; mediaType: string; base64: string };
  tool: { name: string; description: string; input_schema: unknown };
  silent?: boolean;
  maxTokens?: number;
  userId?: string | null;
  ownKey?: string | null;
  // deno-lint-ignore no-explicit-any
}): Promise<any | null> {
  const content: Array<Record<string, unknown>> = [{ type: "input_text", text: opts.textPrompt }];
  if (opts.attachment) {
    const dataUrl = `data:${opts.attachment.mediaType};base64,${opts.attachment.base64}`;
    content.push(
      opts.attachment.type === "image"
        ? { type: "input_image", image_url: dataUrl, detail: "high" }
        : { type: "input_file", filename: "attachment.pdf", file_data: dataUrl },
    );
  }

  const json = await callResponses(
    {
      model: TEXT_MODEL,
      ...(opts.system ? { instructions: opts.system } : {}),
      input: [{ role: "user", content }],
      tools: [
        {
          type: "function",
          name: opts.tool.name,
          description: opts.tool.description,
          parameters: opts.tool.input_schema,
          strict: true,
        },
      ],
      tool_choice: { type: "function", name: opts.tool.name },
      max_output_tokens: opts.maxTokens ?? 4096,
    },
    opts.scope,
    opts.silent,
    opts.userId,
    opts.ownKey,
  );

  const toolUse = extractBlocks(json).find((b) => b.type === "tool_use" && b.input);
  return toolUse?.input ?? null;
}
