import { ApiError, throwClean } from "./errors.ts";
import { geminiMessages } from "./geminiText.ts";

// Port of Loupe's AI/AnthropicClient.swift. Plain fetch against the Messages API.
// `claude-sonnet-5` for knowledge, chat, and vision (identify + hotspots).

export const TEXT_MODEL = "claude-sonnet-5";
const ENDPOINT = "https://api.anthropic.com/v1/messages";

// TEMP WORKAROUND (2026-09-11): the Anthropic account is out of API credits. Until billing is
// restored, fall back to Gemini (`_shared/geminiText.ts`, same GEMINI_API_KEY as image gen) on
// a billing / quota / auth failure, or unconditionally when AI_TEXT_PROVIDER=gemini.
const FORCE_PROVIDER = (Deno.env.get("AI_TEXT_PROVIDER") ?? "").toLowerCase();

function shouldFallBackToGemini(status: number, body: string): boolean {
  const b = body.toLowerCase();
  if (
    b.includes("credit balance") ||
    b.includes("insufficient_quota") ||
    b.includes("quota") ||
    b.includes("billing")
  ) {
    return true;
  }
  return status === 401 || status === 402 || status === 403 || status === 429;
}

export interface ContentBlock {
  type: string;
  text?: string;
  // deno-lint-ignore no-explicit-any
  input?: any;
}

// deno-lint-ignore no-explicit-any
export async function messages(
  body: Record<string, unknown>,
  scope: string,
  silent = false,
): Promise<ContentBlock[]> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  const geminiAvailable = !!Deno.env.get("GEMINI_API_KEY");

  if (FORCE_PROVIDER === "gemini" && geminiAvailable) {
    return geminiMessages(body, scope, silent);
  }

  if (!key) {
    if (geminiAvailable) {
      console.warn(`[${scope}] ANTHROPIC_API_KEY not set — falling back to Gemini`);
      return geminiMessages(body, scope, silent);
    }
    throw new ApiError(
      "The server is missing its Anthropic API key.",
      scope,
      "Anthropic",
      0,
      false,
    );
  }

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text();
    if (geminiAvailable && shouldFallBackToGemini(res.status, errBody)) {
      console.warn(
        `[${scope}] Anthropic HTTP ${res.status} — falling back to Gemini. ${errBody.slice(0, 200)}`,
      );
      return geminiMessages(body, scope, silent);
    }
    throwClean({
      scope,
      provider: "Anthropic",
      status: res.status,
      url: ENDPOINT,
      body: errBody,
      silent,
    });
  }

  const json = await res.json();
  const content: ContentBlock[] = Array.isArray(json?.content) ? json.content : [];
  return content.map((b) => ({ type: b.type ?? "", text: b.text, input: b.input }));
}

// Claude sometimes wraps JSON in prose or a ```json fence despite the instruction.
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
  // deno-lint-ignore no-explicit-any
}): Promise<any | null> {
  const blocks = await messages(
    {
      model: TEXT_MODEL,
      max_tokens: 1024,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `${opts.prompt}\n\nReturn only the raw JSON object.` },
            {
              type: "image",
              source: {
                type: "base64",
                media_type: opts.contentType,
                data: opts.imageBase64,
              },
            },
          ],
        },
      ],
    },
    opts.scope,
    opts.silent,
  );

  const text = blocks.find((b) => b.type === "text")?.text;
  if (!text) return null;
  try {
    return JSON.parse(extractJSON(text));
  } catch {
    return null;
  }
}
