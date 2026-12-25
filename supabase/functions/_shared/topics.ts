import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { HttpError } from "./auth.ts";

// The service role skips the policy that hides reported topics, so every function that takes a
// topic id from the app checks here first.
export async function requireVisibleTopic(admin: SupabaseClient, topicId: string): Promise<void> {
  const { data, error } = await admin.from("visualpedia_topics").select("id")
    .eq("id", topicId).is("hidden_at", null).maybeSingle();
  if (error) console.error("topic check failed", { topicId, error: error.message });
  if (!data) throw new HttpError(404, "This topic isn't available.");
}
