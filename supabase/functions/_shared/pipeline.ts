import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { TOPIC_IMAGES_BUCKET } from "./supabaseAdmin.ts";
import {
  type GeneratedKnowledge,
  generateKnowledge,
  structuredKnowledge,
} from "./knowledge.ts";
import { generateImage, type GeneratedImage } from "./openaiImage.ts";
import { DEFAULT_ILLUSTRATION_STYLE, type IllustrationStyle } from "./infographicPrompt.ts";
import { detectHotspots } from "./hotspots.ts";
import { uniqueSlug } from "./slug.ts";
import { ApiError } from "./errors.ts";

// Port of Loupe's Services/GenerationPipeline.swift runGeneration() + ensureTopicImage().
// Runs the whole knowledge -> image pipeline server-side using the service role.

type GenerationStatus =
  | "understanding"
  | "knowledge"
  | "components"
  | "image"
  | "finalizing"
  | "complete"
  | "failed";

async function setStatus(
  admin: SupabaseClient,
  generationId: string,
  status: GenerationStatus,
  extra: Record<string, unknown> = {},
) {
  const { error } = await admin
    .from("visualpedia_generations")
    .update({ status, ...extra })
    .eq("id", generationId);
  if (error) {
    console.warn("generation: status update failed", { generationId, status, error: error.message });
  }
}

// Each render gets its own object (`{topicId}/{uuid}.png`) instead of overwriting a single
// `{topicId}.png` -- a regenerate used to silently replace the previous render in place, so its
// public URL never changed and clients had no way to tell a new image had landed (and no way to
// keep showing the old one). Old renders are simply left in storage; nothing reads them by a
// guessed path anymore, only via the URL the DB row (or a client that cached it) points at.
async function uploadTopicImage(
  admin: SupabaseClient,
  topicId: string,
  image: GeneratedImage,
): Promise<{ publicUrl: string; path: string }> {
  const path = `${topicId}/${crypto.randomUUID()}.png`;
  const { error } = await admin.storage
    .from(TOPIC_IMAGES_BUCKET)
    .upload(path, image.bytes, { contentType: image.contentType, upsert: false });
  if (error) throw error;
  const publicUrl = admin.storage.from(TOPIC_IMAGES_BUCKET).getPublicUrl(path).data.publicUrl;
  return { publicUrl, path };
}

// Best-effort — a failure is a no-op + a warning log.
async function detectAndStoreHotspots(
  admin: SupabaseClient,
  image: GeneratedImage,
  components: Array<{ id: string; name: string }>,
  userId?: string | null,
) {
  if (components.length === 0) return;
  const imageBase64 = bytesToBase64(image.bytes);
  const boxes = await detectHotspots(
    imageBase64,
    image.contentType,
    components.map((c) => c.name),
    userId,
  );
  for (const c of components) {
    const bbox = boxes[c.name];
    if (!bbox) continue;
    const { error } = await admin
      .from("visualpedia_components")
      .update({ metadata: { bbox } })
      .eq("id", c.id);
    if (error) console.warn("generation: hotspot metadata update failed", { component: c.name });
  }
}

async function persistKnowledge(
  admin: SupabaseClient,
  knowledge: GeneratedKnowledge,
  userId: string,
  style: IllustrationStyle,
): Promise<{ topicId: string; components: Array<{ id: string; name: string }> }> {
  const slug = await uniqueSlug(admin, knowledge.slug || knowledge.title);

  const { data: topic, error: topicErr } = await admin
    .from("visualpedia_topics")
    .insert({
      slug,
      title: knowledge.title,
      description: knowledge.description,
      domain: knowledge.domain,
      structured_knowledge: structuredKnowledge(knowledge),
      created_by: userId,
      image_style: style,
    })
    .select("id")
    .single();
  if (topicErr || !topic) {
    throw new ApiError("Failed to create topic", "generation", "Loupe", 0, false);
  }
  const topicId = topic.id as string;

  let components: Array<{ id: string; name: string }> = [];
  if (knowledge.components.length > 0) {
    const rows = knowledge.components.map((c, idx) => ({
      topic_id: topicId,
      name: c.name,
      description: c.description,
      does: c.does,
      why: c.why,
      materials: c.materials,
      sort_order: idx,
    }));
    const { data: created, error: compErr } = await admin
      .from("visualpedia_components")
      .insert(rows)
      .select("id, name");
    if (compErr || !created) throw compErr ?? new Error("component insert failed");
    components = created as Array<{ id: string; name: string }>;

    const nameToId = new Map(components.map((c) => [c.name, c.id]));
    const relRows = knowledge.relationships
      .map((r) => {
        const from = nameToId.get(r.from);
        const to = nameToId.get(r.to);
        if (!from || !to) return null;
        return {
          topic_id: topicId,
          from_component_id: from,
          to_component_id: to,
          type: r.type,
          description: r.description,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    if (relRows.length > 0) {
      const { error: relErr } = await admin
        .from("visualpedia_relationships")
        .insert(relRows);
      if (relErr) throw relErr;
    }
  }

  return { topicId, components };
}

// The full async pipeline. Runs in EdgeRuntime.waitUntil after the 202 response.
export async function runGenerationPipeline(opts: {
  admin: SupabaseClient;
  generationId: string;
  userId: string;
  query: string;
  parentContext?: string | null;
  style?: IllustrationStyle;
}): Promise<void> {
  const { admin, generationId, userId, query, parentContext, style = DEFAULT_ILLUSTRATION_STYLE } = opts;
  try {
    await setStatus(admin, generationId, "knowledge");
    const knowledge = await generateKnowledge(query, parentContext, userId);

    await setStatus(admin, generationId, "components");
    const { topicId, components } = await persistKnowledge(admin, knowledge, userId, style);

    await setStatus(admin, generationId, "image");
    const image = await generateImage(knowledge, style, userId);
    const { publicUrl, path } = await uploadTopicImage(admin, topicId, image);
    await admin
      .from("visualpedia_topics")
      .update({ image_url: publicUrl, image_storage_path: path })
      .eq("id", topicId);

    await detectAndStoreHotspots(admin, image, components, userId);

    await setStatus(admin, generationId, "finalizing");
    await setStatus(admin, generationId, "complete", { topic_id: topicId });
  } catch (err) {
    console.error("generation: pipeline failed", String(err));
    const message = err instanceof ApiError
      ? err.message
      : (err instanceof Error ? err.message : "Generation failed");
    await setStatus(admin, generationId, "failed", { error: message });
  }
}

async function loadTopicForImaging(admin: SupabaseClient, topicId: string): Promise<{
  topic: Record<string, unknown>;
  knowledge: GeneratedKnowledge;
  components: Array<{ id: string; name: string }>;
}> {
  const { data: topic, error } = await admin
    .from("visualpedia_topics")
    .select("*")
    .eq("id", topicId)
    .single();
  if (error || !topic) {
    throw new ApiError("Topic not found", "generation", "Loupe", 404, false);
  }

  const { data: componentRows } = await admin
    .from("visualpedia_components")
    .select("id, name, description, does, why, materials")
    .eq("topic_id", topicId)
    .order("sort_order", { ascending: true });
  const components = componentRows ?? [];

  const sk = topic.structured_knowledge ?? {};
  const knowledge: GeneratedKnowledge = {
    title: topic.title,
    slug: topic.slug,
    description: topic.description,
    domain: topic.domain ?? "",
    overview: sk.overview ?? "",
    materials: sk.materials ?? [],
    construction: sk.construction ?? [],
    science: sk.science ?? { principle: "", formula: "", formulaNote: "" },
    failureModes: sk.failureModes ?? [],
    sources: sk.sources ?? [],
    relatedTopicSlugs: sk.relatedTopicSlugs ?? [],
    flow: sk.flow ?? [],
    howItWorks: sk.howItWorks ?? "",
    components: components.map((c) => ({
      name: c.name,
      description: c.description,
      does: c.does,
      why: c.why,
      materials: c.materials ?? [],
    })),
    relationships: [],
    imagePrompt: (sk.overview && sk.overview.length > 0) ? sk.overview : topic.description,
  };

  return {
    topic,
    knowledge,
    components: components.map((c) => ({ id: c.id, name: c.name })),
  };
}

async function generateAndStoreTopicImage(
  admin: SupabaseClient,
  topicId: string,
  knowledge: GeneratedKnowledge,
  components: Array<{ id: string; name: string }>,
  style: IllustrationStyle,
  userId?: string | null,
): Promise<string> {
  const image = await generateImage(knowledge, style, userId);
  const { publicUrl, path } = await uploadTopicImage(admin, topicId, image);
  await admin
    .from("visualpedia_topics")
    .update({ image_url: publicUrl, image_storage_path: path, image_style: style })
    .eq("id", topicId);
  await detectAndStoreHotspots(admin, image, components, userId);
  return publicUrl;
}

// Port of ensureTopicImage — backfills an image for a topic that ended up without one. No-ops
// (returns the existing image) if the topic already has one; use regenerateTopicImage to force a
// re-render (e.g. in a different style).
export async function ensureTopicImage(
  admin: SupabaseClient,
  topicId: string,
  userId?: string | null,
): Promise<{ imageUrl: string; alreadyHadImage: boolean }> {
  const { topic, knowledge, components } = await loadTopicForImaging(admin, topicId);
  if (topic.image_url) {
    return { imageUrl: topic.image_url as string, alreadyHadImage: true };
  }

  const style: IllustrationStyle = (topic.image_style as IllustrationStyle | null) ??
    DEFAULT_ILLUSTRATION_STYLE;
  const imageUrl = await generateAndStoreTopicImage(admin, topicId, knowledge, components, style, userId);
  return { imageUrl, alreadyHadImage: false };
}

// Forces a fresh render of a topic's illustration in the given style, overwriting whatever image
// (if any) it already had, and re-detecting hotspots against the new image -- a style change can
// completely restructure the composition (e.g. "sketch"'s multi-view drawing board vs.
// "infographic"'s single cutaway), so old bounding boxes can't be reused.
export async function regenerateTopicImage(
  admin: SupabaseClient,
  topicId: string,
  style: IllustrationStyle,
  userId?: string | null,
): Promise<{ imageUrl: string }> {
  const { knowledge, components } = await loadTopicForImaging(admin, topicId);
  const imageUrl = await generateAndStoreTopicImage(admin, topicId, knowledge, components, style, userId);
  return { imageUrl };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
