/**
 * How big a knot is: in pixels, as it is drawn, and in world units, as it is placed. The layout of the rows of a view, the
 * frame of the camera, the room that holds the knots and the size of the dots that the knots behind are drawn as take their sizes
 * from here.
 */

const knotRows = { kind: 12, path: 15, pathGap: 4, markerGap: 10 };
const plain = {
  width: 224,
  worldWidth: 5.2,
  paddingTop: 11,
  paddingInline: 12,
  paddingBottom: 10,
  kindGap: 4,
  name: 18,
};
const unitOfWork = {
  width: 238,
  worldWidth: 5.7,
  paddingTop: 15,
  paddingInline: 16,
  paddingBottom: 15,
  kindGap: 8,
  name: 22,
};

/**
 * The marker of a knot, a dot, in pixels: `--dot` of a knot in knots.css is this size, and the sprite of a knot behind, which is a
 * dot as large, has this much room around it for its blur.
 */
export const markerPixels = { plain: 22, unitOfWork: 30, spritePad: 72 };

/** How wide a dot is in world units, wherever it lies: the knots of a layer behind are dots, and no dot lies over another. */
export const markerWorld = (markerPixels.plain * plain.worldWidth) / plain.width;

/** How small and how large a knot is drawn, as the share of its size that it has at its nearest distance. */
export const knotScale = { min: 0.13, max: 2.1 };

/** What the frame of an exposure has around the knots that it holds, in pixels as it is drawn: all around, and above, labelled. */
export const wrapperPixels = { pad: 14, header: 20 };

/**
 * What the sections panel beside an open knot takes, in pixels as sections.css lays it out:
 * positioned `gap` to the left of the knot, padded and bordered, capped at `maxWidth` × `maxHeight`.
 */
export const sectionPixels = {
  gap: 12,
  padX: 9,
  padY: 7,
  border: 1,
  sectionGap: 7,
  itemGap: 3,
  title: 12,
  group: 12,
  row: 14,
  detail: 13,
  charWidth: 6.6,
  maxWidth: 205,
  maxHeight: 220,
};

type KnotSectionData = {
  title: string;
  groups: { label?: string; rows: { text: string; detail?: string }[] }[];
};

/**
 * The pixel box of `.knot-sections` derived purely from the knot's section data and `sectionPixels`,
 * independent of DOM measurement and CSS filter rules such as `.review-hide-remove`.
 */
export function sectionsBox(sections: KnotSectionData[]) {
  if (!sections.length) {
    return null;
  }
  const p = sectionPixels;
  let height = 2 * (p.padY + p.border) + (sections.length - 1) * p.sectionGap;
  let maxChars = 0;
  for (const section of sections) {
    maxChars = Math.max(maxChars, section.title.length);
    let items = 1;
    height += p.title;
    for (const group of section.groups) {
      if (group.label) {
        maxChars = Math.max(maxChars, group.label.length);
        items++;
        height += p.group;
      }
      for (const row of group.rows) {
        maxChars = Math.max(maxChars, row.text.length, row.detail?.length ?? 0);
        items++;
        height += p.row + (row.detail ? p.detail : 0);
      }
    }
    height += Math.max(0, items - 1) * p.itemGap;
  }
  return {
    width: Math.min(p.maxWidth, Math.ceil(maxChars * p.charWidth + 2 * (p.padX + p.border))),
    height: Math.min(p.maxHeight, height),
  };
}

/** What a floating column/view label takes, in pixels as knots.css lays it out (10px monospace, 0.16em tracking). */
export const labelPixels = { charWidth: 7.6, countGap: 5, height: 14 };

/** The pixel box of a floating label (`text` + `count`), derived purely from its text without DOM measurement. */
export function labelBox(text: string, count: string) {
  return {
    width: Math.ceil((text.length + 1 + count.length) * labelPixels.charWidth + labelPixels.countGap),
    height: labelPixels.height,
  };
}

/**
 * What the implementation view frames have around a plug and its port bindings, in pixels as drawn:
 * `outer` wraps the plug and all of its binding frames; `inner` wraps each port binding.
 */
export const bindingPixels = {
  outer: { pad: 17, header: 22 },
  inner: { pad: 12, header: 18 },
};

/** Reserve up to four visible rows for details or a disclosure and its contents. */
export const detailPixels = { row: 14, gap: 8 };
export const maxDetailRows = 4;

/**
 * How many rows of a list a knot shows at once, which is as many as a knot has room for beside the link that opens it: the rest are
 * reached by scrolling the list. A knot is no taller than `maxDetailRows` rows, whatever it lists.
 */
export const listRows = maxDetailRows - 1;

/** How wide a knot of the kinds that are not the Unit of Work is, in world units. */
export const knotWidth = plain.worldWidth;

/**
 * What the open knot says of what it is for, below its path: a description of at most this many lines, each this many pixels high,
 * after a gap. The room is kept whole, whatever the description is, so that the knot is as high as its box says.
 */
export const descriptionPixels = { lines: 3, line: 15, gap: 6 };

/** How high the seal of the guards that wrap a knot is, in pixels: it lies on the lower edge, half of it within the knot. */
const guardSeal = 18;

/**
 * The box of a knot, which has `details` rows of what it declares within it, a description when it is `described`, the seal of
 * its guards when it is `guarded`, and the name that a plan gives it, under its own, when it is `renamed`.
 */
export function knotBox(
  isUnitOfWork: boolean,
  details = 0,
  described = false,
  output = false,
  guarded = false,
  renamed = false,
) {
  const { width, worldWidth, paddingTop, paddingBottom, kindGap, name } = isUnitOfWork ? unitOfWork : plain;
  const marker = isUnitOfWork ? markerPixels.unitOfWork : markerPixels.plain;
  const body = Math.max(marker, (renamed ? 2 : 1) * name + knotRows.pathGap + knotRows.path);
  const height =
    paddingTop +
    knotRows.kind +
    kindGap +
    body +
    (output ? knotRows.pathGap + knotRows.path : 0) +
    (guarded ? guardSeal / 2 : 0) +
    paddingBottom +
    (details > 0 ? detailPixels.gap + details * detailPixels.row : 0) +
    (described ? descriptionPixels.gap + descriptionPixels.lines * descriptionPixels.line : 0);
  return { width, height, worldWidth, worldHeight: (height * worldWidth) / width };
}

/** The box of the tallest knot, which a row of knots, and a cell of a frame, is as high as, whichever knots they hold. */
export const tallestBox = [knotBox(false, maxDetailRows), knotBox(true)].reduce((a, b) =>
  b.worldHeight > a.worldHeight ? b : a,
);

/** What lies between two rows of knots, in world units. */
const rowGap = 0.72;

/** From a row of knots to the next: the tallest knot that a row can have, and the gap. */
export const rowPitch = tallestBox.worldHeight + rowGap;

/** What the frame of a kind has around its knots, in pixels as it is drawn: at the sides and below, and above, where it is labelled. */
export const framePixels = { pad: 11, header: 20 };

const world = (pixels: number) => (pixels * plain.worldWidth) / plain.width;
/** The same, in world units: the room and the rows of knots leave it. */
export const frameMargin = { side: world(framePixels.pad), top: world(framePixels.pad + framePixels.header) };

/** What lies between two blocks of knots, more than between two rows, for the frames of both. */
export const blockGap = 0.4;

/** From the middle of the top row of knots to where the label of the row lies above it. */
export const labelRise = tallestBox.worldHeight / 2 + frameMargin.top + 0.45;

/**
 * How long the focal length of the camera is, as a share of the height of the view: the field of view is the same whatever the
 * view is, and what the camera sees at a distance is as many world units across as the distance and this say.
 */
export const viewFocal = 1.21;

/** The nearest that the camera frames an open knot from, in world units. */
export const nearestDistance = 16.5;

/** How far behind an open knot the knots below it lie, in world units: every second knot lies further, for the parallax. */
const childDepth = { near: 9, stagger: 0.85 };

/** The depth of the `index`th of the knots that lie below an open knot. */
export const childZ = (index: number) => -(childDepth.near + (index % 2) * childDepth.stagger);

/**
 * How far behind the knots in front each layer of the knots behind lies, in world units: a layer is this far behind the one before
 * it, so that the knots of a layer are as clearly behind as they are blurred, and the blur of one layer does not reach the knots of
 * the next. The depth level of a knot is how many of these it lies behind the knots in front, and the
 * knots that a layer holds are the knots that lie below the knots of the layer before it, and the ones that are not related.
 */
export const layerGap = 24;

/** What the Unit of Work that scopes a knot has around it, from its middle, in world units: the box that it is drawn as. */
export const unitOfWorkBox = { x: 3.1, y: 1.9 };

/** From the middle of a knot to the middle of the next in its row: the knot and the gap. */
export const columnPitch = plain.worldWidth + 1.6;

/** The tallest knot that is open, which says what it is for, from its middle to its edge, in world units. */
const openHalf = [knotBox(false, maxDetailRows, true), knotBox(true, 0, true)].reduce(
  (a, b) => Math.max(a, b.worldHeight / 2),
  0,
);

/**
 * From the middle of an open knot to the middle of the first row of the knots below it: far enough that the label of the
 * row, and the frame of the knots, are below the open knot as the camera sees them from the nearest distance, though the
 * knots below are further from it, and so look nearer to the middle.
 */
export const firstRowDrop =
  ((openHalf + rowGap) * (nearestDistance + childDepth.near + childDepth.stagger)) / nearestDistance + labelRise - 0.12;

/** Publish the dimensions shared by layout, projection and the CSS knot rows. */
export function setKnotSizes(layer: HTMLElement) {
  const values = {
    "knot-kind-line": knotRows.kind,
    "knot-path-line": knotRows.path,
    "knot-path-gap": knotRows.pathGap,
    "knot-marker-gap": knotRows.markerGap,
    "plain-width": plain.width,
    "plain-height": knotBox(false).height,
    "plain-padding-top": plain.paddingTop,
    "plain-padding-inline": plain.paddingInline,
    "plain-padding-bottom": plain.paddingBottom,
    "plain-kind-gap": plain.kindGap,
    "plain-name-line": plain.name,
    "plain-marker": markerPixels.plain,
    "uow-width": unitOfWork.width,
    "uow-height": knotBox(true).height,
    "uow-padding-top": unitOfWork.paddingTop,
    "uow-padding-inline": unitOfWork.paddingInline,
    "uow-padding-bottom": unitOfWork.paddingBottom,
    "uow-kind-gap": unitOfWork.kindGap,
    "uow-name-line": unitOfWork.name,
    "uow-marker": markerPixels.unitOfWork,
    "guard-seal": guardSeal,
    "detail-row": detailPixels.row,
    "detail-gap": detailPixels.gap,
    "list-height": listRows * detailPixels.row,
    "description-gap": descriptionPixels.gap,
    "description-line": descriptionPixels.line,
    "description-height": descriptionPixels.lines * descriptionPixels.line,
    "section-offset": sectionPixels.gap,
    "section-padding-inline": sectionPixels.padX,
    "section-padding-block": sectionPixels.padY,
    "section-border": sectionPixels.border,
    "section-gap": sectionPixels.sectionGap,
    "section-item-gap": sectionPixels.itemGap,
    "section-title-line": sectionPixels.title,
    "section-group-line": sectionPixels.group,
    "section-row-line": sectionPixels.row,
    "section-detail-line": sectionPixels.detail,
    "section-max-width": sectionPixels.maxWidth,
    "section-max-height": sectionPixels.maxHeight,
    "label-line": labelPixels.height,
    "label-count-gap": labelPixels.countGap,
  };
  for (const [name, value] of Object.entries(values)) {
    layer.style.setProperty("--" + name, value + "px");
  }
  layer.style.setProperty("--description-lines", String(descriptionPixels.lines));
}
