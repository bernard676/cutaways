import { ApiError, throwClean } from "./errors.ts";
import { buildInfographicPrompt } from "./infographicPrompt.ts";
import type { GeneratedKnowledge } from "./knowledge.ts";

// Port of the request half of Loupe's AI/GeminiClient.swift. Gemini generateContent for the
// infographic image. "Nano Banana Pro".

export const IMAGE_MODEL = "gemini-3-pro-image-preview";

export interface GeneratedImage {
  bytes: Uint8Array;
  contentType: string;
}

export async function generateImage(
  knowledge: GeneratedKnowledge,
): Promise<GeneratedImage> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) {
    throw new ApiError(
      "The server is missing its Gemini API key.",
      "image",
      "Google Gemini (image generation)",
      0,
      false,
    );
  }

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${IMAGE_MODEL}:generateContent?key=${key}`;
  const prompt = buildInfographicPrompt(knowledge);

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
      },
    }),
  });

  if (!res.ok) {
    throwClean({
      scope: "image",
      provider: "Google Gemini (image generation)",
      status: res.status,
      url: url.split("?")[0],
      body: await res.text(),
    });
  }

  const json = await res.json();
  const parts: Array<Record<string, unknown>> =
    json?.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    const inline = (part["inlineData"] ?? part["inline_data"]) as
      | Record<string, string>
      | undefined;
    if (inline?.data) {
      const bytes = base64ToBytes(inline.data);
      const contentType = inline.mimeType ?? inline.mime_type ?? "image/png";
      return { bytes, contentType };
    }
  }

  throw new ApiError(
    "Gemini returned no image data",
    "image",
    "Google Gemini (image generation)",
    res.status,
    false,
  );
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
