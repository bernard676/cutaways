import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { generateCrossSection } from "../_shared/pipeline.ts";
import { isCrossSectionOrientation } from "../_shared/infographicPrompt.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, orientation: "horizontal" | "vertical", position: number (0-1) }
// Renders a one-off section view of a topic sliced along the given plane and returns its URL.
// Not persisted anywhere on the topic (unlike ensure/regenerate-topic-image) -- purely
// exploratory. Same any-authenticated-user + per-user rate limit posture as those.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "image", { perHour: 10, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    if (!topicId) return jsonResponse({ error: "topicId is required" }, 400);
    if (!isCrossSectionOrientation(body.orientation)) {
      return jsonResponse({ error: "orientation must be \"horizontal\" or \"vertical\"" }, 400);
    }
    const position = typeof body.position === "number" ? body.position : NaN;
    if (!(position >= 0 && position <= 1)) {
      return jsonResponse({ error: "position must be a number between 0 and 1" }, 400);
    }

    const admin = supabaseAdmin();
    await requireOwnTopic(admin, topicId, user.id);
    const result = await generateCrossSection(
      admin,
      topicId,
      { orientation: body.orientation, position },
      user.id,
    );
    return jsonResponse(result, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      const status = err.status === 429 || err.status >= 500 ? err.status : 502;
      return jsonResponse({ error: err.message }, status);
    }
    console.error("generate-cross-section: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
