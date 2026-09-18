import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { askForStructuredJSON } from "../_shared/openai.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, part: string }
// Generates a step-by-step repair guide for a specific part of the topic, written by the model
// itself rather than looked up from a third party -- see the Repair tab in TopicView. `part` is
// the free-text answer to "what do you want to repair?" the client collects before calling this.

const REPAIR_GUIDE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    difficulty: { type: "string", enum: ["Easy", "Moderate", "Difficult"] },
    timeRequired: { type: "string" },
    introduction: { type: "string" },
    toolsNeeded: { type: "array", items: { type: "string" } },
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          instruction: { type: "string" },
          caution: { type: ["string", "null"] },
        },
        required: ["instruction", "caution"],
        additionalProperties: false,
      },
    },
  },
  required: ["title", "difficulty", "timeRequired", "introduction", "toolsNeeded", "steps"],
  additionalProperties: false,
};

const SYSTEM_PROMPT =
  "You are a precise, safety-conscious repair technician writing a guide inside Loupe, a " +
  "visual encyclopedia app. Given a thing and the specific part the user wants to repair, write " +
  "a clear, numbered step-by-step repair guide a careful beginner could follow. Be concrete " +
  "(tools, fasteners, orientation) rather than generic. Flag a step's `caution` only when there " +
  "is a real safety or damage risk (e.g. disconnecting power, handling a spring under tension); " +
  "otherwise it must be null. If the described part or repair doesn't make sense for this topic, " +
  "still do your best to produce a plausible general guide rather than refusing.";

// deno-lint-ignore no-explicit-any
function buildPrompt(topic: any, part: string): string {
  const overview = topic?.structured_knowledge?.overview ?? "";
  return [
    `Topic: "${topic.title}" -- ${topic.description}`,
    overview ? `Overview: ${overview}` : null,
    `The user wants to repair/fix this part or problem: "${part}"`,
    "Write the guide now.",
  ].filter(Boolean).join("\n");
}

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "repair-guide", { perHour: 15, perDay: 40 });

    const body = await req.json().catch(() => ({}));
    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    const part = typeof body.part === "string" ? body.part.trim() : "";
    if (!topicId || !part) {
      return jsonResponse({ error: "topicId and part are required" }, 400);
    }
    if (part.length > 300) {
      return jsonResponse({ error: "That description is too long" }, 400);
    }

    const admin = supabaseAdmin();
    const { data: topic } = await admin
      .from("visualpedia_topics")
      .select("title, description, structured_knowledge")
      .eq("id", topicId)
      .limit(1)
      .maybeSingle();
    if (!topic) return jsonResponse({ error: "Topic not found" }, 404);

    const raw = await askForStructuredJSON({
      scope: "repair-guide",
      system: SYSTEM_PROMPT,
      textPrompt: buildPrompt(topic, part),
      tool: {
        name: "emit_repair_guide",
        description: "Emit the structured repair guide.",
        input_schema: REPAIR_GUIDE_SCHEMA,
      },
      maxTokens: 2048,
      userId: user.id,
    });
    if (raw == null) return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 502);

    const steps = (Array.isArray(raw.steps) ? raw.steps : []).map(
      (s: { instruction?: unknown; caution?: unknown }, idx: number) => ({
        order: idx + 1,
        instruction: typeof s.instruction === "string" ? s.instruction : "",
        caution: typeof s.caution === "string" ? s.caution : null,
      }),
    );

    return jsonResponse({
      title: typeof raw.title === "string" ? raw.title : `Repairing ${part}`,
      difficulty: typeof raw.difficulty === "string" ? raw.difficulty : null,
      timeRequired: typeof raw.timeRequired === "string" ? raw.timeRequired : null,
      introduction: typeof raw.introduction === "string" ? raw.introduction : "",
      toolsNeeded: Array.isArray(raw.toolsNeeded) ? raw.toolsNeeded.filter((t: unknown) => typeof t === "string") : [],
      steps,
    }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      const status = err.status === 429 || err.status >= 500 ? err.status : 502;
      return jsonResponse({ error: err.message }, status);
    }
    console.error("generate-repair-guide: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
