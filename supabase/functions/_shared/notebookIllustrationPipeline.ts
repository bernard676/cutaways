import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { NOTEBOOK_ILLUSTRATIONS_BUCKET } from "./supabaseAdmin.ts";
import { generateImage } from "./openaiImage.ts";
import { DEFAULT_ILLUSTRATION_STYLE, type IllustrationStyle } from "./infographicPrompt.ts";
import type { IllustrationSpec } from "./illustrationSpec.ts";
import { ApiError } from "./errors.ts";

// Runs in EdgeRuntime.waitUntil after the 202 response from generate-notebook-illustration.
// Generates each spec's image sequentially (not in parallel) -- deliberate: keeps this well
// inside the Edge Function wall-clock budget even at the max illustration count, and avoids
// bursting OpenAI with concurrent requests for one user action.

type Status = "queued" | "generating" | "complete" | "failed";

async function setStatus(
  admin: SupabaseClient,
  illustrationId: string,
  status: Status,
  extra: Record<string, unknown> = {},
) {
  const { error } = await admin
    .from("visualpedia_notebook_illustrations")
    .update({ status, ...extra })
    .eq("id", illustrationId);
  if (error) {
    console.warn("notebook-illustration: status update failed", { illustrationId, status, error: error.message });
  }
}

export async function runNotebookIllustrationPipeline(opts: {
  admin: SupabaseClient;
  userId: string;
  itemId: string;
  jobs: Array<{ illustrationId: string; spec: IllustrationSpec }>;
  style?: IllustrationStyle;
}): Promise<void> {
  const { admin, userId, itemId, jobs, style = DEFAULT_ILLUSTRATION_STYLE } = opts;
  for (const { illustrationId, spec } of jobs) {
    try {
      await setStatus(admin, illustrationId, "generating");
      const image = await generateImage(spec, style, userId);
      const path = `${userId}/${itemId}/${illustrationId}.webp`;
      const { error: uploadError } = await admin.storage
        .from(NOTEBOOK_ILLUSTRATIONS_BUCKET)
        .upload(path, image.bytes, { contentType: image.contentType, upsert: true });
      if (uploadError) throw uploadError;
      await setStatus(admin, illustrationId, "complete", { image_storage_path: path });
    } catch (err) {
      console.error("notebook-illustration: generation failed", String(err));
      const message = err instanceof ApiError
        ? err.message
        : (err instanceof Error ? err.message : "Illustration generation failed");
      await setStatus(admin, illustrationId, "failed", { error: message });
    }
  }
}
