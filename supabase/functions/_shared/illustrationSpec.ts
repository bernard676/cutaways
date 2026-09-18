import { ApiError } from "./errors.ts";
import { askForStructuredJSON } from "./openai.ts";
import type { GeneratedLearningMaterial } from "./learningMaterial.ts";
import type { InfographicSubject } from "./infographicPrompt.ts";

// "What can be illustrated in this note?" -- identifies one or more visual moments in a
// notebook item's learning material and shapes each into an InfographicSubject so the exact
// same cutaway-infographic template Topics use (infographicPrompt.ts) can render it, even
// though notebook content is arbitrary (not every note has literal materials/construction).

export interface IllustrationSpec extends InfographicSubject {
  label: string;
}

export interface FocusExcerpt {
  kind: "section" | "keyConcept" | "flashcard";
  text: string;
}

const str = { type: "string" } as const;
// deno-lint-ignore no-explicit-any
function obj(props: Record<string, any>, required: string[]) {
  return { type: "object", properties: props, required, additionalProperties: false };
}

const ILLUSTRATION_ITEM_SCHEMA = obj(
  {
    label: str,
    imagePrompt: str,
    components: {
      type: "array",
      items: obj({ name: str, does: str }, ["name", "does"]),
    },
    materials: {
      type: "array",
      items: obj({ name: str, spec: str, why: str }, ["name", "spec", "why"]),
    },
    construction: {
      type: "array",
      items: obj({ order: { type: "integer" }, title: str }, ["order", "title"]),
    },
  },
  ["label", "imagePrompt", "components", "materials", "construction"],
);

const ILLUSTRATION_SPEC_SCHEMA = {
  type: "object",
  properties: { illustrations: { type: "array", items: ILLUSTRATION_ITEM_SCHEMA } },
  required: ["illustrations"],
  additionalProperties: false,
};

const SYSTEM_PROMPT =
  `You identify what in a set of study notes is worth turning into a labeled technical cutaway illustration -- the kind of diagram an engineering textbook or science museum exhibit would use.

Rules:
- imagePrompt is ONE sentence describing only the central visual subject and view angle (e.g. "a cross-section of a plant leaf showing the path of light into a chloroplast" or "a cutaway of a mitochondrion showing the electron transport chain across its inner membrane"). If the subject is conceptual rather than a physical object (e.g. a historical event, a process, an abstract relationship), describe a concrete scene or diagram that visualizes it instead of describing the abstraction directly.
- components are the 3-8 distinct labelable parts/stages/elements visible in that scene, each with a short "does" phrase. For a physical subject these are literal parts; for a conceptual subject use the diagram's own distinct visual regions or stages (e.g. steps in a process, factions in an event, stages of a cycle).
- materials are physical materials actually present in the scene (name, a short spec, and why) -- return an EMPTY array if the subject has no real physical materials to render (e.g. a purely abstract or historical scene).
- construction is an ordered sequence of steps/stages ONLY if the subject genuinely has a chronological or causal sequence worth showing as a numbered list (e.g. a biological cycle, a historical timeline, a build process) -- return an EMPTY array otherwise.
- label is a short (3-6 word) human-readable name for this illustration, for a picker UI.
- Every field must stay strictly grounded in the note content given -- do not introduce facts the note doesn't support.`;

function buildContext(material: GeneratedLearningMaterial): string {
  const sections = material.sections.map((s) => `### ${s.heading}\n${s.content}`).join("\n\n");
  const concepts = material.keyConcepts.map((k) => `- ${k.term}: ${k.definition}`).join("\n");
  return `Title: ${material.title}\nSummary: ${material.summary}\n\nKey concepts:\n${concepts}\n\nSections:\n${sections}`;
}

export async function generateIllustrationSpecs(opts: {
  material: GeneratedLearningMaterial;
  focus?: FocusExcerpt;
  maxCount: number;
  userId?: string | null;
}): Promise<IllustrationSpec[]> {
  const context = buildContext(opts.material);
  const prompt = opts.focus
    ? `${context}\n\nFocus specifically on this excerpt and propose exactly 1 illustration for it, using the rest of the note only for context:\n"""\n${opts.focus.text}\n"""`
    : `${context}\n\nScan this whole note and propose up to ${opts.maxCount} of its most illustratable moments (fewer if the note doesn't support that many distinct visual ideas).`;

  const raw = await askForStructuredJSON({
    scope: "notebook-illustration",
    system: SYSTEM_PROMPT,
    textPrompt: prompt,
    tool: {
      name: "emit_illustration_specs",
      description: "Emit the illustration ideas for this note.",
      input_schema: ILLUSTRATION_SPEC_SCHEMA,
    },
    maxTokens: 3072,
    userId: opts.userId,
  });
  if (raw == null) {
    throw new ApiError("OpenAI returned no tool call", "notebook-illustration", "OpenAI", 0, false);
  }

  const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? v : []);
  const s = (v: unknown): string => (typeof v === "string" ? v : "");
  const list = arr<Record<string, unknown>>(raw.illustrations)
    .slice(0, opts.focus ? 1 : opts.maxCount)
    .map((item) => ({
      label: s(item.label),
      imagePrompt: s(item.imagePrompt),
      components: arr<{ name: unknown; does: unknown }>(item.components).map((c) => ({
        name: s(c.name),
        does: s(c.does),
      })),
      materials: arr<{ name: unknown; spec: unknown; why: unknown }>(item.materials).map((m) => ({
        name: s(m.name),
        spec: s(m.spec),
        why: s(m.why),
      })),
      construction: arr<{ order: unknown; title: unknown }>(item.construction).map((c, idx) => ({
        order: typeof c.order === "number" ? c.order : idx + 1,
        title: s(c.title),
      })),
    }))
    .filter((spec) => spec.imagePrompt.length > 0);

  if (list.length === 0) {
    throw new ApiError(
      "Couldn't find anything illustratable in that note",
      "notebook-illustration", "OpenAI", 0, false,
    );
  }
  return list;
}
