import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

// Port of Loupe's Services/Slug.swift + GenerationPipeline.uniqueSlug.

// lowercase, non-ASCII-alphanumeric runs -> "-", trimmed of leading/trailing "-".
export function makeSlug(text: string): string {
  const lowered = text.toLowerCase().trim();
  let out = "";
  let lastWasDash = false;
  for (const ch of lowered) {
    if (/[a-z0-9]/.test(ch)) {
      out += ch;
      lastWasDash = false;
    } else if (!lastWasDash) {
      out += "-";
      lastWasDash = true;
    }
  }
  return out.replace(/^-+/, "").replace(/-+$/, "");
}

// Finds a slug not already taken in visualpedia_topics, appending -2, -3, ... on collision.
export async function uniqueSlug(
  admin: SupabaseClient,
  base: string,
): Promise<string> {
  const normalized = makeSlug(base);
  let candidate = normalized || `topic-${Math.floor(Date.now() / 1000)}`;
  let suffix = 1;
  // Guard against a pathological loop; 500 duplicate titles is not a real case.
  while (suffix < 500) {
    const { data, error } = await admin
      .from("visualpedia_topics")
      .select("id")
      .eq("slug", candidate)
      .limit(1);
    if (error) throw error;
    if (!data || data.length === 0) return candidate;
    suffix += 1;
    candidate = `${normalized}-${suffix}`;
  }
  return `${normalized}-${Date.now()}`;
}

// The same person searching twice with the same key gets one topic if it is still being made. Case, spacing and
// punctuation don't make a search different; non-Latin text has no slug, so it is compared as typed.
// Hashed because a parent context can be longer than a database index allows.
export async function generationKey(
  query: string,
  parentContext: string | null,
  style: string,
): Promise<string> {
  const same = (text: string) => makeSlug(text) || text.trim().toLowerCase();
  const text = JSON.stringify([style, same(query), parentContext ? same(parentContext) : ""]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return "generate:" + [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
