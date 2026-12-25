import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { runGenerationPipeline } from "../_shared/pipeline.ts";
import { DEFAULT_ILLUSTRATION_STYLE, isIllustrationStyle } from "../_shared/infographicPrompt.ts";
import { assertCleanInput } from "../_shared/contentSafety.ts";
import { GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { query: string, parentContext?: string, style?: "infographic" | "sketch" }
// Inserts a visualpedia_generations row, returns { generationId } immediately (202), then runs
// the knowledge -> components -> image -> hotspots pipeline in the background. The client polls
// the generations row (GET via PostgREST, RLS select_own) mapping status -> progress.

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
    const { data: generation, error } = await admin
      .from("visualpedia_generations")
      .insert({ query, created_by: user.id, status: "understanding", style })
      .select("id")
      .single();
    if (error || !generation) {
      console.error("generate: could not create generations row", error?.message);
      return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
    }

    const generationId = generation.id as string;

    // Keep the worker alive past the response.
    EdgeRuntime.waitUntil(
      runGenerationPipeline({
        admin,
        generationId,
        userId: user.id,
        query,
        parentContext,
        style,
      }),
    );

    return jsonResponse({ generationId }, 202);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("generate: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
