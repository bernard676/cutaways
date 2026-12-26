import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { ensureTopicLayerImage } from "../_shared/pipeline.ts";
import { isLayerType } from "../_shared/infographicPrompt.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, layer: LayerType }
// Lazily renders one layer variant of a topic's illustration (Exterior/Structure/Mechanical/
// Electrical/Materials/Forces) the first time a client asks for it, and returns the cached URL
// on every later call. "exterior" is just today's primary illustration -- no new render.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "image", { perHour: 10, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    if (!topicId) return jsonResponse({ error: "topicId is required" }, 400);
    if (!isLayerType(body.layer)) return jsonResponse({ error: "a valid layer is required" }, 400);

    const admin = supabaseAdmin();
    await requireOwnTopic(admin, topicId, user.id);
    const result = await ensureTopicLayerImage(admin, topicId, body.layer, user.id);
    return jsonResponse({ imageUrl: result.imageUrl, layer: body.layer }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      // Never relay the upstream provider's raw status as this function's own HTTP status --
      // a provider 401/403 (bad API key) would otherwise collide with 401 meaning "your
      // Supabase session expired" (see HttpError above) and mislead the client.
      const status = err.status === 429 || err.status >= 500 ? err.status : (err.status === 409 ? 409 : 502);
      return jsonResponse({ error: err.message }, status);
    }
    console.error("ensure-topic-layer: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
