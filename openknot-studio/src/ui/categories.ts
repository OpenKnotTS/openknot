/** The categories that the graph is looked at by, in the order that the Blueprint lists them. */
export const categories = ["container", "application", "flow", "behavior", "infrastructure"] as const;
export type Category = (typeof categories)[number];

/** The category that the Blueprint shows first. */
export const defaultCategory: Category = "application";

/**
 * The kinds of node that each category shows, in the order that its picker lists them. A kind belongs to the category of
 * the package that declares it: Flow for `@openknot-ts/flow`, Behavior for `@openknot-ts/behavior` (its events and errors
 * too), and Infrastructure for `@openknot-ts/wire`; the application definition is the Container. A `hook` is declared
 * by both of the first and the last, and a graph names it by one kind, which is the wire hook. The Application is every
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
  ],
  behavior: ["model", "operation", "event", "error", "reader", "capability"],
  infrastructure: ["plug", "resource", "config", "unit", "hook"],
};

/** Whether a category has a picker of its kinds: the Container and the Application are one view each. */
export const hasPicker = (category: Category) =>
  category === "flow" || category === "behavior" || category === "infrastructure";

/** The kinds of a category, in the order of its picker. */
export const categoryKinds = (category: Category): readonly string[] =>
  category === "application" ? [] : kindsOf[category];

/** The category of a kind of node: the one that lists it, or none when only the Application shows it. */
export const categoryOf = (kind: string): Exclude<Category, "application"> | undefined =>
  (Object.keys(kindsOf) as Exclude<Category, "application">[]).find((category) => kindsOf[category].includes(kind));

/** What a view of the graph is called: the Application is the architecture itself, any other is a layer behind it. */
export const modeOf = (category: Category, kind?: string | null) =>
  category === "application" ? "architecture" : kind ? `${category}:${kind}` : category;
