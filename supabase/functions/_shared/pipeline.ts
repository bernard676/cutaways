import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { TOPIC_IMAGES_BUCKET } from "./supabaseAdmin.ts";
import {
  type GeneratedKnowledge,
  generateKnowledge,
  structuredKnowledge,
} from "./knowledge.ts";
import { generateImage, type GeneratedImage } from "./gemini.ts";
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

async function uploadTopicImage(
  admin: SupabaseClient,
  topicId: string,
  image: GeneratedImage,
): Promise<string> {
  const path = `${topicId}.png`;
  const { error } = await admin.storage
    .from(TOPIC_IMAGES_BUCKET)
    .upload(path, image.bytes, { contentType: image.contentType, upsert: true });
  if (error) throw error;
  return admin.storage.from(TOPIC_IMAGES_BUCKET).getPublicUrl(path).data.publicUrl;
}

// Best-effort — a failure is a no-op + a warning log.
async function detectAndStoreHotspots(
  admin: SupabaseClient,
  image: GeneratedImage,
  components: Array<{ id: string; name: string }>,
) {
  if (components.length === 0) return;
  const imageBase64 = bytesToBase64(image.bytes);
  const boxes = await detectHotspots(
    imageBase64,
    image.contentType,
    components.map((c) => c.name),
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
}): Promise<void> {
  const { admin, generationId, userId, query, parentContext } = opts;
  try {
    await setStatus(admin, generationId, "knowledge");
    const knowledge = await generateKnowledge(query, parentContext);

    await setStatus(admin, generationId, "components");
    const { topicId, components } = await persistKnowledge(admin, knowledge, userId);

    await setStatus(admin, generationId, "image");
    const image = await generateImage(knowledge);
    const publicUrl = await uploadTopicImage(admin, topicId, image);
    await admin
      .from("visualpedia_topics")
      .update({ image_url: publicUrl, image_storage_path: `${topicId}.png` })
      .eq("id", topicId);

    await detectAndStoreHotspots(admin, image, components);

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

// Port of ensureTopicImage — backfills an image for a topic that ended up without one.
export async function ensureTopicImage(
  admin: SupabaseClient,
  topicId: string,
): Promise<{ imageUrl: string; alreadyHadImage: boolean }> {
  const { data: topic, error } = await admin
    .from("visualpedia_topics")
    .select("*")
    .eq("id", topicId)
    .single();
  if (error || !topic) {
    throw new ApiError("Topic not found", "generation", "Loupe", 404, false);
  }
  if (topic.image_url) {
    return { imageUrl: topic.image_url, alreadyHadImage: true };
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

  const image = await generateImage(knowledge);
  const publicUrl = await uploadTopicImage(admin, topicId, image);
  await admin
    .from("visualpedia_topics")
    .update({ image_url: publicUrl, image_storage_path: `${topicId}.png` })
    .eq("id", topicId);
  await detectAndStoreHotspots(
    admin,
    image,
    components.map((c) => ({ id: c.id, name: c.name })),
  );

  return { imageUrl: publicUrl, alreadyHadImage: false };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
