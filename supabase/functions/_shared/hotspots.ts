import { visionAskJSON } from "./openai.ts";

// Port of Loupe's AI/HotspotDetector.swift (src/lib/ai/hotspots.ts). After the infographic is
// generated, ask a vision model to locate each labeled component's shape on the cutaway.
// Best-effort — every failure is "no hotspots", never fatal.

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_HOTSPOT_SIZE = 0.01;

export function buildHotspotPrompt(componentNames: string[]): string {
  return (
    "This image is a technical cutaway infographic with numbered callouts. For each component " +
    "named below, return the bounding box of that part *on the central cutaway illustration* " +
    "(the physical shape itself, not its callout number, not its text label, and not anything " +
    "in the side panels). Coordinates are normalized 0-1 with the origin at the top-left of " +
    "the whole image. Omit any component you cannot confidently locate rather than guessing. " +
    'Respond with JSON only: {"boxes":[{"name","x","y","width","height"}]}.\n\nComponents:\n' +
    componentNames.map((n) => `- ${n}`).join("\n")
  );
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const p = parseFloat(v);
    return Number.isFinite(p) ? p : 0;
  }
  return 0;
}

// Normalizes one model box fully inside the 0-1 frame; null for a degenerate result.
export function clampBox(box: BoundingBox): BoundingBox | null {
  const x = clamp01(box.x);
  const y = clamp01(box.y);
  const width = clamp01(Math.min(box.width, 1 - x));
  const height = clamp01(Math.min(box.height, 1 - y));
  if (width < MIN_HOTSPOT_SIZE || height < MIN_HOTSPOT_SIZE) return null;
  return { x, y, width, height };
}

// Returns a name -> bbox map for whichever components the model could place. Names matched
// back case-insensitively; unrecognized names and out-of-range boxes dropped.
export async function detectHotspots(
  imageBase64: string,
  contentType: string,
  componentNames: string[],
  userId?: string | null,
): Promise<Record<string, BoundingBox>> {
  if (componentNames.length === 0) return {};

  // deno-lint-ignore no-explicit-any
  let raw: any;
  try {
    raw = await visionAskJSON({
      scope: "hotspots",
      prompt: buildHotspotPrompt(componentNames),
      imageBase64,
      contentType,
      silent: true,
      userId,
    });
  } catch (err) {
    console.warn("hotspots: vision call failed, continuing without hotspots", String(err));
    return {};
  }

  const boxes = raw?.boxes;
  if (!Array.isArray(boxes)) {
    console.warn("hotspots: vision response failed schema validation");
    return {};
  }

  const wanted = new Map<string, string>();
  for (const n of componentNames) wanted.set(n.toLowerCase(), n);

  const result: Record<string, BoundingBox> = {};
  for (const box of boxes) {
    const name = String(box?.name ?? "").trim().toLowerCase();
    const canonical = wanted.get(name);
    if (!canonical) continue;
    const clamped = clampBox({
      x: num(box.x),
      y: num(box.y),
      width: num(box.width),
      height: num(box.height),
    });
    if (clamped) result[canonical] = clamped;
  }
  return result;
}
