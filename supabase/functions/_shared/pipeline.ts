import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { TOPIC_IMAGES_BUCKET } from "./supabaseAdmin.ts";
import {
  type GeneratedKnowledge,
  generateKnowledge,
  structuredKnowledge,
} from "./knowledge.ts";
import { generateCrossSectionImage, generateImage, type GeneratedImage } from "./openaiImage.ts";
import {
  type CrossSectionOrientation,
  CROSS_SECTION_ORIENTATIONS,
  CROSS_SECTION_STYLES,
  type CrossSectionPlane,
  DEFAULT_CROSS_SECTION_POSITION,
  DEFAULT_ILLUSTRATION_STYLE,
  DEFAULT_LAYER_TYPE,
  ILLUSTRATION_STYLES,
  type IllustrationStyle,
  type LayerType,
} from "./infographicPrompt.ts";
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

interface StyleImageEntry {
  url: string;
  storagePath: string;
}
type StyleImages = Partial<Record<IllustrationStyle, StyleImageEntry>>;

// Advisory lock (a claim timestamp, not a plain boolean) guarding the "render whichever styles
// are missing" loop below -- without it, a client opening a topic right after generation
// completes could race the pipeline's own background render of the same missing style and pay
// for the same image twice. A stale claim (older than the TTL) is treated as abandoned rather
// than honored forever, in case the process that took it died mid-render.
const STYLE_RENDER_CLAIM_TTL_MS = 2 * 60 * 1000;

async function claimStyleRendering(admin: SupabaseClient, topicId: string): Promise<boolean> {
  const staleBefore = new Date(Date.now() - STYLE_RENDER_CLAIM_TTL_MS).toISOString();
  const { data, error } = await admin
    .from("visualpedia_topics")
    .update({ style_render_claimed_at: new Date().toISOString() })
    .eq("id", topicId)
    .or(`style_render_claimed_at.is.null,style_render_claimed_at.lt.${staleBefore}`)
    .select("id");
  if (error) {
    console.warn("generation: style-render claim failed", { topicId, error: error.message });
    return false;
  }
  return (data?.length ?? 0) > 0;
}

async function releaseStyleRendering(admin: SupabaseClient, topicId: string) {
  const { error } = await admin
    .from("visualpedia_topics")
    .update({ style_render_claimed_at: null })
    .eq("id", topicId);
  if (error) console.warn("generation: style-render release failed", { topicId, error: error.message });
}

interface LayerImageEntry {
  url: string;
  storagePath: string;
}
type LayerImages = Partial<Record<LayerType, LayerImageEntry>>;

interface CrossSectionImageEntry {
  url: string;
  storagePath: string;
}
// [style][orientation] -- the two default planes (position 0.5) pre-rendered for each style, so
// they can sit in the client's carousel unconditionally. Distinct from the arbitrary-position,
// unpersisted render a user gets from dragging the cross-section picker (generateCrossSection
// below), which never touches this.
type CrossSectionImages = Partial<Record<IllustrationStyle, Partial<Record<CrossSectionOrientation, CrossSectionImageEntry>>>>;

// Same compare-and-swap advisory-lock shape as claimStyleRendering/releaseStyleRendering, but
// against its own column -- a layer render (lazy, on first tap) and a style backfill can
// legitimately race on the same topic, and each axis's claim only needs to serialize renders
// within itself.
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

// Same compare-and-swap advisory-lock shape again, against its own column -- a cross-section
// backfill can legitimately race either the style or layer renders on the same topic.
const CROSS_SECTION_RENDER_CLAIM_TTL_MS = 2 * 60 * 1000;

async function claimCrossSectionRendering(admin: SupabaseClient, topicId: string): Promise<boolean> {
  const staleBefore = new Date(Date.now() - CROSS_SECTION_RENDER_CLAIM_TTL_MS).toISOString();
  const { data, error } = await admin
    .from("visualpedia_topics")
    .update({ cross_section_render_claimed_at: new Date().toISOString() })
    .eq("id", topicId)
    .or(`cross_section_render_claimed_at.is.null,cross_section_render_claimed_at.lt.${staleBefore}`)
    .select("id");
  if (error) {
    console.warn("generation: cross-section-render claim failed", { topicId, error: error.message });
    return false;
  }
  return (data?.length ?? 0) > 0;
}

async function releaseCrossSectionRendering(admin: SupabaseClient, topicId: string) {
  const { error } = await admin
    .from("visualpedia_topics")
    .update({ cross_section_render_claimed_at: null })
    .eq("id", topicId);
  if (error) {
    console.warn("generation: cross-section-render release failed", { topicId, error: error.message });
  }
}

// Renders every style not yet present in `existingStyleImages`, best-effort (one style's
// failure doesn't stop the others), skipping entirely if another invocation already holds the
// claim. Never touches hotspots -- those stay tied to the primary/displayed composition, and a
// style change (e.g. sketch's multi-view drawing board vs. infographic's single cutaway) would
// misplace them, see `isViewingLatestImage` on the client.
async function renderMissingStyles(
  admin: SupabaseClient,
  topicId: string,
  knowledge: GeneratedKnowledge,
  components: Array<{ id: string; name: string }>,
  existingStyleImages: StyleImages,
  primaryStyle: IllustrationStyle,
  userId?: string | null,
): Promise<void> {
  const missing = ILLUSTRATION_STYLES.filter((s) => s !== primaryStyle && !existingStyleImages[s]);
  if (missing.length === 0) return;
  if (!(await claimStyleRendering(admin, topicId))) return;
  try {
    let styleImages = existingStyleImages;
    for (const style of missing) {
      try {
        const result = await generateAndStoreTopicImage(admin, topicId, knowledge, components, style, userId, {
          isPrimary: false,
          existingStyleImages: styleImages,
        });
        styleImages = result.styleImages;
      } catch (err) {
        console.warn("generation: secondary style render failed", { topicId, style, error: String(err) });
      }
    }
  } finally {
    await releaseStyleRendering(admin, topicId);
  }
}

// Renders whichever [style][orientation] default cross-sections are missing, best-effort (one
// plane's failure doesn't stop the others), skipping entirely if another invocation already
// holds the claim. Mirrors renderMissingStyles -- same shape, own lock column, own storage key.
async function renderMissingCrossSections(
  admin: SupabaseClient,
  topicId: string,
  knowledge: GeneratedKnowledge,
  existingCrossSectionImages: CrossSectionImages,
  styles: readonly IllustrationStyle[],
  userId?: string | null,
): Promise<void> {
  const missing: Array<{ style: IllustrationStyle; orientation: CrossSectionOrientation }> = [];
  for (const style of styles) {
    for (const orientation of CROSS_SECTION_ORIENTATIONS) {
      if (!existingCrossSectionImages[style]?.[orientation]) missing.push({ style, orientation });
    }
  }
  if (missing.length === 0) return;
  if (!(await claimCrossSectionRendering(admin, topicId))) return;
  try {
    let crossSectionImages = existingCrossSectionImages;
    for (const { style, orientation } of missing) {
      try {
        const plane: CrossSectionPlane = { orientation, position: DEFAULT_CROSS_SECTION_POSITION };
        const image = await generateCrossSectionImage(knowledge, plane, style, userId);
        const { publicUrl, path } = await uploadTopicImage(admin, topicId, image);
        crossSectionImages = {
          ...crossSectionImages,
          [style]: { ...crossSectionImages[style], [orientation]: { url: publicUrl, storagePath: path } },
        };
        const { error } = await admin
          .from("visualpedia_topics")
          .update({ cross_section_images: crossSectionImages })
          .eq("id", topicId);
        if (error) {
          console.warn("generation: cross-section image store failed", { topicId, style, orientation, error: error.message });
        }
      } catch (err) {
        console.warn("generation: default cross-section render failed", { topicId, style, orientation, error: String(err) });
      }
    }
  } finally {
    await releaseCrossSectionRendering(admin, topicId);
  }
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
    const styleImages: StyleImages = { [style]: { url: publicUrl, storagePath: path } };
    await admin
      .from("visualpedia_topics")
      .update({ image_url: publicUrl, image_storage_path: path, style_images: styleImages })
      .eq("id", topicId);

    await detectAndStoreHotspots(admin, image, components, userId);

    await setStatus(admin, generationId, "finalizing");
    await setStatus(admin, generationId, "complete", { topic_id: topicId });

    // The client's poll loop already returned above (status is "complete") -- keep rendering
    // every other style now, still inside this same waitUntil'd invocation so the edge runtime
    // doesn't tear the isolate down mid-render.
    await renderMissingStyles(admin, topicId, knowledge, components, styleImages, style, userId);

    // Then the default cross-sections, but only for styles in CROSS_SECTION_STYLES (infographic) --
    // sketch's own multi-view composition already shows multiple angles, so it skips this.
    await renderMissingCrossSections(admin, topicId, knowledge, {}, CROSS_SECTION_STYLES, userId);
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
  userId: string | null | undefined,
  opts: { isPrimary: boolean; existingStyleImages: StyleImages },
): Promise<{ url: string; styleImages: StyleImages }> {
  const image = await generateImage(knowledge, style, userId);
  const { publicUrl, path } = await uploadTopicImage(admin, topicId, image);
  const styleImages: StyleImages = {
    ...opts.existingStyleImages,
    [style]: { url: publicUrl, storagePath: path },
  };
  const update: Record<string, unknown> = { style_images: styleImages };
  if (opts.isPrimary) {
    update.image_url = publicUrl;
    update.image_storage_path = path;
    update.image_style = style;
  }
  await admin.from("visualpedia_topics").update(update).eq("id", topicId);
  // A style change can completely restructure the composition (e.g. "sketch"'s multi-view
  // drawing board vs. "infographic"'s single cutaway), so hotspots only ever track the primary/
  // displayed style -- re-detecting them against a secondary render would misplace them on the
  // one the user is actually looking at.
  if (opts.isPrimary) await detectAndStoreHotspots(admin, image, components, userId);
  return { url: publicUrl, styleImages };
}

// Backfills whatever this topic is missing: the primary image if it has none at all, then any
// other style not yet in `style_images` (e.g. a topic generated before every style was always
// rendered, or one whose background render in `runGenerationPipeline` never finished). No-ops
// the primary if it already exists; use regenerateTopicImage to force a fresh render of one.
export async function ensureTopicImage(
  admin: SupabaseClient,
  topicId: string,
  userId?: string | null,
): Promise<{ imageUrl: string; alreadyHadImage: boolean }> {
  const { topic, knowledge, components } = await loadTopicForImaging(admin, topicId);
  const primaryStyle: IllustrationStyle = (topic.image_style as IllustrationStyle | null) ??
    DEFAULT_ILLUSTRATION_STYLE;
  let styleImages = (topic.style_images as StyleImages | null) ?? {};

  let imageUrl = topic.image_url as string | null;
  const alreadyHadImage = imageUrl != null;
  if (!imageUrl) {
    const result = await generateAndStoreTopicImage(admin, topicId, knowledge, components, primaryStyle, userId, {
      isPrimary: true,
      existingStyleImages: styleImages,
    });
    imageUrl = result.url;
    styleImages = result.styleImages;
  }

  await renderMissingStyles(admin, topicId, knowledge, components, styleImages, primaryStyle, userId);

  const crossSectionImages = (topic.cross_section_images as CrossSectionImages | null) ?? {};
  await renderMissingCrossSections(admin, topicId, knowledge, crossSectionImages, CROSS_SECTION_STYLES, userId);

  return { imageUrl, alreadyHadImage };
}

// Lazily ensures one layer variant exists for this topic -- unlike styles (always rendered in
// the background for every topic), a layer is only ever generated the first time a client asks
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
    const { imageUrl } = await ensureTopicImage(admin, topicId, userId);
    return { imageUrl };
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
  const { topic, knowledge, components } = await loadTopicForImaging(admin, topicId);
  const existingStyleImages = (topic.style_images as StyleImages | null) ?? {};
  const { url: imageUrl } = await generateAndStoreTopicImage(admin, topicId, knowledge, components, style, userId, {
    isPrimary: true,
    existingStyleImages,
  });
  return { imageUrl };
}

// A one-off sectional render through a user-chosen cutting plane. Unlike ensureTopicImage /
// regenerateTopicImage, this never touches `visualpedia_topics` or hotspots -- it's an
// exploratory, parameterized render (infinite possible planes, not one of the two fixed default
// planes every style gets pre-rendered at, see renderMissingCrossSections), so it's just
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
