import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { ensureTopicImage } from "../_shared/pipeline.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string }
// Backfills an infographic for a topic that has none (a generation that died after the topic
// row but before the image). No-ops if the topic already has an image. Any authenticated user
// may trigger this — matches the pre-hardening client behaviour.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "image", { perHour: 10, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    if (!topicId) return jsonResponse({ error: "topicId is required" }, 400);

    const admin = supabaseAdmin();
    const result = await ensureTopicImage(admin, topicId);
    return jsonResponse(result, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      return jsonResponse({ error: err.message }, err.status >= 400 ? err.status : 502);
    }
    console.error("ensure-topic-image: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
