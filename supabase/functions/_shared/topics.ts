import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { HttpError } from "./auth.ts";
import { TOPIC_IMAGES_BUCKET } from "./supabaseAdmin.ts";

// Topics are private. The service role skips the policy that says so, so every function that takes a
// topic id from the app checks here first. Someone else's topic looks the same as a missing one.
export async function requireOwnTopic(admin: SupabaseClient, topicId: string, userId: string): Promise<void> {
  const { data, error } = await admin.from("visualpedia_topics").select("id")
    .eq("id", topicId).eq("created_by", userId).is("hidden_at", null).maybeSingle();
  if (error) console.error("topic check failed", { topicId, error: error.message });
  if (!data) throw new HttpError(404, "This topic isn't available.");
}

const PAGE = 1000; // the most rows, and files, one request returns

// Every picture file of a person's topics. Throws if any can't be listed, so a caller never deletes the
// topics while losing track of their files.
export async function topicPictureFiles(admin: SupabaseClient, userId: string): Promise<string[]> {
  const files = new Set<string>();
  for (let from = 0;; from += PAGE) {
    const { data: topics, error } = await admin.from("visualpedia_topics").select("id, image_storage_path")
      .eq("created_by", userId).order("id").range(from, from + PAGE - 1);
    if (error) throw error;
    for (let i = 0; i < topics.length; i += 20) {
      await Promise.all(topics.slice(i, i + 20).map(async (topic) => {
        // Pictures made before October 2026 aren't in the topic's folder.
        if (topic.image_storage_path) files.add(topic.image_storage_path);
        for (let offset = 0;; offset += PAGE) {
          const { data, error } = await admin.storage.from(TOPIC_IMAGES_BUCKET)
            .list(topic.id, { limit: PAGE, offset });
          if (error) throw error;
          for (const file of data) files.add(`${topic.id}/${file.name}`);
          if (data.length < PAGE) break;
        }
      }));
    }
    if (topics.length < PAGE) return [...files];
  }
}

export async function deletePictureFiles(admin: SupabaseClient, files: string[]): Promise<void> {
  for (let i = 0; i < files.length; i += PAGE) {
    const batch = files.slice(i, i + PAGE);
    const remove = () => admin.storage.from(TOPIC_IMAGES_BUCKET).remove(batch);
    let { error } = await remove();
    if (error) ({ error } = await remove());
    if (error) console.error("picture files left behind", { count: batch.length, first: batch[0], error: error.message });
  }
}
