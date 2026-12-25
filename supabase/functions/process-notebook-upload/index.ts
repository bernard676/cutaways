import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { runNotebookPipeline } from "../_shared/notebookPipeline.ts";
import { assertCleanInput } from "../_shared/contentSafety.ts";
import { GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { notebookId: string, sourceType: "pdf"|"image"|"text", storagePath?: string,
//        originalFilename?: string, textContent?: string }
// Registers a notebook item (service role -- the client has no insert policy on
// visualpedia_notebook_items, see 20260913180000_notebooks.sql) and returns { itemId }
// immediately (202), then extracts + structures the source into learning material in the
// background. The client polls the item row (RLS select_own).

const SOURCE_TYPES = new Set(["pdf", "image", "text"]);
const MAX_TEXT_LEN = 20000;

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "notebook-upload", { perHour: 10, perDay: 30 });

    const body = await req.json().catch(() => ({}));
    const notebookId = typeof body.notebookId === "string" ? body.notebookId : "";
    const sourceType = typeof body.sourceType === "string" ? body.sourceType : "";
    const storagePath = typeof body.storagePath === "string" ? body.storagePath : null;
    const originalFilename = typeof body.originalFilename === "string" ? body.originalFilename : null;
    const textContent = typeof body.textContent === "string" ? body.textContent.trim() : null;

    if (!notebookId) return jsonResponse({ error: "notebookId is required" }, 400);
    if (!SOURCE_TYPES.has(sourceType)) return jsonResponse({ error: "Unsupported source type" }, 400);
    if (sourceType === "text") {
      if (!textContent) return jsonResponse({ error: "textContent is required" }, 400);
      if (textContent.length > MAX_TEXT_LEN) {
        return jsonResponse({ error: "That's too much text to paste at once." }, 400);
      }
      await assertCleanInput(textContent);
    } else {
      if (!storagePath) return jsonResponse({ error: "storagePath is required" }, 400);
      if (!storagePath.startsWith(`${user.id}/`)) {
        return jsonResponse({ error: "storagePath must be under your own folder" }, 403);
      }
    }

    const admin = supabaseAdmin();

    const { data: notebook } = await admin
      .from("visualpedia_notebooks")
      .select("id")
      .eq("id", notebookId)
      .eq("created_by", user.id)
      .maybeSingle();
    if (!notebook) return jsonResponse({ error: "Notebook not found" }, 404);

    const { data: item, error } = await admin
      .from("visualpedia_notebook_items")
      .insert({
        notebook_id: notebookId,
        source_type: sourceType,
        original_filename: originalFilename,
        storage_path: storagePath,
        status: "queued",
        created_by: user.id,
      })
      .select("id")
      .single();
    if (error || !item) {
      console.error("process-notebook-upload: could not create item row", error?.message);
      return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
    }

    const itemId = item.id as string;

    EdgeRuntime.waitUntil(
      runNotebookPipeline({
        admin,
        itemId,
        sourceType: sourceType as "pdf" | "image" | "text",
        storagePath,
        originalFilename,
        textContent,
        userId: user.id,
      }),
    );

    return jsonResponse({ itemId }, 202);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("process-notebook-upload: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
