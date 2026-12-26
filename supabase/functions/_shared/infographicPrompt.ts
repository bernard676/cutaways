import type { ConstructionStep, Material } from "./knowledge.ts";

// Port of Loupe's AI/InfographicPrompt.swift (itself a port of src/lib/ai/image.ts).
// Finely tuned. Single full-canvas cutaway, plain white background (never "transparent"),
// navy numbered markers, exactly N callouts matching the component list -- the ONLY text
// anywhere in the image is those callout numbers; materials/construction/component names and
// descriptions are never rendered on-image, only used elsewhere in the app's own UI.
//
// Supports multiple rendering styles (ROLE/STYLE/LAYOUT/CAMERA/GRAPHIC_DESIGN/TYPOGRAPHY +
// material-representation text differ per style); CALLOUT_FORMAT, NUMBERING INTEGRITY,
// CONTENT_RULES and TEXT_RULES are shared across every style.

// The only fields this template actually reads off a `GeneratedKnowledge` -- narrowed so the
// notebook illustration pipeline (illustrationSpec.ts) can reuse this exact template from an
// OpenAI-derived spec instead of a full topic-generation result.
export interface InfographicSubject {
  imagePrompt: string;
  materials: Material[];
  construction: ConstructionStep[];
  components: Array<{ name: string; does: string }>;
}

export type IllustrationStyle = "infographic" | "sketch";

export const ILLUSTRATION_STYLES: readonly IllustrationStyle[] = ["infographic", "sketch"];
export const DEFAULT_ILLUSTRATION_STYLE: IllustrationStyle = "infographic";

export function isIllustrationStyle(value: unknown): value is IllustrationStyle {
  return typeof value === "string" &&
    (ILLUSTRATION_STYLES as readonly string[]).includes(value);
}

// Orthogonal to IllustrationStyle: style is the rendering aesthetic (infographic vs sketch),
// layer is which subsystem of the subject to depict. "exterior" is the existing default
// cutaway -- it renders an identical prompt to today (no directive spliced in below) so every
// already-generated image stays valid as "exterior" with no backfill needed.
export type LayerType =
  | "exterior"
  | "structure"
  | "mechanical"
  | "electrical"
  | "materials"
  | "forces";

export const LAYER_TYPES: readonly LayerType[] =
  ["exterior", "structure", "mechanical", "electrical", "materials", "forces"];
export const DEFAULT_LAYER_TYPE: LayerType = "exterior";

export function isLayerType(value: unknown): value is LayerType {
  return typeof value === "string" &&
    (LAYER_TYPES as readonly string[]).includes(value);
}

// One short directive per non-exterior layer telling the model what subsystem to isolate and
// what to omit. Deliberately terse and orthogonal to STYLE/ROLE/LAYOUT/CAMERA -- those still
// fully apply (a "sketch" Mechanical layer is still an industrial-design sketch sheet, just of
// the mechanism instead of the exterior).
const LAYER_FOCUS_DIRECTIVES: Record<Exclude<LayerType, "exterior">, string> = {
  structure:
    `LAYER FOCUS -- STRUCTURE
Isolate and depict only the load-bearing structural system: the frame, skeleton, supports, foundations, and structural connections that hold the subject together and carry its loads. Strip away decorative exterior surfaces, finishes, cladding, and non-structural components entirely -- render them as if they were never there, not as a ghost/transparent overlay. If a component plays no structural role, omit it.`,
  mechanical:
    `LAYER FOCUS -- MECHANICAL
Isolate and depict only the mechanical system: moving parts, linkages, gears, motors, bearings, pistons, hinges, and any mechanism that transmits or converts motion or force. Strip away static structural shell, decorative surfaces, and non-mechanical components entirely -- render them as if they were never there, not as a ghost/transparent overlay. If a component has no mechanical function, omit it.`,
  electrical:
    `LAYER FOCUS -- ELECTRICAL
Isolate and depict only the electrical system: wiring, circuits, connectors, switches, sensors, batteries/power sources, and any component that carries or controls electrical current or signal. Strip away structural, mechanical, and decorative components entirely -- render them as if they were never there, not as a ghost/transparent overlay. If a component has no electrical function, omit it.`,
  materials:
    `LAYER FOCUS -- MATERIALS
Depict the same cutaway, but organize it around material composition rather than function: render each distinct zone/surface with its real material texture rendered clearly and distinctly (as in MATERIAL REALISM below), so the dominant material of every visible region is unambiguous at a glance. Favor a clean, evenly lit rendering that makes material boundaries and textures easy to read over dramatic lighting or staging.`,
  forces:
    `LAYER FOCUS -- FORCES / PHYSICS
Depict the same cutaway with the governing physical forces visualized directly on it: clean vector arrows showing load paths, stress, tension/compression, or flow direction (whichever is physically relevant to this subject), overlaid on a simplified, less texturally detailed version of the structure so the force annotations read clearly against it. Arrows should be a single consistent style (solid navy or charcoal, varying only in size/thickness to indicate relative magnitude) and placed only where physically meaningful -- do not decorate the image with arrows that don't correspond to a real force or flow in this subject.`,
};

interface StyleTemplate {
  role: string;
  style: string;
  layout: string;
  camera: string;
  graphicDesign: string;
  typography: string;
  buildMaterialSection: (materials: Material[]) => string;
  buildSubject: (knowledge: InfographicSubject) => string;
}

// ---------------------------------------------------------------------------
// Shared blocks (identical across every style)
// ---------------------------------------------------------------------------

const CALLOUT_FORMAT =
  `CALLOUT FORMAT -- match this exactly, it's the core of the image
Each callout is a small solid navy circle containing ONLY a white number, placed directly on its component on the cutaway -- or, if the component is too small or occluded to mark directly, connected to it by a single short, clean, non-crossing leader line. Do not attach any text, name, or description to a callout marker; the number inside the circle is the only thing associated with it. Space markers so none overlap each other or obscure the detail they're pointing at.`;

const CONTENT_RULES =
  `WHAT NOT TO INCLUDE -- this is a hard requirement
Only the cutaway described in LAYOUT belongs in this image -- a single illustration with no accompanying text of any kind. Everything else about this topic (full description, key features, dimensions, a list of what the parts are made of, the order the parts get assembled or built in, how-it-works explanation, failure modes, related topics, trivia) is already shown elsewhere in the app's own UI, so none of it belongs here. Do NOT render, anywhere on the page:
- A title, headline, subtitle, or any text banner
- Any sidebar, box, or panel listing what surfaces or parts are made of, with swatches or names
- Any sidebar, box, or panel walking through assembly/build/installation as ordered or numbered steps
- Any panel summarizing specs, dimensions, or typical loads at a glance
- Any panel explaining the engineering principle behind how this works, or any formulas or equations
- Any panel listing failure modes or potential issues
- Any panel comparing related systems or types
- Any panel with trivia, further explanation, or footer text
- Any text label, name, or description attached to a callout -- callouts are numbers only (see CALLOUT FORMAT)
- Any panel, box, sidebar, legend, or block of paragraph text anywhere on the page`;

const TEXT_RULES =
  `LABEL RULES -- this is a hard requirement
The ONLY text anywhere in this image is the single number inside each callout marker described in CALLOUT FORMAT. Do not render any other text: no title, no headings, no panel or list text, no component names, no descriptions, no captions, no legend, no material names, no construction-step names or numbers outside the callout markers -- nothing in any language. Where you might normally label a part with a word, use only its callout number instead.`;

// ---------------------------------------------------------------------------
// "infographic" style -- museum-quality photorealistic cutaway (the original template)
// ---------------------------------------------------------------------------

// The design deliberately wants a plain page background, not a transparent cutout -- this is a
// style choice (page-layout look), not a provider limitation, so the image request always asks
// for an opaque background regardless of what the model supports.
const BACKGROUND =
  "a clean plain white fill, no gradients, no texture, no checkerboard or transparency pattern of any kind";

const INFOGRAPHIC_ROLE =
  `ROLE
You are an architectural illustrator and museum exhibit designer producing one page of a museum-quality educational engineering infographic series -- the kind found in an advanced civil/mechanical engineering textbook or a science museum's exhibit graphics. This is NOT a product render. This is NOT concept art. This is NOT an isolated exploded-CAD parts diagram floating in empty space. Think "editorial infographic page," not "CAD screenshot": a confident, large-scale hero illustration with real information density around it, not a small product shot with a couple of labels.`;

const INFOGRAPHIC_STYLE =
  `STYLE
- Museum-quality educational engineering infographic -- editorial/architectural publication quality, the visual language of a printed textbook page or exhibit panel, not a 3D-modeling portfolio render
- Ultra-detailed photorealistic architectural visualization, rendered at the level of detail and material realism of a professional architectural visualization studio
- Technical engineering illustration, BIM/CAD-inspired accuracy, but presented as a finished editorial page, not a bare CAD viewport
- Physically based rendering (PBR) materials -- realistic, neutral, non-saturated colors, every component physically accurate
- High information density: this page should read as dense and informative at a glance, not sparse or minimal
- Background is ${BACKGROUND} -- everywhere outside the illustrated cutaway -- clean neutral lighting, no gradients, no scenery, no people, no cinematic or dramatic lighting, no concept-art aesthetic
- Prioritize clarity, education, and engineering accuracy over artistic style -- everything must look technically plausible, not stylized or decorative
- No mathematical formulas, equations, or symbolic/algebraic notation anywhere in the image
Style keywords: museum exhibit graphic, engineering textbook page, editorial infographic, architectural cutaway, technical illustration, BIM visualization, isometric cutaway, photorealistic PBR, structural visualization.`;

const INFOGRAPHIC_LAYOUT =
  `LAYOUT -- one full-canvas illustration, nothing else
Fill the canvas with a confident, large-scale hero illustration -- the labeled 3D cutaway described below. It should feel like the centerpiece of a textbook spread: large, confidently framed, and rich with visible detail, not a small object adrift in empty white space. Generous but not empty white margin around it is fine, but there is no side column, no panel, and no second zone of any kind -- the cutaway is the entire page.`;

const INFOGRAPHIC_CAMERA =
  `CAMERA
Large architectural cutaway viewed from a slightly elevated three-quarter isometric perspective, approximately 25° downward, front-left corner view, showing both the exterior and interior structural systems simultaneously, with minimal perspective distortion.`;

const INFOGRAPHIC_GRAPHIC_DESIGN =
  `GRAPHIC DESIGN
- Consistent modular grid, consistent margins, consistent spacing throughout
- Thin vector-style leader lines, solid navy numbered markers
- Page background is ${BACKGROUND} -- no floor, ground plane, shadow-catcher, or vignette anywhere outside the illustrated cutaway -- muted engineering color palette (navy, charcoal, warm neutrals from the real materials -- no bright saturated accent colors)
- Everything aligned to the grid -- no loose, randomly placed elements`;

const INFOGRAPHIC_TYPOGRAPHY =
  `TYPOGRAPHY
- The only text in the entire image is the numbers inside the callout markers -- see CALLOUT FORMAT, LABEL RULES, and WHAT NOT TO INCLUDE. There is no panel, header, component name, or description text of any kind rendered anywhere.
- Callout numbers: bold white numerals on the solid navy circle, one consistent modern sans-serif typeface`;

function buildMaterialRealism(materials: Material[]): string {
  const materialList = materials
    .map((m) => `- ${m.name} (${m.spec})`)
    .join("\n");
  return `MATERIAL REALISM -- this is what separates a professional render from a toy diagram
Render every visible surface on the cutaway with its real, distinct material texture and color -- never a flat, generic gray or single-tone shape. This subject's actual materials are (for your reference only -- do not render these names as text anywhere in the image):
${materialList}
Use this list to inform each surface's real-world texture and color on the cutaway itself -- individual wood grain on framing members, a rough poured-concrete surface, loose individual stones in gravel, visible layered striation in soil/backfill, a matte rubber or polymer sheen on membranes, a visible foam-cell texture on rigid insulation, brushed or galvanized metal on fasteners/hardware/rebar, distinct siding/cladding texture. Show the full surrounding context needed to understand the assembly (e.g. adjoining structure, surrounding ground) in the same richness of detail as the subject itself.`;
}

function buildInfographicSubject(knowledge: InfographicSubject): string {
  return `SUBJECT
Create a highly detailed, technically accurate 3D cutaway illustration of: ${knowledge.imagePrompt}
Cut away surrounding material/context so the complete internal assembly is visible. The illustration should be technically understandable rather than decorative.`;
}

const INFOGRAPHIC_TEMPLATE: StyleTemplate = {
  role: INFOGRAPHIC_ROLE,
  style: INFOGRAPHIC_STYLE,
  layout: INFOGRAPHIC_LAYOUT,
  camera: INFOGRAPHIC_CAMERA,
  graphicDesign: INFOGRAPHIC_GRAPHIC_DESIGN,
  typography: INFOGRAPHIC_TYPOGRAPHY,
  buildMaterialSection: buildMaterialRealism,
  buildSubject: buildInfographicSubject,
};

// ---------------------------------------------------------------------------
// "sketch" style -- monochrome industrial-design / engineering-drawing sheet
// ---------------------------------------------------------------------------

const SKETCH_ROLE =
  `ROLE
You are a senior industrial designer, mechanical engineering illustrator, and technical publication designer producing a one-page industrial design specification sheet.

The visual language combines:
- professional industrial design sketchbooks,
- mechanical engineering drawings,
- patent-style technical illustrations,
- exploded assembly diagrams,
- manufacturing documentation,
- and modern Swiss/International Style editorial design.

The page should feel like an artifact created during the development of a sophisticated engineered product: precise enough for an engineer, but composed and polished enough for a premium industrial-design publication.

This is NOT a photorealistic render.
This is NOT a glossy 3D product visualization.
This is NOT concept art.
This is NOT a colorful infographic.

Think: hand-drafted engineering drawing refined into a premium industrial product specification sheet.`;

const SKETCH_STYLE =
  `STYLE -- INDUSTRIAL DESIGN / ENGINEERING DRAWING

CORE VISUAL LANGUAGE
- Monochrome industrial design drawing on warm off-white engineering paper
- Extremely fine black and graphite-gray linework
- Combination of precise CAD-like geometry and subtle hand-drawn industrial-design character
- Thin construction lines remain faintly visible around the finished drawings
- Mechanical pencil / technical pen appearance
- Variable line weights establish hierarchy:
  • heavy outlines for primary silhouettes
  • medium lines for visible mechanical edges
  • thin lines for internal details
  • extremely faint gray lines for construction geometry and projection guides
- No photorealistic rendering
- No PBR materials
- No glossy CGI surfaces
- No cinematic lighting
- No dramatic shadows
- No colored 3D rendering

DRAWING TECHNIQUE
- Orthographic engineering drawing
- three-quarter axonometric/isometric product sketches
- exploded assembly views
- partial cutaway views
- sectional drawings
- detail enlargements
- mechanical cross-sections
- manufacturing-style diagrams
- auxiliary construction geometry
- dimension/projection guides
- fine leader lines and annotations

SURFACE REPRESENTATION
Materials are communicated through linework rather than photorealistic textures:
- fine parallel hatching
- cross-hatching
- stippling
- contour lines
- sectional hatch patterns
- subtle graphite shading
- tightly controlled grayscale tonal washes

Keep shading extremely restrained. Most surfaces remain the same off-white color as the paper.

DRAFTING CHARACTER
Preserve subtle traces of the design process:
- faint bounding boxes
- perspective guides
- centerlines
- axis lines
- alignment guides
- tangent construction
- projection lines
- section indicators
- small measurement marks

These should make the page feel authentically engineered rather than messy.

DETAIL DENSITY
Very high information density.

Show convincing mechanical complexity:
- seams
- fasteners
- joints
- bearings
- brackets
- housings
- internal layers
- mounting points
- interfaces
- structural transitions
- hidden/internal assemblies where appropriate

The object must remain mechanically plausible.

A viewer should discover additional details when zooming into the image.

COLOR PALETTE
Approximately:
- 85-95% warm white / ivory paper
- black technical linework
- graphite gray secondary construction lines
- optional ONE saturated industrial accent color used only for graphic identity or navigation

If an accent is used, prefer International Orange / safety orange.

Never apply the accent color to the mechanical illustration itself unless explicitly requested.

STYLE KEYWORDS
industrial design sketch,
technical product drawing,
engineering drafting sheet,
mechanical design sketchbook,
patent illustration,
exploded mechanical diagram,
technical pen drawing,
graphite engineering sketch,
orthographic projection,
axonometric technical illustration,
section drawing,
manufacturing documentation,
Swiss graphic design,
industrial product specification sheet.`;

const SKETCH_LAYOUT =
  `LAYOUT -- TECHNICAL DESIGN BOARD

Treat the entire canvas as one carefully composed industrial engineering drawing sheet.

Use an asymmetric editorial grid rather than a conventional infographic layout.

PRIMARY DRAWING
One dominant three-quarter axonometric/isometric technical illustration occupies approximately 45-60% of the page.

It is the visual anchor.

SECONDARY DRAWINGS
Surround the primary drawing with several smaller technical studies chosen according to what best explains the subject:

- exploded assembly view
- opposite three-quarter view
- side elevation
- front elevation
- top view
- sectional view
- longitudinal section
- transverse section
- isolated component study
- enlarged mechanical detail
- interface/joint detail

Do NOT repeat the same camera angle.

Each secondary drawing must communicate different engineering information.

DRAWING RELATIONSHIPS
Use faint projection lines and construction geometry to visually connect related drawings.

Allow some construction lines to continue through empty space, creating the appearance of an active engineering drawing board.

COMPOSITION
The page should feel dense but highly organized.

Large technical drawings may partially dominate grid boundaries while small drawings sit inside precise rectangular drafting regions.

Maintain substantial negative space around important silhouettes, but fill secondary regions with useful engineering detail.

Avoid:
- generic infographic cards
- rounded UI panels
- floating boxes
- decorative icons
- dashboard layouts
- symmetrical presentation-board grids
- large empty areas

The result should resemble a master industrial designer's final development sheet rather than a marketing infographic.`;

const SKETCH_CAMERA =
  `VIEW SYSTEM

PRIMARY VIEW
Three-quarter axonometric/isometric engineering view with minimal perspective distortion.

Use a slightly elevated viewing position so both the top surfaces and major side surfaces are readable.

SECONDARY VIEWS
Generate complementary engineering projections around the primary view:

- front
- side
- top
- opposite isometric
- longitudinal section
- transverse section
- exploded component view

Maintain consistent geometry and proportions between all views.

The same object must clearly appear to be the same engineered assembly in every drawing.

Favor orthographic and axonometric projection over photographic perspective.`;

const SKETCH_GRAPHIC_DESIGN =
  `GRAPHIC DESIGN -- INDUSTRIAL EDITORIAL SYSTEM

Use a strict Swiss/International Style editorial grid.

Visual hierarchy should come from:
1. scale
2. typography
3. line weight
4. spacing
5. one optional accent color

Use:
- hairline black grid rules
- precise rectangular divisions
- generous outer margins
- asymmetrical column proportions
- small technical metadata
- large bold grotesk headings where appropriate
- monospaced or condensed technical labels
- uppercase micro-labels
- serial numbers / drawing identifiers
- restrained engineering annotation

OPTIONAL ACCENT
One vertical or horizontal International Orange graphic band may occupy approximately 6-10% of the page.

The accent region can contain:
- project identifier
- section name
- orientation text
- simple geometric mark

Never turn the page into a colorful infographic.

The technical illustration remains monochrome.

The final composition should feel like:
industrial engineering documentation × premium product catalogue × Swiss modernist editorial design.`;

const SKETCH_TYPOGRAPHY =
  `TYPOGRAPHY

Use two complementary typographic voices:

EDITORIAL
- bold neo-grotesk sans-serif
- large, extremely clean headings
- tight tracking
- strong modernist hierarchy

TECHNICAL
- condensed sans-serif or engineering-style monospaced lettering
- uppercase micro-labels for sheet metadata only (e.g. drawing identifiers, orientation marks, section indicators) -- never a component name or description
- widely tracked micro-text
- compact annotations

Labels should feel typeset rather than handwritten.

Keep typography predominantly black.

The only text that identifies a component is its callout number -- see CALLOUT FORMAT, LABEL RULES, and WHAT NOT TO INCLUDE. Never render a component's name or description as text anywhere on the sheet.

Do not use:
- serif fonts
- script fonts
- decorative typography
- futuristic sci-fi fonts
- rounded app/UI typography.`;

function buildMaterialRepresentation(materials: Material[]): string {
  const materialList = materials
    .map((m) => `- ${m.name} (${m.spec})`)
    .join("\n");

  return `MATERIAL REPRESENTATION

Represent materials through traditional engineering drawing conventions rather than photorealistic textures.

Subject materials (for your reference only -- do not render these names as text anywhere in the image):
${materialList}

Differentiate materials using:
- section hatching
- cross-hatching
- stippling
- contour density
- line weight
- sparse graphite tonal shading
- conventional drafting patterns

Metal should read through clean contours and restrained parallel shading.
Rubber/polymer through darker matte hatching.
Glass through sparse contour/reflection lines.
Structural solids through appropriate sectional patterns.

Do NOT render realistic photographic material textures.

The drawing must remain predominantly line-based.`;
}

function buildSketchSubject(knowledge: InfographicSubject): string {
  return `SUBJECT

Create a complete industrial design engineering study of:

${knowledge.imagePrompt}

First understand the object's physical construction and mechanical relationships.

Then represent that SAME design consistently across multiple coordinated technical views.

The primary drawing should be a highly detailed three-quarter axonometric technical illustration.

Use partial cutaways selectively where they improve understanding rather than cutting away the entire object.

Surround the primary view with complementary:
- exploded assembly studies
- orthographic projections
- sectional drawings
- internal mechanism studies
- enlarged component details

Do not invent arbitrary decorative mechanical complexity. Every visible component should have a plausible structural or functional reason to exist.

The final page should communicate not merely what the object looks like, but HOW IT IS CONSTRUCTED.`;
}

const SKETCH_TEMPLATE: StyleTemplate = {
  role: SKETCH_ROLE,
  style: SKETCH_STYLE,
  layout: SKETCH_LAYOUT,
  camera: SKETCH_CAMERA,
  graphicDesign: SKETCH_GRAPHIC_DESIGN,
  typography: SKETCH_TYPOGRAPHY,
  buildMaterialSection: buildMaterialRepresentation,
  buildSubject: buildSketchSubject,
};

const STYLE_TEMPLATES: Record<IllustrationStyle, StyleTemplate> = {
  infographic: INFOGRAPHIC_TEMPLATE,
  sketch: SKETCH_TEMPLATE,
};

// ---------------------------------------------------------------------------
// Cross-section -- parameterized by orientation + position rather than fixed like
// "infographic"/"sketch": each call is one-off (the user drags a cutting plane to an
// arbitrary position via generateCrossSection in pipeline.ts) and nothing is saved on the topic.
// ---------------------------------------------------------------------------

export type CrossSectionOrientation = "horizontal" | "vertical";

export interface CrossSectionPlane {
  orientation: CrossSectionOrientation;
  /// 0-1 fraction along the cutting axis -- for "horizontal" this is top(0) to bottom(1); for
  /// "vertical" this is left(0) to right(1).
  position: number;
}

export function isCrossSectionOrientation(value: unknown): value is CrossSectionOrientation {
  return value === "horizontal" || value === "vertical";
}

// ROLE/CAMERA stay shared -- "a literal slice through one exact plane" is true regardless of
// rendering aesthetic. STYLE/GRAPHIC_DESIGN/TYPOGRAPHY/material representation come from
// STYLE_TEMPLATES below instead, so a sketch-style section reads as the same hand-drafted sheet
// as the sketch cutaway, and an infographic-style section reads as the same photoreal page --
// see buildCrossSectionPrompt. This is what keeps a topic's default cross-sections visually
// consistent with its full cutaway in the same style, rather than always defaulting to the
// infographic look regardless of which style they belong to.
const CROSS_SECTION_ROLE_BY_STYLE: Record<IllustrationStyle, string> = {
  infographic:
    `ROLE
You are an architectural illustrator and museum exhibit designer producing a single precise engineering section (cross-section) drawing in the same museum-quality educational infographic visual language as the full cutaway series -- the kind placed alongside a cutaway in an engineering textbook or exhibit panel, not a view of the whole object, a literal slice through one exact plane.`,
  sketch:
    `ROLE
You are a senior industrial designer and mechanical engineering illustrator producing a single precise engineering section (cross-section) drawing in the same hand-drafted industrial-design sketch-sheet visual language as the full cutaway series -- the kind placed alongside a cutaway in a patent filing or engineering drafting sheet, not a view of the whole object, a literal slice through one exact plane.`,
};

function buildCrossSectionLayout(plane: CrossSectionPlane): string {
  const pct = Math.round(plane.position * 100);
  const axis = plane.orientation === "horizontal"
    ? `a horizontal plane ${pct}% of the way down from the top`
    : `a vertical plane ${pct}% of the way across from the left`;
  return `LAYOUT -- one full-canvas sectional illustration, nothing else
Slice the subject along ${axis} and discard the near half entirely. Render only what remains: the flat cut face itself (filled with standard engineering section hatching to show solid material) plus every component the plane actually passes through or reveals immediately behind it, in correct relative position and proportion. Do not depict the object's exterior, and do not depict anything on the far side of the removed half -- this is a section view through one plane, not a cutaway of the whole object.`;
}

const CROSS_SECTION_CAMERA =
  `CAMERA
Orthographic section view, looking straight along the cutting plane's normal (a true elevation/plan section, not an isometric or perspective cutaway), so the cut face and everything behind it read at true, undistorted scale.`;

function buildCrossSectionSubject(knowledge: InfographicSubject): string {
  return `SUBJECT
This is a section view through: ${knowledge.imagePrompt}`;
}

export function buildCrossSectionPrompt(
  knowledge: InfographicSubject,
  plane: CrossSectionPlane,
  style: IllustrationStyle = DEFAULT_ILLUSTRATION_STYLE,
): string {
  const t = STYLE_TEMPLATES[style] ?? STYLE_TEMPLATES[DEFAULT_ILLUSTRATION_STYLE];
  const role = CROSS_SECTION_ROLE_BY_STYLE[style] ?? CROSS_SECTION_ROLE_BY_STYLE[DEFAULT_ILLUSTRATION_STYLE];
  const calloutList = knowledge.components
    .map((c, i) => `${i + 1}. ${c.name} — ${c.does}`)
    .join("\n");

  const numberingRules =
    `NUMBERING INTEGRITY -- this is a hard requirement
- Unlike a full cutaway, it's expected and correct to omit components the cutting plane doesn't actually pass through or reveal -- only mark what's genuinely visible in this section.
- Number whichever of the components below are visible in this section sequentially starting at 1, with no duplicate or repeated numbers anywhere in the image.
- Each marker sits directly on its component, or connects to it via exactly one non-crossing leader line.
- Do not attach a component's name or description to its marker as text -- see LABEL RULES. The list below is for your own understanding of what to render and where; none of its wording appears in the image.
Components in the full assembly (name — description, for your understanding only -- only mark the ones actually visible in this section):
${calloutList}`;

  return `${role}

${buildCrossSectionLayout(plane)}

${CROSS_SECTION_CAMERA}

${t.graphicDesign}

${t.typography}

${buildCrossSectionSubject(knowledge)}

${t.buildMaterialSection(knowledge.materials)}

${CALLOUT_FORMAT}

${numberingRules}

${CONTENT_RULES}

${TEXT_RULES}

Landscape composition.`;
}

// ---------------------------------------------------------------------------
// Extra views -- the same page as the isometric infographic, seen another way
// ---------------------------------------------------------------------------

export type PictureView = "oblique" | "perspective" | "exploded" | "cutaway";

const VIEW_DIRECTIVES: Record<PictureView, string> = {
  oblique:
    `OBLIQUE projection. The front face is parallel to the page and drawn undistorted: its circles stay circles and its right angles stay right angles. Depth recedes from it along parallel lines at 45 degrees up and to the right, at half length. Parallel edges never converge. Show the assembled subject with its outer covering partly removed, so the inner parts can be seen behind the front face.`,
  perspective:
    `Natural two-point PERSPECTIVE, as a person standing nearby would see it. Parallel edges converge toward two vanishing points on the horizon, and nearer parts look larger. Show the complete, assembled subject from outside with nothing cut away.`,
  exploded:
    `EXPLODED isometric view. Every component is separated from its neighbours and moved outward along the axis on which it is assembled, in the order it goes together. Each component is complete, undamaged and clear of the others, and keeps its true relative size and orientation. Thin, light dashed lines show the path along which each one slides into place. Parallel edges never converge. Nothing is cut open.`,
  cutaway:
    `Half-section CUTAWAY. One flat vertical cut runs through the middle of the whole subject and the near half is removed, seen almost straight on and slightly from above. The cut surfaces are clean, flat and lightly tinted, so solid material reads clearly against empty space. Everything inside is visible in its working position.`,
};

export function isPictureView(value: unknown): value is PictureView {
  return typeof value === "string" && Object.hasOwn(VIEW_DIRECTIVES, value);
}

export function buildViewPrompt(knowledge: InfographicSubject, view: PictureView): string {
  const calloutList = knowledge.components.map((c, i) => `${i + 1}. ${c.name} — ${c.does}`).join("\n");
  // The shared blocks were written for a cutaway, which most views are not.
  const plain = (block: string) =>
    view === "cutaway" ? block : block
      .replace("architectural cutaway, ", "").replace("isometric cutaway, ", "").replaceAll("cutaway", "illustration");

  return `ROLE
You are a technical illustrator producing one page of a museum-quality educational engineering series: a confident, large-scale illustration rich in accurate detail.

VIEW -- this is a hard requirement and overrides any viewpoint mentioned elsewhere
${VIEW_DIRECTIVES[view]}

${plain(INFOGRAPHIC_STYLE.replace("isometric cutaway, ", ""))}

LAYOUT
One illustration fills the canvas, whole and uncropped, with an even white margin. There is no side column, panel, inset or second drawing.

${plain(INFOGRAPHIC_GRAPHIC_DESIGN)}

${INFOGRAPHIC_TYPOGRAPHY}

SUBJECT (what to draw; take the viewpoint from VIEW)
${knowledge.imagePrompt}

${plain(buildMaterialRealism(knowledge.materials))}

${plain(CALLOUT_FORMAT)}

Components (number, name — description, for your understanding only):
${calloutList}

NUMBERING INTEGRITY -- this is a hard requirement
- Mark each component that is visible in this view with its own number from the list above, exactly once.
- Leave out the number of a component that this view hides. Never renumber the others and never invent one.

${plain(CONTENT_RULES)}

${TEXT_RULES}

Landscape composition.`;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export function buildInfographicPrompt(
  knowledge: InfographicSubject,
  style: IllustrationStyle = DEFAULT_ILLUSTRATION_STYLE,
  layer: LayerType = DEFAULT_LAYER_TYPE,
): string {
  const t = STYLE_TEMPLATES[style] ?? STYLE_TEMPLATES[DEFAULT_ILLUSTRATION_STYLE];
  const layerFocus = layer === "exterior" ? null : LAYER_FOCUS_DIRECTIVES[layer];

  const calloutList = knowledge.components
    .map((c, i) => `${i + 1}. ${c.name} — ${c.does}`)
    .join("\n");

  const n = knowledge.components.length;
  // A non-exterior layer legitimately hides most components (e.g. Electrical shows only
  // wiring), so it can't be held to "every one of the N components must appear" -- that rule
  // stays exact for exterior (still backing today's hotspot detection) but relaxes to "only
  // mark what's actually visible" otherwise, mirroring the cross-section prompt's numbering.
  const numberingRules = layerFocus == null
    ? `NUMBERING INTEGRITY -- this is a hard requirement
- Every one of the ${n} components listed below must get a callout marker on the cutaway -- do not omit any, and do not add markers for anything not in this list.
- Marker numbers 1 through ${n} must each appear exactly once on the cutaway, with no duplicate or repeated numbers anywhere in the image.
- Each marker sits directly on its component, or connects to it via exactly one non-crossing leader line.
- Do not attach the component's name or description to its marker as text -- see LABEL RULES. The list below is for your own understanding of what to render and where; none of its wording appears in the image.`
    : `NUMBERING INTEGRITY -- this is a hard requirement
- It's expected and correct to omit components not relevant to this layer -- only mark what's actually visible per LAYER FOCUS above.
- Number whichever of the components below are visible sequentially starting at 1, with no duplicate or repeated numbers anywhere in the image.
- Each marker sits directly on its component, or connects to it via exactly one non-crossing leader line.
- Do not attach the component's name or description to its marker as text -- see LABEL RULES. The list below is for your own understanding of what to render and where; none of its wording appears in the image.`;

  return `${t.role}

${t.style}

${t.layout}

${t.camera}

${t.graphicDesign}

${t.typography}

${t.buildSubject(knowledge)}

${layerFocus == null ? "" : `${layerFocus}\n\n`}${t.buildMaterialSection(knowledge.materials)}

${CALLOUT_FORMAT}

Components to mark with numbered callouts (name — description, for your understanding only):
${calloutList}

${numberingRules}

${CONTENT_RULES}

${TEXT_RULES}

Landscape composition.`;
}
