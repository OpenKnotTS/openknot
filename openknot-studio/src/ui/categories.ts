/** The categories that the graph is looked at by, in the order that the Blueprint lists them. */
export const categories = ["container", "application", "flow", "behavior", "infrastructure"] as const;
export type Category = (typeof categories)[number];

/** The layers a Plan may change. */
export const planLayers = ["behavior", "flow", "plugs", "container"] as const;
export type Layer = (typeof planLayers)[number];
/** The category that the Blueprint shows first. */
export const defaultCategory: Category = "application";

/**
 * The kinds of node that each category shows, in the order that its picker lists them. A kind belongs to the category of
 * the package that declares it: Flow for `@openknot-ts/flow`, Behavior for `@openknot-ts/behavior` (its events and errors
 * too), and Infrastructure for `@openknot-ts/wire`; the application definition is the Container. Flow hooks belong to a Unit of Work.
 * Wire hooks belong to application startup and shutdown. The Application is every
 * node, and picks none.
 */
const kindsOf: Record<Exclude<Category, "application">, readonly string[]> = {
  container: ["app"],
  flow: [
    "expose",
    "topic",
    "broadcast",
    "listener",
    "scheduler",
    "command",
    "query",
    "guard",
    "publisher",
    "writer",
    "unit-of-work",
    "flow-hook",
  ],
  behavior: ["model", "operation", "event", "error", "reader", "capability"],
  infrastructure: ["plug", "decoration", "resource", "config", "unit", "hook"],
};

/** The kind that a category shows when it is chosen from the list of categories, where its picker is not all of them. */
export const defaultKind: Partial<Record<Category, string>> = { flow: "expose", behavior: "operation" };

/** Whether a category has a picker of its kinds: the Container and the Application are one view each. */
export const hasPicker = (category: Category) =>
  category === "flow" || category === "behavior" || category === "infrastructure";

/** The kinds of a category, in the order of its picker. */
export const categoryKinds = (category: Category): readonly string[] =>
  category === "application" ? [] : kindsOf[category];

/** The category of a kind of node: the one that lists it, or none when only the Application shows it. */
export const categoryOf = (kind: string): Exclude<Category, "application"> | undefined =>
  (Object.keys(kindsOf) as Exclude<Category, "application">[]).find((category) => kindsOf[category].includes(kind));

/**
 * The category of a node, which is the one rule for it: the category that lists its kind, and, for a composition, which no category
 * lists, the category of the API that it groups (`operation` and `reader` are Behavior, `expose` and `writer` are Flow).
 */
const categoryOfNode = ({ kind, composition }: { kind: string; composition?: string }) =>
  categoryOf(kind === "composition" && composition !== undefined ? composition : kind);

/** The Plan layer of a node, including the layer of a composition's API. */
export const planLayerOf = (node: { kind: string; composition?: string }) => {
  const category = categoryOfNode(node);
  return category === "infrastructure" ? "plugs" : category;
};

/**
 * Whether a view of a category draws the knots of another as themselves: the Container and the Application draw every knot, Flow
 * draws those of Behavior that it runs too, and the others only their own. A knot that no category lists is drawn wherever it is
 * said (`of` is none). What a view does not draw it only refers to.
 */
export const drawsCategory = (view: Category, of: Exclude<Category, "application"> | undefined) =>
  of === undefined ||
  view === "container" ||
  view === "application" ||
  of === view ||
  (view === "flow" && of === "behavior");

/** What a view of the graph is called: the Application is the architecture itself, any other is a layer behind it. */
export const modeOf = (category: Category, pick?: string | null) =>
  category === "application" ? "architecture" : pick ? `${category}:${pick}` : category;
