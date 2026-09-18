import { ApiError } from "./errors.ts";
import { askForStructuredJSON } from "./openai.ts";

// The "upload -> learning experience" schema (Notebooks). Mirrors knowledge.ts's forced
// tool-call pattern, but unlike topic generation (open-domain knowledge), this stays grounded
// in the attached source material -- it should not invent facts beyond what was uploaded.

export interface KeyConcept {
  term: string;
  definition: string;
}
export interface LearningSection {
  heading: string;
  content: string;
}
export interface Flashcard {
  question: string;
  answer: string;
}

export interface GeneratedLearningMaterial {
  title: string;
  summary: string;
  keyConcepts: KeyConcept[];
  sections: LearningSection[];
  flashcards: Flashcard[];
}

const str = { type: "string" } as const;
// deno-lint-ignore no-explicit-any
function obj(props: Record<string, any>, required: string[]) {
  return { type: "object", properties: props, required, additionalProperties: false };
}

export const LEARNING_MATERIAL_JSON_SCHEMA = {
  type: "object",
  properties: {
    title: str,
    summary: str,
    keyConcepts: {
      type: "array",
      items: obj({ term: str, definition: str }, ["term", "definition"]),
    },
    sections: {
      type: "array",
      items: obj({ heading: str, content: str }, ["heading", "content"]),
    },
    flashcards: {
      type: "array",
      items: obj({ question: str, answer: str }, ["question", "answer"]),
    },
  },
  required: ["title", "summary", "keyConcepts", "sections", "flashcards"],
  additionalProperties: false,
};

export const LEARNING_MATERIAL_SYSTEM_PROMPT =
  `You are the notebook engine behind Loupe, a visual encyclopedia app. A user has uploaded their own notes, a PDF, slides, or a photo of study material, and you turn it into structured, well-organized learning material -- the kind a good study guide would contain.

Rules:
- Stay grounded in the attached source. Summarize, organize, and clarify what is actually there -- do not invent facts, figures, or claims the source doesn't support. If the source is thin, keep the output thin rather than padding it.
- title is a short, specific name for this material (not a generic label like "Notes").
- summary is 2-4 sentences giving the reader the gist before they dig into sections.
- keyConcepts are the important terms/definitions a reader needs to know, drawn directly from the source (5-12 typical; fewer if the source doesn't support more).
- sections break the material into a logical outline (e.g. following the source's own structure/order), each with a heading and a few sentences to a short paragraph of content.
- flashcards are short question/answer pairs a reader could use to self-test on the material (0-10; it's fine to return an empty array if the source doesn't lend itself to this).`;

function buildUserPrompt(sourceType: "pdf" | "image" | "text", originalFilename?: string | null): string {
  const name = originalFilename ? ` ("${originalFilename}")` : "";
  switch (sourceType) {
    case "pdf":
      return `Turn the attached PDF${name} into structured learning material.`;
    case "image":
      return `Turn the attached photo${name} (notes, slides, or a page) into structured learning material. Read any visible text carefully before summarizing.`;
    case "text":
      return `Turn the following pasted notes into structured learning material.`;
  }
}

export async function generateLearningMaterial(opts: {
  sourceType: "pdf" | "image" | "text";
  originalFilename?: string | null;
  textContent?: string | null;
  attachment?: { type: "image" | "document"; mediaType: string; base64: string };
  userId?: string | null;
}): Promise<GeneratedLearningMaterial> {
  const prompt = opts.sourceType === "text" && opts.textContent
    ? `${buildUserPrompt(opts.sourceType, opts.originalFilename)}\n\n"""\n${opts.textContent}\n"""`
    : buildUserPrompt(opts.sourceType, opts.originalFilename);

  const raw = await askForStructuredJSON({
    scope: "notebook",
    system: LEARNING_MATERIAL_SYSTEM_PROMPT,
    textPrompt: prompt,
    attachment: opts.attachment,
    tool: {
      name: "emit_learning_material",
      description: "Emit the structured learning material for the uploaded source.",
      input_schema: LEARNING_MATERIAL_JSON_SCHEMA,
    },
    userId: opts.userId,
  });
  if (raw == null) {
    throw new ApiError("OpenAI returned no tool call", "notebook", "OpenAI", 0, false);
  }
  return normalizeLearningMaterial(raw);
}

// Defensive normalization -- never trust the raw tool input blindly before writing rows.
// deno-lint-ignore no-explicit-any
function normalizeLearningMaterial(raw: any): GeneratedLearningMaterial {
  const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? v : []);
  const s = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    title: s(raw.title),
    summary: s(raw.summary),
    keyConcepts: arr<KeyConcept>(raw.keyConcepts).map((k) => ({
      term: s(k.term),
      definition: s(k.definition),
    })),
    sections: arr<LearningSection>(raw.sections).map((sec) => ({
      heading: s(sec.heading),
      content: s(sec.content),
    })),
    flashcards: arr<Flashcard>(raw.flashcards).map((f) => ({
      question: s(f.question),
      answer: s(f.answer),
    })),
  };
}
