import { ApiError, extractJSONText, throwClean } from "./errors.ts";

// TEMP WORKAROUND (2026-09-11): text/vision fallback provider.
//
// The Anthropic account is out of API credits ("Your credit balance is too low"), which takes
// down generate / chat / identify / hotspots. `_shared/anthropic.ts:messages()` now falls back
// here on a billing / quota / auth failure (or when AI_TEXT_PROVIDER=gemini forces it). Uses
// the same GEMINI_API_KEY that already powers image generation — no new secret required.
//
// Remove this file + the fallback wiring in anthropic.ts once Anthropic billing is restored.

const TEXT_MODEL = Deno.env.get("GEMINI_TEXT_MODEL") ?? "gemini-flash-latest";
const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// deno-lint-ignore no-explicit-any
type AnthBlock = { type: string; text?: string; source?: any };
type AnthContent = string | AnthBlock[];
interface AnthMsg { role: string; content: AnthContent }

function toParts(content: AnthContent): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ text: content }];
  return content.map((b) => {
    if (b.type === "image" && b.source?.data) {
      return {
        inlineData: {
          mimeType: b.source.media_type ?? b.source.mediaType ?? "image/jpeg",
          data: b.source.data,
        },
      };
    }
    return { text: b.text ?? "" };
  });
}

// deno-lint-ignore no-explicit-any
export async function geminiMessages(
  body: Record<string, unknown>,
  scope: string,
  silent = false,
): Promise<Array<{ type: string; text?: string; input?: any }>> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) {
    throw new ApiError(
      "The server is missing its Gemini API key.",
      scope,
      "Google Gemini",
      0,
      false,
    );
  }

  const msgs = (body.messages as AnthMsg[]) ?? [];
  const contents = msgs.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: toParts(m.content),
  }));

  const tools = body.tools as Array<{ input_schema?: unknown }> | undefined;
  const forcedTool = Array.isArray(tools) && tools.length > 0;

  const systemLines: string[] = [];
  if (typeof body.system === "string" && body.system) systemLines.push(body.system);
  if (forcedTool && tools![0].input_schema) {
    // Inline the schema as text rather than fighting Gemini's OpenAPI-subset responseSchema.
    // The callers all re-normalize the parsed object defensively.
    systemLines.push(
      "Respond with ONLY a single minified JSON object — no prose, no explanation, no " +
        "markdown code fences — that conforms to this JSON Schema:\n" +
        JSON.stringify(tools![0].input_schema),
    );
  }

  // Headroom: Gemini flash models spend part of the output budget on internal reasoning, so a
  // tight limit can yield an empty completion. Give it plenty.
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: typeof body.max_tokens === "number"
      ? Math.min(Math.max(body.max_tokens * 2, 4096), 16384)
      : 8192,
  };
  if (forcedTool) generationConfig.responseMimeType = "application/json";

  const payload: Record<string, unknown> = { contents, generationConfig };
  if (systemLines.length > 0) {
    payload.systemInstruction = { parts: [{ text: systemLines.join("\n\n") }] };
  }

  const cleanUrl = `${BASE}/${TEXT_MODEL}:generateContent`;
  const res = await fetch(`${cleanUrl}?key=${key}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throwClean({
      scope,
      provider: "Google Gemini",
      status: res.status,
      url: cleanUrl,
      body: await res.text(),
      silent,
    });
  }

  const json = await res.json();
  const parts: Array<Record<string, unknown>> =
    json?.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("")
    .trim();

  if (forcedTool) {
    let input: unknown = null;
    try {
      input = JSON.parse(extractJSONText(text));
    } catch {
      input = null;
    }
    if (input == null) {
      throw new ApiError("Gemini returned no parseable JSON", scope, "Google Gemini", res.status, false);
    }
    return [{ type: "tool_use", input }];
  }

  return [{ type: "text", text }];
}
