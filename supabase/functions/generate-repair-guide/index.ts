import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { readOwnKey } from "../_shared/ownKey.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { askForStructuredJSON } from "../_shared/openai.ts";
import { assertCleanInput } from "../_shared/contentSafety.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, part: string }
// Generates a step-by-step repair guide for a specific part of the topic, written by the model
// itself rather than looked up from a third party -- see the Repair tab in TopicView. `part` is
// the free-text answer to "what do you want to repair?" the client collects before calling this.

const REPAIR_GUIDE_SCHEMA = {
  type: "object",
  properties: {
    relevant: { type: "boolean" },
    offTopicReason: { type: ["string", "null"] },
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
  required: [
    "relevant",
    "offTopicReason",
    "title",
    "difficulty",
    "timeRequired",
    "introduction",
    "toolsNeeded",
    "steps",
  ],
  additionalProperties: false,
};

const SYSTEM_PROMPT =
  "You are a precise, safety-conscious repair technician writing a guide inside Loupe, a " +
  "visual encyclopedia app. You are given ONE topic (the thing the user searched for/is " +
  "viewing) and a free-text description of what the user wants to repair.\n\n" +
  "STEP 1 -- relevance check (do this first, it's a hard requirement):\n" +
  "Decide whether the described part or problem genuinely belongs to THIS topic -- a " +
  "component, sub-assembly, or failure mode that is actually part of the topic as described, " +
  "even if the user's wording is vague, informal, or names a part not explicitly listed. Set " +
  "`relevant` to true whenever the request is plausibly about this topic. Set it to false ONLY " +
  "when the request is clearly about a different, unrelated thing entirely -- e.g. the topic is " +
  "a jet engine and the user describes fixing an iPhone screen, or the topic is a bicycle and " +
  "the user asks about a leaking kitchen faucet. When `relevant` is false, set `offTopicReason` " +
  "to one short, friendly sentence explaining that this doesn't look related to the current " +
  "topic and suggesting they describe a part of it instead; leave title/introduction as a short " +
  "placeholder and toolsNeeded/steps as empty arrays -- do NOT write a repair guide for the " +
  "unrelated thing. When `relevant` is true, set `offTopicReason` to null.\n\n" +
  "STEP 2 -- only if relevant is true, write the guide:\n" +
  "Write a clear, numbered step-by-step repair guide a careful beginner could follow. Be " +
  "concrete (tools, fasteners, orientation) rather than generic. Flag a step's `caution` only " +
  "when there is a real safety or damage risk (e.g. disconnecting power, handling a spring " +
  "under tension); otherwise it must be null.";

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
    const body = await req.json().catch(() => ({}));
    const ownKey = readOwnKey(body);
    await enforce(user.id, "repair-guide", { perHour: 15, perDay: 40, spends: !ownKey });

    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    const part = typeof body.part === "string" ? body.part.trim() : "";
    if (!topicId || !part) {
      return jsonResponse({ error: "topicId and part are required" }, 400);
    }
    if (part.length > 300) {
      return jsonResponse({ error: "That description is too long" }, 400);
    }
    await assertCleanInput(part);

    const admin = supabaseAdmin();
    await requireOwnTopic(admin, topicId, user.id);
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
      ownKey,
    });
    if (raw == null) return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 502);

    if (raw.relevant === false) {
      const reason = typeof raw.offTopicReason === "string" && raw.offTopicReason.trim()
        ? raw.offTopicReason.trim()
        : `That doesn't look related to "${topic.title}". Try describing a part of it instead.`;
      // 422 (not 400) -- this is a well-formed request the model declined on relevance
      // grounds, not a client input error, and it should never be treated as retryable.
      return jsonResponse({ error: reason }, 422);
    }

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
      paidBy: ownKey ? "own" : "loupe",
    }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
    }
    if (err instanceof ApiError) {
      const status = err.status === 429 || err.status >= 500 ? err.status : 502;
      return jsonResponse({ error: err.message }, status);
    }
    console.error("generate-repair-guide: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
