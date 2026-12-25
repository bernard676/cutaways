import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireVisibleTopic } from "../_shared/topics.ts";
import { ensureTopicImage } from "../_shared/jobs.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string }
// → 200 { imageUrl, alreadyHadImage, pending }
// Queues whichever pictures the topic is missing. Waits only for the main illustration; `pending` is
// how many others are still being drawn, for the client to pick up later. Any authenticated user may
// trigger this — matches the pre-hardening client behaviour.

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
    await requireVisibleTopic(admin, topicId);
    const result = await ensureTopicImage(admin, topicId, user.id);
    return jsonResponse(result, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      // Never relay the upstream provider's raw status as this function's own HTTP status --
      // a provider 401/403 (bad API key) would otherwise collide with 401 meaning "your
      // Supabase session expired" (see HttpError above) and mislead the client.
      const status = err.status === 429 || err.status >= 500 ? err.status : 502;
      return jsonResponse({ error: err.message }, status);
    }
    console.error("ensure-topic-image: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
