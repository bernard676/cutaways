import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { readOwnKey } from "../_shared/ownKey.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireVisibleTopic } from "../_shared/topics.ts";
import { messages } from "../_shared/openai.ts";
import { GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, level: "beginner"|"intermediate"|"expert", componentId?: string }
// Adaptive explanations: cache-first read of visualpedia_topic_explanations (shared, like the
// knowledge graph -- see 20260913180100_topic_explanations.sql), single-turn OpenAI call on a
// miss, then upsert into the cache. Single-turn / no history, unlike chat/index.ts.

const LEVELS = new Set(["beginner", "intermediate", "expert"]);

function levelInstruction(level: string): string {
  switch (level) {
    case "beginner":
      return "Explain this at a BEGINNER level: plain everyday language, no jargon (or define " +
        "any term you must use), lean on concrete analogies to familiar things. Assume no prior " +
        "background in this subject.";
    case "expert":
      return "Explain this at an EXPERT level: assume the reader already knows the basics and " +
        "the domain's standard vocabulary. Go into quantitative detail, edge cases, and " +
        "trade-offs a practitioner would care about, rather than re-explaining fundamentals.";
    default:
      return "Explain this at an INTERMEDIATE level: assume general curiosity and some " +
        "familiarity with how things work, but not domain expertise.";
  }
}

// deno-lint-ignore no-explicit-any
function buildExplainPrompt(topic: any, component: any | null, level: string): string {
  const overview = topic?.structured_knowledge?.overview ?? "";
  const lines = [
    "You are a precise technical tutor inside Loupe, a visual encyclopedia app.",
    `Topic: "${topic.title}" -- ${topic.description}`,
    `Overview: ${overview}`,
  ];
  if (component) {
    lines.push(`The reader wants this explained specifically for the component "${component.name}" (${component.description}).`);
  }
  lines.push(
    levelInstruction(level),
    "Write 2-4 short paragraphs (no headings, no bullet points) walking through how it works. " +
      "Stay strictly scoped to this topic/component -- do not discuss anything unrelated.",
  );
  return lines.join("\n");
}

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    const body = await req.json().catch(() => ({}));
    const ownKey = readOwnKey(body);
    await enforce(user.id, "explain", { perHour: 30, perDay: 120, spends: !ownKey });

    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    const level = typeof body.level === "string" ? body.level : "";
    const componentId = typeof body.componentId === "string" ? body.componentId : null;
    if (!topicId || !LEVELS.has(level)) {
      return jsonResponse({ error: "topicId and a valid level are required" }, 400);
    }

    const admin = supabaseAdmin();
    await requireVisibleTopic(admin, topicId);

    let cacheQuery = admin
      .from("visualpedia_topic_explanations")
      .select("content")
      .eq("topic_id", topicId)
      .eq("level", level);
    cacheQuery = componentId
      ? cacheQuery.eq("component_id", componentId)
      : cacheQuery.is("component_id", null);
    const { data: cached } = await cacheQuery.maybeSingle();
    if (cached?.content) {
      return jsonResponse({ content: cached.content, cached: true, paidBy: "none" }, 200);
    }

    const { data: topic } = await admin
      .from("visualpedia_topics")
      .select("*")
      .eq("id", topicId)
      .limit(1)
      .maybeSingle();
    if (!topic) return jsonResponse({ error: "Topic not found" }, 404);

    let component = null;
    if (componentId) {
      const { data } = await admin
        .from("visualpedia_components")
        .select("*")
        .eq("id", componentId)
        .limit(1)
        .maybeSingle();
      component = data;
    }

    const prompt = buildExplainPrompt(topic, component, level);
    const blocks = await messages(
      { turns: [{ role: "user", content: prompt }], maxTokens: 1024, userId: user.id, ownKey },
      "explain",
    );
    const content = blocks.find((b) => b.type === "text")?.text ?? "";
    if (!content) return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 502);

    const { error: upsertError } = await admin.from("visualpedia_topic_explanations").insert({
      topic_id: topicId,
      component_id: componentId,
      level,
      content,
    });
    if (upsertError) {
      // A concurrent request may have already inserted the same (topic, component, level) row
      // -- the unique index makes that a benign race, not a data problem. Serve our own content
      // either way since it's just as valid an answer.
      console.warn("explain: cache insert failed", upsertError.message);
    }

    return jsonResponse({ content, cached: false, paidBy: ownKey ? "own" : "loupe" }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
    }
    console.error("explain: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
