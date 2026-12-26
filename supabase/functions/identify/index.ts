import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { readOwnKey } from "../_shared/ownKey.ts";
import { visionAskJSON } from "../_shared/openai.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { imageBase64: string, contentType: string }
// Port of Loupe's AI/SubjectIdentifier.swift. OpenAI vision names the single most prominent
// subject in a photo. Returns { label, detail, alternatives }.

const PROMPT =
  `You are the visual identification step of Loupe, a visual encyclopedia of how physical things work (objects, structures, machines, mechanisms, tools, vehicles, biological systems, technical concepts).

Look at the photo and identify the single most prominent such subject in it. Respond with the canonical name a reference book would use and that a user would type into a search box - e.g. "suspension bridge", "turbofan engine", "disc brake caliper", "centrifugal pump", "human heart", "ball bearing".

Rules:
- Prefer the specific over the generic when you are confident ("turbofan engine", not "engine"), but never guess a manufacturer, model number, or product name.
- If the main subject is a person, an animal as a whole, a landscape, a screenshot, a document or page of text, a meal, artwork, or anything too blurry/ambiguous to name, set "label" to null.
- "detail" is an optional one-line elaboration (materials, type, or context you can see); null if none.
- "alternatives" is 0-4 other names it might be, best guess first.

Respond with JSON only: {"label": string | null, "detail": string | null, "alternatives": string[]}.`;

const NON_ANSWERS = new Set([
  "null", "none", "n/a", "na", "unknown", "unclear", "unidentifiable", "not sure", "nothing",
]);

function cleanLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let trimmed = value.trim().replace(/^(a|an|the)\s+/i, "").trim();
  if (!trimmed || NON_ANSWERS.has(trimmed.toLowerCase())) return null;
  return trimmed.slice(0, 80);
}

// deno-lint-ignore no-explicit-any
function normalize(raw: any): { label: string | null; detail: string | null; alternatives: string[] } {
  if (!raw || typeof raw !== "object") {
    return { label: null, detail: null, alternatives: [] };
  }
  const label = cleanLabel(raw.label);
  const alternatives = (Array.isArray(raw.alternatives) ? raw.alternatives : [])
    .map((a: unknown) => (typeof a === "string" ? a.trim() : ""))
    .filter((a: string) => a && a.toLowerCase() !== label?.toLowerCase())
    .slice(0, 4);
  const detailRaw = typeof raw.detail === "string" ? raw.detail.trim() : "";
  return {
    label,
    detail: label && detailRaw ? detailRaw : null,
    alternatives,
  };
}

// ~5 MB decoded ceiling (base64 is ~4/3 of the raw size).
const MAX_BASE64_LEN = Math.ceil((5 * 1024 * 1024 * 4) / 3);

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    const body = await req.json().catch(() => ({}));
    const ownKey = readOwnKey(body);
    await enforce(user.id, "identify", { perHour: 30, spends: !ownKey });

    const imageBase64 = typeof body.imageBase64 === "string" ? body.imageBase64 : "";
    const contentType = typeof body.contentType === "string" ? body.contentType : "image/jpeg";
    if (!imageBase64) return jsonResponse({ error: "imageBase64 is required" }, 400);
    if (imageBase64.length > MAX_BASE64_LEN) {
      return jsonResponse({ error: "Image is too large. Try a smaller photo." }, 413);
    }
    if (!/^image\/(jpeg|png|webp|gif)$/.test(contentType)) {
      return jsonResponse({ error: "Unsupported image type" }, 400);
    }

    const raw = await visionAskJSON({
      scope: "identify",
      prompt: PROMPT,
      imageBase64,
      contentType,
      userId: user.id,
      ownKey,
    });
    const result = normalize(raw);
    console.log("identify: result", {
      label: result.label ?? "nil",
      alternativeCount: result.alternatives.length,
    });
    return jsonResponse({ ...result, paidBy: ownKey ? "own" : "loupe" }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
    }
    if (err instanceof ApiError) {
      return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 502);
    }
    console.error("identify: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
