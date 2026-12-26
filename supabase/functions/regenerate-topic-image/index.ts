import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { regenerateTopicImage } from "../_shared/pipeline.ts";
import { DEFAULT_ILLUSTRATION_STYLE, isIllustrationStyle } from "../_shared/infographicPrompt.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, style?: "infographic" | "sketch" }
// Forces a fresh render of a topic's illustration in the given style, replacing whatever image
// it already had (unlike ensure-topic-image, which only backfills a missing one). Same
// any-authenticated-user + per-user rate limit posture as ensure-topic-image.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "image", { perHour: 10, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    if (!topicId) return jsonResponse({ error: "topicId is required" }, 400);
    const style = isIllustrationStyle(body.style) ? body.style : DEFAULT_ILLUSTRATION_STYLE;

    const admin = supabaseAdmin();
    await requireOwnTopic(admin, topicId, user.id);
    const result = await regenerateTopicImage(admin, topicId, style, user.id);
    return jsonResponse(result, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      // Never relay the upstream provider's raw status as this function's own HTTP status --
      // a provider 401/403 (bad API key) would otherwise collide with 401 meaning "your
      // Supabase session expired" (see HttpError above) and mislead the client. 429/5xx do
      // reflect a real retryable condition worth preserving; everything else is a bad gateway.
      const status = err.status === 429 || err.status >= 500 ? err.status : 502;
      return jsonResponse({ error: err.message }, status);
    }
    console.error("regenerate-topic-image: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
