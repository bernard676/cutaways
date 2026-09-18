import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { NOTEBOOK_UPLOADS_BUCKET } from "./supabaseAdmin.ts";
import { generateLearningMaterial } from "./learningMaterial.ts";
import { ApiError } from "./errors.ts";

// Port of pipeline.ts's shape for Notebooks: runs in EdgeRuntime.waitUntil after the 202
// response from process-notebook-upload. One try/catch for the whole job, same as
// runGenerationPipeline -- no partial retry/resume.

type NotebookItemStatus = "queued" | "extracting" | "structuring" | "complete" | "failed";

async function setItemStatus(
  admin: SupabaseClient,
  itemId: string,
  status: NotebookItemStatus,
  extra: Record<string, unknown> = {},
) {
  const { error } = await admin
    .from("visualpedia_notebook_items")
    .update({ status, ...extra })
    .eq("id", itemId);
  if (error) {
    console.warn("notebook: status update failed", { itemId, status, error: error.message });
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const MEDIA_TYPE_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  heic: "image/heic",
  webp: "image/webp",
};

function mediaTypeFor(storagePath: string, sourceType: "pdf" | "image"): string {
  const ext = storagePath.split(".").pop()?.toLowerCase() ?? "";
  return MEDIA_TYPE_BY_EXT[ext] ?? (sourceType === "pdf" ? "application/pdf" : "image/jpeg");
}

export async function runNotebookPipeline(opts: {
  admin: SupabaseClient;
  itemId: string;
  sourceType: "pdf" | "image" | "text";
  storagePath?: string | null;
  originalFilename?: string | null;
  textContent?: string | null;
  userId?: string | null;
}): Promise<void> {
  const { admin, itemId, sourceType, storagePath, originalFilename, textContent, userId } = opts;
  try {
    await setItemStatus(admin, itemId, "extracting");

    // deno-lint-ignore no-explicit-any
    let attachment: any;
    if (sourceType !== "text") {
      if (!storagePath) throw new ApiError("Missing storage path", "notebook", "Loupe", 0, false);
      const { data, error } = await admin.storage
        .from(NOTEBOOK_UPLOADS_BUCKET)
        .download(storagePath);
      if (error || !data) {
        throw new ApiError("Could not read the uploaded file", "notebook", "Loupe", 0, false);
      }
      const bytes = new Uint8Array(await data.arrayBuffer());
      attachment = {
        type: sourceType === "pdf" ? "document" : "image",
        mediaType: mediaTypeFor(storagePath, sourceType),
        base64: bytesToBase64(bytes),
      };
    }

    await setItemStatus(admin, itemId, "structuring");
    const material = await generateLearningMaterial({
      sourceType,
      originalFilename,
      textContent,
      attachment,
      userId,
    });

    await setItemStatus(admin, itemId, "complete", { learning_material: material });
  } catch (err) {
    console.error("notebook: pipeline failed", String(err));
    const message = err instanceof ApiError
      ? err.message
      : (err instanceof Error ? err.message : "Processing failed");
    await setItemStatus(admin, itemId, "failed", { error: message });
  }
}
