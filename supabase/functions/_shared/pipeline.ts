import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { TOPIC_IMAGES_BUCKET } from "./supabaseAdmin.ts";
import {
  type GeneratedKnowledge,
  generateKnowledge,
  structuredKnowledge,
} from "./knowledge.ts";
import { generateCrossSectionImage, generateImage, type GeneratedImage, generateViewImage } from "./openaiImage.ts";
import {
  type CrossSectionPlane,
  DEFAULT_ILLUSTRATION_STYLE,
  DEFAULT_LAYER_TYPE,
  type IllustrationStyle,
  type LayerType,
  type PictureView,
} from "./infographicPrompt.ts";
import { detectHotspots } from "./hotspots.ts";
import { uniqueSlug } from "./slug.ts";
import { ApiError } from "./errors.ts";

// The building blocks of a topic: saving its knowledge, drawing its pictures and locating its parts.
// `jobs.ts` runs them in order through the queue.

// Each render gets its own object (`{topicId}/{uuid}.webp`) instead of overwriting a single
// `{topicId}.png` -- a regenerate used to silently replace the previous render in place, so its
// public URL never changed and clients had no way to tell a new image had landed (and no way to
// keep showing the old one). Old renders are simply left in storage; nothing reads them by a
// guessed path anymore, only via the URL the DB row (or a client that cached it) points at.
export async function uploadTopicImage(
  admin: SupabaseClient,
  topicId: string,
  image: GeneratedImage,
): Promise<{ publicUrl: string; path: string }> {
  const ext = image.contentType === "image/webp" ? "webp" : "png";
  const path = `${topicId}/${crypto.randomUUID()}.${ext}`;
  const { error } = await admin.storage
    .from(TOPIC_IMAGES_BUCKET)
    .upload(path, image.bytes, {
      contentType: image.contentType,
      upsert: false,
      cacheControl: "31536000", // a path is never reused, so phones may keep it
    });
  if (error) throw error;
  const publicUrl = admin.storage.from(TOPIC_IMAGES_BUCKET).getPublicUrl(path).data.publicUrl;
  return { publicUrl, path };
}

interface LayerImageEntry {
  url: string;
  storagePath: string;
}
type LayerImages = Partial<Record<LayerType, LayerImageEntry>>;

// Advisory lock (a claim timestamp, not a plain boolean) so two people asking for the same layer
// don't both pay for it. A claim older than the TTL is treated as abandoned.
const LAYER_RENDER_CLAIM_TTL_MS = 2 * 60 * 1000;

async function claimLayerRendering(admin: SupabaseClient, topicId: string): Promise<boolean> {
  const staleBefore = new Date(Date.now() - LAYER_RENDER_CLAIM_TTL_MS).toISOString();
  const { data, error } = await admin
    .from("visualpedia_topics")
    .update({ layer_render_claimed_at: new Date().toISOString() })
    .eq("id", topicId)
    .or(`layer_render_claimed_at.is.null,layer_render_claimed_at.lt.${staleBefore}`)
    .select("id");
  if (error) {
    console.warn("generation: layer-render claim failed", { topicId, error: error.message });
    return false;
  }
  return (data?.length ?? 0) > 0;
}

async function releaseLayerRendering(admin: SupabaseClient, topicId: string) {
  const { error } = await admin
    .from("visualpedia_topics")
    .update({ layer_render_claimed_at: null })
    .eq("id", topicId);
  if (error) console.warn("generation: layer-render release failed", { topicId, error: error.message });
}

export async function addTopicPicture(
  admin: SupabaseClient,
  topicId: string,
  image: GeneratedImage,
  opts: { style: IllustrationStyle },
): Promise<string> {
  const { publicUrl, path } = await uploadTopicImage(admin, topicId, image);
  const { error } = await admin.rpc("visualpedia_add_topic_picture", {
    p_topic: topicId,
    p_style: opts.style,
    p_orientation: null, // only pictures of older topics have one
    p_url: publicUrl,
    p_path: path,
    p_primary: true,
  });
  if (error) throw error;
  return publicUrl;
}

// Draws a topic's one picture, the isometric cutaway, and saves it on the topic.
export async function drawTopicPicture(
  admin: SupabaseClient,
  topicId: string,
  userId: string | null | undefined,
): Promise<GeneratedImage> {
  const { topic, knowledge } = await loadTopicForImaging(admin, topicId);
  const style = (topic.image_style as IllustrationStyle | null) ?? DEFAULT_ILLUSTRATION_STYLE;
  const image = await generateImage(knowledge, style, userId, DEFAULT_LAYER_TYPE, true);
  await addTopicPicture(admin, topicId, image, { style });
  return image;
}

// Draws one extra view and saves it next to the topic's own picture.
export async function drawTopicView(
  admin: SupabaseClient,
  topicId: string,
  view: PictureView,
  userId: string | null | undefined,
): Promise<void> {
  const { knowledge } = await loadTopicForImaging(admin, topicId);
  const { publicUrl, path } = await uploadTopicImage(admin, topicId, await generateViewImage(knowledge, view, userId));
  const { error } = await admin.rpc("visualpedia_add_topic_view", {
    p_topic: topicId, p_view: view, p_url: publicUrl, p_path: path,
  });
  if (error) throw error;
}

// Best-effort — a failure is a no-op + a warning log.
export async function detectAndStoreHotspots(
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

// `topicId` is the job's own id: a job that restarts halfway replaces its partial topic instead of
// leaving a duplicate behind.
export async function persistKnowledge(
  admin: SupabaseClient,
  topicId: string,
  knowledge: GeneratedKnowledge,
  userId: string | null,
  style: IllustrationStyle,
): Promise<void> {
  const { error: clearErr } = await admin.from("visualpedia_topics").delete().eq("id", topicId);
  if (clearErr) throw clearErr;
  const slug = await uniqueSlug(admin, knowledge.slug || knowledge.title);

  const { error: topicErr } = await admin
    .from("visualpedia_topics")
    .insert({
      id: topicId,
      slug,
      title: knowledge.title,
      description: knowledge.description,
      domain: knowledge.domain,
      structured_knowledge: structuredKnowledge(knowledge),
      created_by: userId,
      image_style: style,
    });
  if (topicErr) {
    console.error("generation: topic insert failed", topicErr.message);
    throw new ApiError("Failed to create topic", "generation", "Loupe", 0, true);
  }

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
    const components = created as Array<{ id: string; name: string }>;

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
}

export async function loadTopicForImaging(admin: SupabaseClient, topicId: string): Promise<{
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

// Lazily ensures one layer variant exists for this topic -- a layer is only ever generated the first time a client asks
// for it, to avoid paying for 5 extra renders nobody looks at. "exterior" is just today's
// primary illustration (no new render, no new column write); every other layer is generated
// once, cached in `layer_images`, and returned as-is on every later call. No hotspot detection
// runs for non-exterior layers -- their composition doesn't match the bboxes detected against
// the exterior render (see the X-RAY gating in TopicView).
export async function ensureTopicLayerImage(
  admin: SupabaseClient,
  topicId: string,
  layer: LayerType,
  userId?: string | null,
): Promise<{ imageUrl: string }> {
  if (layer === DEFAULT_LAYER_TYPE) {
    const { topic } = await loadTopicForImaging(admin, topicId);
    if (topic.image_url) return { imageUrl: topic.image_url as string };
    throw new ApiError("This topic has no illustration yet.", "image", "Loupe", 409, true);
  }

  const { topic, knowledge } = await loadTopicForImaging(admin, topicId);
  const primaryStyle: IllustrationStyle = (topic.image_style as IllustrationStyle | null) ??
    DEFAULT_ILLUSTRATION_STYLE;
  const existingLayerImages = (topic.layer_images as LayerImages | null) ?? {};
  const cached = existingLayerImages[layer];
  if (cached) return { imageUrl: cached.url };

  if (!(await claimLayerRendering(admin, topicId))) {
    throw new ApiError(
      "This layer is already being generated -- try again in a moment.",
      "image",
      "Loupe",
      409,
      true,
    );
  }
  try {
    const image = await generateImage(knowledge, primaryStyle, userId, layer);
    const { publicUrl, path } = await uploadTopicImage(admin, topicId, image);
    const layerImages: LayerImages = {
      ...existingLayerImages,
      [layer]: { url: publicUrl, storagePath: path },
    };
    const { error } = await admin
      .from("visualpedia_topics")
      .update({ layer_images: layerImages })
      .eq("id", topicId);
    if (error) {
      console.warn("generation: layer image store failed", { topicId, layer, error: error.message });
    }
    return { imageUrl: publicUrl };
  } finally {
    await releaseLayerRendering(admin, topicId);
  }
}

// Forces a fresh render of a topic's illustration in the given style, overwriting whatever image
// (if any) it already had in that style, re-detecting hotspots against the new image, and making
// it the topic's primary/displayed style.
export async function regenerateTopicImage(
  admin: SupabaseClient,
  topicId: string,
  style: IllustrationStyle,
  userId?: string | null,
): Promise<{ imageUrl: string }> {
  const { knowledge, components } = await loadTopicForImaging(admin, topicId);
  const image = await generateImage(knowledge, style, userId);
  const imageUrl = await addTopicPicture(admin, topicId, image, { style });
  await detectAndStoreHotspots(admin, image, components, userId);
  return { imageUrl };
}

// A one-off sectional render through a user-chosen cutting plane. Unlike ensureTopicImage /
// regenerateTopicImage, this never touches `visualpedia_topics` or hotspots -- it's an
// exploratory, parameterized render (infinite possible planes), so it's just
// uploaded to storage and its URL handed back directly. Rendered in whichever style the topic is
// currently displaying, so an exploratory slice always matches what's on screen.
export async function generateCrossSection(
  admin: SupabaseClient,
  topicId: string,
  plane: CrossSectionPlane,
  userId?: string | null,
): Promise<{ imageUrl: string }> {
  const { topic, knowledge } = await loadTopicForImaging(admin, topicId);
  const style: IllustrationStyle = (topic.image_style as IllustrationStyle | null) ?? DEFAULT_ILLUSTRATION_STYLE;
  const image = await generateCrossSectionImage(knowledge, plane, style, userId);
  const { publicUrl } = await uploadTopicImage(admin, topicId, image);
  return { imageUrl: publicUrl };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
