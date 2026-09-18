import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { enforce } from "../_shared/rateLimit.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { generateIllustrationSpecs, type FocusExcerpt } from "../_shared/illustrationSpec.ts";
import { runNotebookIllustrationPipeline } from "../_shared/notebookIllustrationPipeline.ts";
import { DEFAULT_ILLUSTRATION_STYLE, isIllustrationStyle } from "../_shared/infographicPrompt.ts";
import { GENERIC_ERROR_MESSAGE } from "../_shared/errors.ts";

// POST { itemId: string, focus?: { kind: "section"|"keyConcept"|"flashcard", index: number }, style?: "infographic" | "sketch" }
// Manual mode (focus given): identifies + generates exactly one illustration for that specific
// card. Auto mode (no focus): scans the whole note and generates up to 3. Either way: identify
// what's illustratable via Claude (illustrationSpec.ts), insert queued rows (service role --
// same no-client-insert posture as every other notebook table), return 202 with their ids, then
// generate each image in the background (notebookIllustrationPipeline.ts) reusing the exact
// cutaway-infographic template Topics use.

const AUTO_MAX_COUNT = 3;
const FOCUS_KINDS = new Set(["section", "keyConcept", "flashcard"]);

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    await enforce(user.id, "notebook-illustration", { perHour: 6, perDay: 20 });

    const body = await req.json().catch(() => ({}));
    const itemId = typeof body.itemId === "string" ? body.itemId : "";
    if (!itemId) return jsonResponse({ error: "itemId is required" }, 400);
    const style = isIllustrationStyle(body.style) ? body.style : DEFAULT_ILLUSTRATION_STYLE;

    const rawFocus = body.focus as { kind?: unknown; index?: unknown } | undefined;
    let focusKind: string | null = null;
    let focusIndex: number | null = null;
    if (rawFocus != null) {
      focusKind = typeof rawFocus.kind === "string" ? rawFocus.kind : "";
      focusIndex = typeof rawFocus.index === "number" ? rawFocus.index : -1;
      if (!FOCUS_KINDS.has(focusKind) || focusIndex < 0) {
        return jsonResponse({ error: "Invalid focus" }, 400);
      }
    }

    const admin = supabaseAdmin();

    const { data: item } = await admin
      .from("visualpedia_notebook_items")
      .select("id, status, learning_material")
      .eq("id", itemId)
      .eq("created_by", user.id)
      .maybeSingle();
    if (!item) return jsonResponse({ error: "Notebook item not found" }, 404);
    if (item.status !== "complete" || !item.learning_material) {
      return jsonResponse({ error: "This item isn't ready to illustrate yet" }, 400);
    }
    const material = item.learning_material;

    let focus: FocusExcerpt | undefined;
    if (focusKind && focusIndex != null) {
      if (focusKind === "section") {
        const section = material.sections?.[focusIndex];
        if (!section) return jsonResponse({ error: "Section not found" }, 400);
        focus = { kind: "section", text: `${section.heading}: ${section.content}` };
      } else if (focusKind === "keyConcept") {
        const concept = material.keyConcepts?.[focusIndex];
        if (!concept) return jsonResponse({ error: "Key concept not found" }, 400);
        focus = { kind: "keyConcept", text: `${concept.term}: ${concept.definition}` };
      } else {
        const card = material.flashcards?.[focusIndex];
        if (!card) return jsonResponse({ error: "Flashcard not found" }, 400);
        focus = { kind: "flashcard", text: `${card.question} ${card.answer}` };
      }
    }

    const specs = await generateIllustrationSpecs({
      material,
      focus,
      maxCount: focus ? 1 : AUTO_MAX_COUNT,
      userId: user.id,
    });

    const jobs: Array<{ illustrationId: string; spec: typeof specs[number] }> = [];
    for (const spec of specs) {
      const { data: row, error } = await admin
        .from("visualpedia_notebook_illustrations")
        .insert({
          notebook_item_id: itemId,
          label: spec.label,
          status: "queued",
          created_by: user.id,
          image_style: style,
        })
        .select("id")
        .single();
      if (error || !row) {
        console.error("generate-notebook-illustration: could not create row", error?.message);
        continue;
      }
      jobs.push({ illustrationId: row.id as string, spec });
    }
    if (jobs.length === 0) {
      return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
    }

    EdgeRuntime.waitUntil(
      runNotebookIllustrationPipeline({ admin, userId: user.id, itemId, jobs, style }),
    );

    return jsonResponse({ illustrationIds: jobs.map((j) => j.illustrationId) }, 202);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("generate-notebook-illustration: unexpected error", String(err));
    return jsonResponse({ error: GENERIC_ERROR_MESSAGE }, 500);
  }
});
