import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { runJobs } from "../_shared/jobs.ts";
import { generationKey } from "../_shared/slug.ts";
import { DEFAULT_ILLUSTRATION_STYLE, isIllustrationStyle } from "../_shared/infographicPrompt.ts";
import { assertCleanInput } from "../_shared/contentSafety.ts";
import { GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { query: string, parentContext?: string, style?: "infographic" | "sketch" }
// Queues the topic (or joins the same search by the same person if it is still being made), returns { generationId }
// immediately (202), then works on the queue in the background -- see `_shared/jobs.ts`. The client
// polls the visualpedia_generations row (RLS select_own) mapping status -> progress.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "generate", { perHour: 10, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const query = typeof body.query === "string" ? body.query.trim() : "";
    const parentContext = typeof body.parentContext === "string"
      ? body.parentContext
      : null;
    if (!query) return jsonResponse({ error: "query is required" }, 400);
    if (query.length > 200) {
      return jsonResponse({ error: "query is too long" }, 400);
    }
    await assertCleanInput(query);
    const style = isIllustrationStyle(body.style) ? body.style : DEFAULT_ILLUSTRATION_STYLE;

    const admin = supabaseAdmin();
    const { data: generationId, error } = await admin.rpc("visualpedia_enqueue_generation", {
      p_user: user.id,
      p_query: query,
      p_parent: parentContext,
      p_style: style,
      p_key: await generationKey(query, parentContext, style),
    });
    if (error || !generationId) {
      console.error("generate: could not queue the topic", error?.message);
      return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
    }

    // Keep the worker alive past the response.
    EdgeRuntime.waitUntil(runJobs(admin));

    return jsonResponse({ generationId }, 202);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("generate: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
