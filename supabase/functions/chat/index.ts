import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { readOwnKey } from "../_shared/ownKey.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { requireOwnTopic } from "../_shared/topics.ts";
import { messages } from "../_shared/openai.ts";
import { assertCleanInput } from "../_shared/contentSafety.ts";
import { GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { topicId: string, message: string, componentId?: string }
// Port of Loupe's Backend/ChatRepository.swift send() + buildSystemPrompt + ChatGenerator.reply.
// Persists the user row first, calls OpenAI, persists the assistant row (or a canned apology on
// failure), returns { reply }. The message list read stays client-side (RLS select_own).

const HISTORY_LIMIT = 12;
const REPLY_FAILURE_TEXT =
  "Sorry, I couldn't answer that just now. Please try again.";
const OFF_TOPIC_REPLY =
  "Oops, I cannot answer that right now, but maybe try a new search.";

// deno-lint-ignore no-explicit-any
function buildSystemPrompt(topic: any, component: any | null): string {
  const overview = topic?.structured_knowledge?.overview ?? "";
  const lines = [
    "You are a friendly, precise technical tutor inside Loupe, a visual encyclopedia app.",
    `The user is currently viewing the topic "${topic.title}": ${topic.description}`,
    `Overview: ${overview}`,
  ];
  if (component) {
    lines.push(
      `The user has selected the component "${component.name}" (${component.description}). ` +
        `When the user says "it" or "this", assume they mean "${component.name}" unless context says otherwise.`,
    );
  }
  lines.push(
    "Answer conversationally in a few sentences. Be concrete and specific to this topic.",
    'If the user sends a greeting, small talk, or a vague message with no real question (e.g. "hi", "hello", "hey"), ' +
      "reply with a single short, friendly sentence (no more than ~15 words) inviting them to ask something specific " +
      "about this topic. Do not restate or summarize the overview, description, or components unless the user actually asks about them.",
    "Stay strictly scoped to this topic (and its components, materials, construction, and physics as shown above). " +
      "Do not answer questions about unrelated topics, people, current events, or anything outside this context, " +
      "even if the request itself is otherwise appropriate. In that case, reply with exactly this line and nothing else: " +
      `"${OFF_TOPIC_REPLY}"`,
    "If a request is harmful, unsafe, or otherwise against your usage policies, decline briefly in your own words as you normally would, " +
      "rather than using the off-topic line above.",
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
    await enforce(user.id, "chat", { perHour: 60, spends: !ownKey });

    const topicId = typeof body.topicId === "string" ? body.topicId : "";
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const componentId = typeof body.componentId === "string" ? body.componentId : null;
    if (!topicId || !message) {
      return jsonResponse({ error: "topicId and message are required" }, 400);
    }
    if (message.length > 4000) {
      return jsonResponse({ error: "message is too long" }, 400);
    }
    await assertCleanInput(message);

    const admin = supabaseAdmin();
    await requireOwnTopic(admin, topicId, user.id);

    const [topicRes, historyRes] = await Promise.all([
      admin.from("visualpedia_topics").select("*").eq("id", topicId).limit(1).maybeSingle(),
      admin
        .from("visualpedia_chat_messages")
        .select("role, content")
        .eq("topic_id", topicId)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(HISTORY_LIMIT),
    ]);

    const topic = topicRes.data;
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

    const system = buildSystemPrompt(topic, component);
    const history = (historyRes.data ?? [])
      .slice()
      .reverse()
      .map((m) => ({ role: m.role as string, content: m.content as string }));
    const turns = [...history, { role: "user", content: message }];

    // Persist the user row first.
    const { data: asked } = await admin.from("visualpedia_chat_messages").insert({
      topic_id: topicId,
      user_id: user.id,
      role: "user",
      content: message,
      component_context_id: componentId,
    }).select("id").maybeSingle();

    let reply: string;
    try {
      const blocks = await messages(
        { system, turns, maxTokens: 1024, userId: user.id, ownKey },
        "chat",
      );
      reply = blocks.find((b) => b.type === "text")?.text ?? "";
    } catch (err) {
      if (err instanceof HttpError) {
        // Their key has a problem: the app sends the question again without it.
        if (asked) await admin.from("visualpedia_chat_messages").delete().eq("id", asked.id);
        throw err;
      }
      console.error("chat: reply generation failed; persisting placeholder", String(err));
      await admin.from("visualpedia_chat_messages").insert({
        topic_id: topicId,
        user_id: user.id,
        role: "assistant",
        content: REPLY_FAILURE_TEXT,
        component_context_id: componentId,
      });
      return jsonResponse({ error: GENERIC_ERROR_MESSAGE, reply: REPLY_FAILURE_TEXT }, 502);
    }

    await admin.from("visualpedia_chat_messages").insert({
      topic_id: topicId,
      user_id: user.id,
      role: "assistant",
      content: reply,
      component_context_id: componentId,
    });

    return jsonResponse({ reply, paidBy: ownKey ? "own" : "loupe" }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status);
    }
    console.error("chat: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
