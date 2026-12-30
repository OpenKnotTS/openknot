import { texts } from "../../texts/index.ts";
import { runSections } from "../blueprint-data/relations.ts";
import { categoryOf, defaultCategory, drawsCategory } from "../categories.ts";
import { knotBox, listRows, maxDetailRows } from "../knot-size.ts";
import { isRenamed } from "./review-status.js";
import { S } from "./state.js";

// What a knot says that it is is what the adapter writes, from the same tokens.
export const knotType = {
  ...texts.blueprint.kinds,
  app: texts.studio.targetKind.app,
};

export function pathUnits(focus) {
  let current = focus;
  for (let index = S.history.length - 1; current; index--) {
    const units = S.uowByPath[current.id];
    if (units) {
      return units;
    }
    // A shared dependency can have several parents. Follow the path that opened it.
    const step = S.history[index];
    const caller = step?.view === S.graphMode && hierarchy.get(step.key);
    current = caller && caller.children.includes(current.key) ? caller : hierarchy.get(current.parent);
  }
  return [];
}

// What a view is called: the Application is the architecture itself, any other is the layer of the data.
export const graphTitle = (mode) =>
  mode === "architecture" ? texts.blueprint.categories.application.title : S.graphLayouts[mode]?.title;

// The category that a view is of, and the kind that its picker picks when only that is shown.
export const categoryOfMode = (mode) => (mode === "architecture" ? defaultCategory : S.graphLayouts[mode].category);
export const pickOfMode = (mode) => (mode === "architecture" ? null : (S.graphLayouts[mode].pick ?? null));

export const isHandler = (d) => d.type === knotType.command || d.type === knotType.query;

export const isUow = (id) => S.N[id]?.type === knotType["unit-of-work"];

/** The knots that the lines of the Focused view join to a knot: by what the graph has, or by what a Plan takes away. */
const linkedTo = (o, gone) =>
  (S.graphLayouts[o.alternate]?.links ?? []).flatMap(({ from, to, removed }) =>
    removed !== gone || (from !== o.id && to !== o.id) ? [] : [graphKey(o.alternate, from === o.id ? to : from)],
  );

/** The knots of these keys that are in front, by the ID of each: what is on a page that is not shown is not. */
const inFront = (keys) => new Set(keys.filter((key) => S.facing.has(key)).map((key) => hierarchy.get(key).id));

/**
 * What is a knot beside a knot of the scene, by the ID of each: the open knot has around it all that it leads to, a knot beside it
 * has the open one, and in the Focused view each has the knots that it is linked to.
 */
export const besideOf = (o) =>
  inFront([...linkedTo(o, false), ...(o.key === S.current.key ? o.children : [S.current.key])]);

/**
 * What a knot of the scene says of others within itself: the names of the guards that it is drawn wrapped by, what it requires, or
 * lists as a knot that is no subject, and what a Plan takes from it. This is the one rule of it: what is a knot beside it is not
 * said by it too, nor is a relation that is drawn as gone. A knot that is only referred to says none.
 */
export function saidBy(o) {
  const { guards = [], expandable = [], removed = [] } = S.N[o.id];
  if (o.reference || !(guards.length || expandable.length || removed.length)) {
    return { guards: [], listed: [], removed: [] };
  }
  const beside = besideOf(o);
  const gone = inFront(linkedTo(o, true));
  return {
    guards: guards.filter(({ id }) => !id || !beside.has(id)).map(({ name }) => name),
    listed: expandable.filter(({ id }) => !beside.has(id)),
    removed: removed.filter(({ id }) => !id || !gone.has(id)),
  };
}

/**
 * How many rows of what it declares and lists a knot of the scene says: a knot that is only referred to has none, whatever its knot
 * has. They are the rows of a knot of metadata; the link of what a knot lists, which is a row; and what the list shows, when it is
 * open, which is no more rows than a list has room for, and the decorations of the knot that is open and what a Plan takes from
 * it, which share that room.
 */
export const detailRows = (o) => {
  const knot = S.N[o.id];
  if (o.reference) {
    return 0;
  }
  if (knot.details) {
    const lines = knot.details.reduce(
      (count, { value, fields }) =>
        count +
        1 +
        (fields ? fields.reduce((rows, field) => rows + (field.alternative ? 2 : 1), 0) : value.split("\n").length),
      0,
    );
    return Math.min(maxDetailRows, lines);
  }
  const { listed, removed } = saidBy(o);
  const open = o.key === S.current.key ? (knot.decorations?.length ?? 0) + removed.length : 0;
  const summary = listed.length && !knot.passive ? 1 : 0;
  return summary + Math.min(listRows, (o.expanded ? listed.length : 0) + open);
};

/**
 * Whether a knot of the scene says what it is for, under its path: the knot that is open does, when it has a description. The
 * knot that is open is the one of the current key: a knot is known to be selected only after the scene is laid out.
 */
export const described = (o) => o.key === S.current.key && !!S.N[o.id].description;

/** The box of a knot of the scene, with the rows that it says of what it declares and lists, what it is for, its guards, and its new name. */
export const boxOf = (o) =>
  knotBox(
    isUow(o.id) && !o.reference,
    detailRows(o),
    described(o),
    !!S.N[o.id].output,
    saidBy(o).guards.length > 0,
    isRenamed(o.id),
  );

export const typedError = (id) => S.N[id]?.type === knotType.error;

/**
 * Whether a knot is said only while its owner is open: an error, and the knots that say the errors and the metadata of
 * a knot as one. They are its own knots in front, so that below a knot that is not open they are not previewed, and are not drawn.
 */
export const saidOpen = (id) => typedError(id) || !!S.N[id]?.passive;

/**
 * Whether a knot is one that is not said: see `saidOpen`. `active` are the knots that are shown in front.
 */
export const unsaid = (key, active) => saidOpen(hierarchy.get(key).id) && !active.has(key);

export const graphKey = (mode, id) => "@" + mode + "/" + id;

export const hierarchy = new Map();
export const occurrences = new Map();

/**
 * Whether a knot of the scene belongs to the view that is shown: the knots of the Application have no other view, and those of a
 * category are the ones that its view lays out. What a view lays out is placed by it, and no other is: the knots of the views that
 * are not shown are where they were, hidden.
 */
export const ofView = (o) => (o.alternate ?? "architecture") === S.graphMode;

/**
 * A knot is joined to the knot that has it below it as its own, when another has it too: `home` is the key of the first, which each
 * of the others lists among its children. It says who joined it, with what the one that joined says of it (`meta`), and whether it
 * has the knot below it (`holds`) or only says it, as what uses it does: the knots that have it lay it out and keep it in view,
 * and what only says it has a line to it and brings it when it is open.
 */
export const join = (home, key, meta, holds = true) => {
  const o = hierarchy.get(home);
  (o.joiners ??= []).push({ key, holds, ...(meta ? { meta } : {}) });
};

/** The keys of what has a knot below it: the knot that has it as its own, and each that is joined to it as one that has it. */
export const holdersOf = (o) => [
  ...(o.parent ? [o.parent] : []),
  ...(o.joiners ?? []).filter(({ holds }) => holds).map(({ key }) => key),
];

/**
 * What a knot is said by: what the knot that has it says of it, which is the knot that it is joined to by `from`, or else the
 * knot that has it below it as its own. A knot that several have is in the section that each of them says it in.
 */
export const metaOf = (key, from) => {
  const o = hierarchy.get(key);
  return o?.joiners?.find((joiner) => joiner.key === from)?.meta ?? o?.lensMeta;
};

/** The keys of a knot and of the knots that hold it, up to its root. */
export function pathKeys(key) {
  const set = new Set();
  for (let o = hierarchy.get(key); o; o = o.parent ? hierarchy.get(o.parent) : null) {
    set.add(o.key);
  }
  return set;
}

// The kind of node that a knot of this type is.
const kinds = new Map(Object.entries(knotType).map(([kind, type]) => [type, kind]));
export const kindOfType = (type) => kinds.get(type);

/**
 * Whether a knot is of a layer that the view does not draw as itself: it is only referred to there, which is the one thing that
 * a ring says. A knot that no category lists is none: it is what another says of itself.
 */
export const outsideView = (id, mode) =>
  !drawsCategory(categoryOfMode(mode), categoryOf(kindOfType(S.N[id]?.type) ?? ""));

/** What the open knot runs: the knot itself, which the data says of the same sections (see `runSections`), and not a reference. */
const running = (section) => ({ side: "bottom", flow: "out", reference: !runSections.has(section) });

/**
 * The spatial language of an open knot, the same for every kind of knot: where the knots lie that it says by a section, around
 * it, by the key of the section. This is the one place that says so, and a section that is not in it is not around the knot but
 * below it, in depth, as the knots that are the knot's own are. What a knot requires is no knot around it: it is listed in it.
 *
 * - `side`: top is what the knot works on, its model; left is what uses it, and the reverse of what any knot says of another;
 *   bottom is what it runs, from the knot down: its guards, then its handler and its view, or what a command or a query runs;
 *   bottom left and bottom right are the two groups of what a model declares, its mutations and its queries; right is what it
 *   says of itself: its errors, its events and its metadata, as knots of their own, and who is told of it.
 * - `flow`: set only when the link between the open knot and the knot of the section is an execution or a data flow, and then
 *   it says the direction of the link, from the open knot to the knot (`out`) or from the knot to the open knot (`in`). A link
 *   that has none is structural, a dependency: it has no direction. Both are solid lines: only the two links that bind a plug
 *   to its port are dashed.
 * - `reference`: whether the knot is only referred to there: it is where it is, in another view or below another knot, and
 *   leads to it. What the open knot runs is not: it is the knot itself, with what it runs below it, and a knot that several run
 *   is one knot, which each of them has a line to. The errors that the open knot raises, its metadata, and the mutations and
 *   queries of a model, are not either: they are the open knot's own, and are shown in place. A knot that says what the open knot
 *   says as one, as its events, is none either.
 * - `style`: the look of the knots of the section, when it is its own and not that of the knots: the errors of the open knot.
 */
export const sectionSides = {
  // Top: what the knot works on.
  models: { side: "top", reference: true },
  model: { side: "top", reference: true },
  // Left: what uses the knot, and the reverse of what a knot says of another.
  usedBy: { side: "left", reference: true },
  // What uses a knot, as knots of their own, which it holds in its layer: the operations that have a model.
  usages: { side: "left", reference: false },
  outcomeOf: { side: "left", reference: true },
  publishedBy: { side: "left", flow: "in", reference: true },
  // The guards of a topic, and under them the knots that publish into it: the flow is from them to it.
  topicGuards: { side: "left", flow: "in", reference: true },
  publishedInto: { side: "left", flow: "in", reference: true },
  // Bottom: what the knot runs, in the order that it runs it, from the guards to what they guard.
  guards: running("guards"),
  handler: running("handler"),
  view: running("view"),
  operations: running("operations"),
  hooks: running("hooks"),
  writers: running("writers"),
  publishers: running("publishers"),
  // Bottom left and bottom right: what a model declares.
  mutations: { side: "bottomLeft", reference: false },
  queries: { side: "bottomRight", reference: false },
  // Right: what the knot says of itself, and who is told of it.
  topics: { side: "right", reference: true },
  broadcasts: { side: "right", reference: true },
  publishes: { side: "right", flow: "out", reference: true },
  consumes: { side: "right", flow: "in", reference: true },
  raises: { side: "right", flow: "out", reference: false, style: "errors" },
  metadata: { side: "right", reference: false },
  listenedBy: { side: "right", flow: "out", reference: true },
  subscribedBy: { side: "right", flow: "out", reference: true },
  decorates: { side: "right", reference: true },
};

/** Where the section of a knot is, among the sections: the order in which those of one side are stacked. */
export const sectionOrder = Object.keys(sectionSides);

/** Whether a knot of a view is only referred to, as the section of the knot above that says it makes it. */
export const isReference = (ref) => !!sectionSides[ref.section]?.reference && !S.N[ref.id]?.passive;
