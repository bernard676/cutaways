import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { sendReportEmail } from "../_shared/reportEmail.ts";

// POST { topicId: string, reason: string, detail?: string }
// Files a report about one of the person's own topics and emails the moderator.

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
    await requireOwnTopic(admin, topicId, user.id);

    const { data: filed, error } = await admin.rpc("visualpedia_file_report", {
      p_topic: topicId,
      p_user: user.id,
      p_reason: reason,
      p_detail: detail || null,
    });
    if (error) {
      console.error("report-content: could not save the report", error.message);
      return jsonResponse({ error: "Could not submit the report. Please try again." }, 500);
    }
    if (!filed) return jsonResponse({ error: "This topic isn't available." }, 404);

    // Sent after the reply, so a slow mail service never holds the person up.
    if (filed.reportId) {
      EdgeRuntime.waitUntil(sendReportEmail({ ...filed, topicId, reason, detail: detail || null }));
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
