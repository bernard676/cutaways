import { HttpError } from "./auth.ts";

// Shared input guard for every Edge Function that sends free-text the user typed straight to an
// AI call (chat messages, generate's search query, repair-guide's "what do you want to repair",
// notebook pasted text). Two layers:
//
// 1. OpenAI's Moderation API (free, fast, purpose-built) -- catches sexual/explicit, hateful,
//    harassing, violent, and self-harm content far more reliably than asking the main model to
//    police itself in a system prompt.
// 2. A small local profanity word-list -- moderation is tuned for genuinely harmful content and
//    often lets plain swearing through, so this catches the gap.
//
// Fails OPEN on infra errors (network/API issues never block a legitimate request), but fails
// CLOSED (throws) on an actual flag -- refusing a bad request is the whole point.

const MODERATION_ENDPOINT = "https://api.openai.com/v1/moderations";

// Deliberately short and conservative -- unambiguous profanity only, to avoid false-positiving
// on legitimate technical terms (e.g. "shaft", "member", "packing gland" are all real mechanical
// terms). Word-boundary matched, case-insensitive.
const PROFANITY = [
  "fuck", "shit", "bitch", "asshole", "bastard", "cunt", "dick", "piss",
  "slut", "whore", "nigger", "faggot", "retard",
];
const PROFANITY_PATTERN = new RegExp(`\\b(${PROFANITY.join("|")})\\w*`, "i");

function containsProfanity(text: string): boolean {
  return PROFANITY_PATTERN.test(text);
}

async function isFlaggedByModeration(text: string): Promise<boolean> {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key || !text.trim()) return false;
  try {
    const res = await fetch(MODERATION_ENDPOINT, {
      method: "POST",
      headers: { "Authorization": `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "omni-moderation-latest", input: text }),
    });
    if (!res.ok) return false;
    const json = await res.json();
    return json?.results?.[0]?.flagged === true;
  } catch (err) {
    console.warn("contentSafety: moderation call failed, failing open", String(err));
    return false;
  }
}

/// Throws HttpError(422) if `text` contains profanity or trips OpenAI's moderation categories
/// (sexual, hate, harassment, violence, self-harm, ...). Call this on every piece of free text a
/// user types that reaches an AI call, before spending any tokens on the real request.
export async function assertCleanInput(text: string): Promise<void> {
  if (containsProfanity(text)) {
    throw new HttpError(422, "Let's keep this appropriate — please rephrase without profanity.");
  }
  if (await isFlaggedByModeration(text)) {
    throw new HttpError(
      422,
      "That doesn't look like something we can help with here — please rephrase.",
    );
  }
}
