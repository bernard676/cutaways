import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";

// POST { topicId: string, reason: string, detail?: string }
// Files a moderation report against a topic (App Store guideline 1.2 — UGC). Validation is
// centralized here rather than relying on a raw RLS'd client insert.

const REASONS = new Set([
  "inaccurate",
  "offensive",
  "spam",
  "sexual",
  "violent",
  "other",
]);

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "report", { perHour: 20, perDay: 60, spends: false });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    const reason = typeof body.reason === "string" ? body.reason.trim().toLowerCase() : "";
    const detail = typeof body.detail === "string" ? body.detail.trim().slice(0, 2000) : null;
    if (!topicId) return jsonResponse({ error: "topicId is required" }, 400);
    if (!REASONS.has(reason)) return jsonResponse({ error: "invalid reason" }, 400);

    const admin = supabaseAdmin();

    const { data: topic } = await admin
      .from("visualpedia_topics")
      .select("id")
      .eq("id", topicId)
      .maybeSingle();
    if (!topic) return jsonResponse({ error: "Topic not found" }, 404);

    const { error } = await admin.from("visualpedia_content_reports").insert({
      topic_id: topicId,
      reporter_id: user.id,
      reason,
      detail: detail || null,
    });
    if (error) {
      console.error("report-content: insert failed", error.message);
      return jsonResponse({ error: "Could not submit the report. Please try again." }, 500);
    }

    return jsonResponse({ ok: true }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("report-content: unexpected error", String(err));
    return jsonResponse({ error: "Could not submit the report. Please try again." }, 500);
  }
});
