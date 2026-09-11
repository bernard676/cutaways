import { messages, TEXT_MODEL } from "./anthropic.ts";
import { ApiError } from "./errors.ts";

// Port of Loupe's AI/KnowledgeGenerator.swift (itself a port of src/lib/ai/llm.ts).
// Forces Claude into a single tool call so the response is always a JSON object matching
// KNOWLEDGE_JSON_SCHEMA. SYSTEM_PROMPT and the schema are load-bearing — copied verbatim.

export type RelationshipType =
  | "partOf"
  | "connectedTo"
  | "supports"
  | "transfersLoadTo"
  | "madeOf"
  | "powers"
  | "causes";

export interface Material {
  name: string;
  spec: string;
  why: string;
}
export interface ConstructionStep {
  order: number;
  title: string;
  description: string;
}
export interface Science {
  principle: string;
  formula: string;
  formulaNote: string;
}
export interface FailureMode {
  name: string;
  cause: string;
  mitigation: string;
}
export interface Source {
  title: string;
  publisher: string;
}
export interface GeneratedComponent {
  name: string;
  description: string;
  does: string;
  why: string;
  materials: string[];
}
export interface GeneratedRelationship {
  from: string;
  to: string;
  type: RelationshipType;
  description: string;
}

export interface GeneratedKnowledge {
  title: string;
  slug: string;
  description: string;
  domain: string;
  overview: string;
  materials: Material[];
  construction: ConstructionStep[];
  science: Science;
  failureModes: FailureMode[];
  sources: Source[];
  relatedTopicSlugs: string[];
  flow: string[];
  howItWorks: string;
  components: GeneratedComponent[];
  relationships: GeneratedRelationship[];
  imagePrompt: string;
}

// The sub-object persisted to visualpedia_topics.structured_knowledge (camelCase, matches the
// RN client's shape — no title/slug/description/domain/components/relationships/imagePrompt).
export function structuredKnowledge(k: GeneratedKnowledge) {
  return {
    overview: k.overview,
    materials: k.materials,
    construction: k.construction,
    science: k.science,
    failureModes: k.failureModes,
    sources: k.sources,
    relatedTopicSlugs: k.relatedTopicSlugs,
    flow: k.flow,
    howItWorks: k.howItWorks,
  };
}

// MARK: - Prompt + schema (copied verbatim from Loupe AI/KnowledgeGenerator.swift)

export const SYSTEM_PROMPT =
  `You are the knowledge engine behind Loupe, a visual encyclopedia app. A user searches for a physical object, structure, machine, biological system, or technical concept and you produce structured, accurate, textbook-quality knowledge about it -- the kind an engineering textbook, architectural reference, or museum placard would contain.

Rules:
- If the subject is a real assembly with distinct physical parts, break it into 5-10 real components (not vague categories). If the subject is already a single atomic part that doesn't meaningfully decompose further (e.g. a single bolt, a single wire), use an EMPTY components array and an empty relationships array instead of inventing sub-parts -- this is expected and correct for leaf-level topics reached by drilling into a component of something larger.
- Every relationship must reference components by their exact "name" string.
- Prefer concrete relationship types: partOf, connectedTo, supports, transfersLoadTo, madeOf, powers, causes.
- flow is a SEPARATE, simpler representation of the main causal/load path from cause to effect (or top to bottom), as a short ordered list of stage labels a reader skims in seconds -- e.g. ["People & vehicles", "Deck", "Suspender cables", "Main cable", "Towers & anchorages", "Foundations", "Bedrock / soil"]. It does not need to name every component.
- howItWorks is 2-4 paragraphs of flowing prose (separated by blank lines, no bullet points, no headings) that walks a reader through how the components function together as a system -- refer to components by the exact same "name" strings used in the components array, follow the real causal/mechanical order (what happens first, what that enables, what depends on what), and explain *why* each handoff works, not just that it happens. Write it like a knowledgeable engineer explaining the system out loud, not a labeled diagram caption.
- construction/manufacturing steps should be in real chronological order.
- science.formula should be a short real formula/equation relevant to the subject if one exists (otherwise a short defining relationship expressed as text); formulaNote briefly explains it in plain language.
- Each material needs a concrete spec (grade, strength, composition -- not just a name).
- Each failure mode needs a real physical cause and a real mitigation used in practice.
- Each source needs a real publisher/organization name (book, standard, or institution) -- do not invent URLs.
- imagePrompt is ONE sentence describing only the central 3D cutaway subject and view angle (e.g. "the reinforced-concrete foundation of a multi-story building, cut away to show footings, walls, and drainage both above and below grade") -- it gets embedded into a larger infographic template that already handles labeling, panels, and style, so do not describe layout, panels, callouts, or visual style here, and never mention photorealism or photography.
- slug must be lowercase-kebab-case and url-safe.`;

const str = { type: "string" } as const;
const strArray = { type: "array", items: { type: "string" } } as const;
// deno-lint-ignore no-explicit-any
function obj(props: Record<string, any>, required: string[]) {
  return { type: "object", properties: props, required, additionalProperties: false };
}
const relTypes = [
  "partOf",
  "connectedTo",
  "supports",
  "transfersLoadTo",
  "madeOf",
  "powers",
  "causes",
];

export const KNOWLEDGE_JSON_SCHEMA = {
  type: "object",
  properties: {
    title: str,
    slug: str,
    description: str,
    domain: str,
    overview: str,
    materials: {
      type: "array",
      items: obj({ name: str, spec: str, why: str }, ["name", "spec", "why"]),
    },
    construction: {
      type: "array",
      items: obj({ order: { type: "integer" }, title: str, description: str }, [
        "order",
        "title",
        "description",
      ]),
    },
    science: obj({ principle: str, formula: str, formulaNote: str }, [
      "principle",
      "formula",
      "formulaNote",
    ]),
    failureModes: {
      type: "array",
      items: obj({ name: str, cause: str, mitigation: str }, [
        "name",
        "cause",
        "mitigation",
      ]),
    },
    sources: {
      type: "array",
      items: obj({ title: str, publisher: str }, ["title", "publisher"]),
    },
    relatedTopicSlugs: strArray,
    flow: strArray,
    howItWorks: str,
    components: {
      type: "array",
      items: obj(
        { name: str, description: str, does: str, why: str, materials: strArray },
        ["name", "description", "does", "why", "materials"],
      ),
    },
    relationships: {
      type: "array",
      items: obj(
        {
          from: str,
          to: str,
          type: { type: "string", enum: relTypes },
          description: str,
        },
        ["from", "to", "type", "description"],
      ),
    },
    imagePrompt: str,
  },
  required: [
    "title",
    "slug",
    "description",
    "domain",
    "overview",
    "materials",
    "construction",
    "science",
    "failureModes",
    "sources",
    "relatedTopicSlugs",
    "flow",
    "howItWorks",
    "components",
    "relationships",
    "imagePrompt",
  ],
  additionalProperties: false,
};

// `context` is passed when drilling into a component of a parent topic.
export function buildUserPrompt(query: string, context?: string | null): string {
  if (!context) return `Explain how this works: ${query}`;
  return `Explain how this works: ${query}\n\n` +
    `Context: "${query}" is a component of a larger system already described as follows -- ${context} ` +
    `Keep your explanation of "${query}" consistent with that parent system (same domain conventions, ` +
    `compatible scale and materials), but still write the full structured knowledge specifically for ` +
    `"${query}" itself, drilling one level deeper into it.`;
}

export async function generateKnowledge(
  query: string,
  parentContext?: string | null,
): Promise<GeneratedKnowledge> {
  const blocks = await messages(
    {
      model: TEXT_MODEL,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      messages: [
        { role: "user", content: buildUserPrompt(query, parentContext) },
      ],
      tools: [
        {
          name: "emit_structured_knowledge",
          description: "Emit the structured knowledge for the requested topic.",
          input_schema: KNOWLEDGE_JSON_SCHEMA,
        },
      ],
      tool_choice: { type: "tool", name: "emit_structured_knowledge" },
    },
    "llm",
  );

  const toolUse = blocks.find((b) => b.type === "tool_use" && b.input);
  if (!toolUse?.input) {
    throw new ApiError(
      "Claude returned no tool call",
      "llm",
      "Anthropic",
      0,
      false,
    );
  }
  return normalizeKnowledge(toolUse.input);
}

// Defensive normalization — Claude honours the schema, but never trust it blindly before
// writing rows.
// deno-lint-ignore no-explicit-any
function normalizeKnowledge(raw: any): GeneratedKnowledge {
  const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? v : []);
  const s = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    title: s(raw.title),
    slug: s(raw.slug),
    description: s(raw.description),
    domain: s(raw.domain),
    overview: s(raw.overview),
    materials: arr<Material>(raw.materials),
    construction: arr<ConstructionStep>(raw.construction),
    science: raw.science ?? { principle: "", formula: "", formulaNote: "" },
    failureModes: arr<FailureMode>(raw.failureModes),
    sources: arr<Source>(raw.sources),
    relatedTopicSlugs: arr<string>(raw.relatedTopicSlugs),
    flow: arr<string>(raw.flow),
    howItWorks: s(raw.howItWorks),
    components: arr<GeneratedComponent>(raw.components).map((c) => ({
      name: s(c.name),
      description: s(c.description),
      does: s(c.does),
      why: s(c.why),
      materials: arr<string>(c.materials),
    })),
    relationships: arr<GeneratedRelationship>(raw.relationships).filter(
      (r) => relTypes.includes(r.type),
    ),
    imagePrompt: s(raw.imagePrompt),
  };
}
