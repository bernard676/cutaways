import { ApiError, throwClean } from "./errors.ts";
import { logApiUsage } from "./apiUsage.ts";
import {
  buildInfographicPrompt,
  DEFAULT_ILLUSTRATION_STYLE,
  type IllustrationStyle,
  type InfographicSubject,
} from "./infographicPrompt.ts";

// Plain fetch against OpenAI's Images API for the infographic image
// (https://api.openai.com/v1/images/generations).

export const IMAGE_MODEL = Deno.env.get("OPENAI_IMAGE_MODEL") ?? "gpt-image-2.5-flare";
const ENDPOINT = "https://api.openai.com/v1/images/generations";

export interface GeneratedImage {
  bytes: Uint8Array;
  contentType: string;
}

export async function generateImage(
  knowledge: InfographicSubject,
  style: IllustrationStyle = DEFAULT_ILLUSTRATION_STYLE,
  userId?: string | null,
): Promise<GeneratedImage> {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) {
    throw new ApiError(
      "The server is missing its OpenAI API key.",
      "image",
      "OpenAI (image generation)",
      0,
      false,
    );
  }

  const prompt = buildInfographicPrompt(knowledge, style);

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: IMAGE_MODEL,
      prompt,
      size: "1536x1024",
      // "medium" -- this renders into a mobile phone screen, never viewed at native/zoomed
      // resolution, so "high"/"xhigh" fidelity is wasted spend (image-output tokens, and so
      // cost, scale steeply with quality tier).
      quality: "medium",
      background: "opaque",
    }),
  });

  if (!res.ok) {
    throwClean({
      scope: "image",
      provider: "OpenAI (image generation)",
      status: res.status,
      url: ENDPOINT,
      body: await res.text(),
    });
  }

  const json = await res.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) {
    throw new ApiError(
      "OpenAI returned no image data",
      "image",
      "OpenAI (image generation)",
      res.status,
      false,
    );
  }

  const usage = json?.usage;
  if (usage) {
    await logApiUsage({
      userId,
      scope: "image",
      model: IMAGE_MODEL,
      kind: "image",
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
    });
  }

  return { bytes: base64ToBytes(b64), contentType: "image/png" };
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
