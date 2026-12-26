import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { ensureTopicImage } from "../_shared/jobs.ts";
import { isPictureView } from "../_shared/infographicPrompt.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, view?: "oblique" | "perspective" | "exploded" | "cutaway" }
// → 200 { imageUrl }
// Returns the picture of the person's own topic, or an extra view of it, drawing it first if it is missing.
// Waits until it is ready. Drawing a view needs Loupe Plus: 402 with code `plus_required` without it,
// or `pictures_used_up` when the month's pictures are gone.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "image", { perHour: 10, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    if (!topicId) return jsonResponse({ error: "topicId is required" }, 400);
    const view = body.view ?? undefined;
    if (view !== undefined && !isPictureView(view)) return jsonResponse({ error: "a valid view is required" }, 400);

    const admin = supabaseAdmin();
    await requireOwnTopic(admin, topicId, user.id);
    const result = await ensureTopicImage(admin, topicId, user.id, view);
    return jsonResponse(result, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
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
