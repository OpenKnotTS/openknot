import type { Field, GraphNode } from "../../graph.ts";
import type { Category, Kinded } from "../categories.ts";

/** The sections of what nothing wires: the models and errors that are unused, and the rest, which is not wired. */
export type Unwired = "unused" | "notWired";
/**
 * A knot of a view, with the knots below it. `section` is the section of the knot above that says it, when it is below as one
 * of the knots that the knot above says: it tells where the page puts it around the knot when that is open.
 */
export type LensRef = {
  id: string;
  children: LensRef[];
  /** The relation that the knot above has to it, by the name that the graph gives it, when no section says it. */
  relation?: string;
  members?: LensRef[];
  section?: SectionKey;
  /** The section of the roots of a view that the knot is in, when nothing in the target wires what it is. */
  unwired?: Unwired;
  /** The knot of the same open knot that this one follows, so that the line to it comes from that knot: a view follows its handler. */
  after?: string;
};

/**
 * A line of a section of a knot: what it names, where that is, and the knot that it leads to: `id` is a knot of the view, and
 * `event` is a knot that is opened in Flow, as the publisher of a message and the listener of an event are. A row that leads to none
 * only says its text.
 */
export type KnotRow = { text: string; detail?: string; title?: string; id?: string; event?: string };
/**
 * The kinds of section that a knot has, which tell what its rows are. Those that the table of the sections of the page has
 * (`sectionSides`) say where the knots that they lead to lie around an open knot; `returns` is only a row of a panel.
 */
export type SectionKey =
  | "usedBy"
  | "usages"
  | "outcomeOf"
  | "guards"
  | "topicGuards"
  | "consumes"
  | "publishedBy"
  | "publishedInto"
  | "operations"
  | "hooks"
  | "topics"
  | "broadcasts"
  | "handler"
  | "view"
  | "writers"
  | "publishers"
  | "publishes"
  | "listenedBy"
  | "subscribedBy"
  | "raises"
  | "model"
  | "models"
  | "mutations"
  | "queries"
  | "decorates"
  | "metadata"
  | "returns";
/** What a knot says besides what it is, in a title and the rows under it, which are in groups when the title splits. */
export type KnotSection = {
  key: SectionKey;
  title: string;
  groups: { label?: string; rows: KnotRow[] }[];
};

/** A knot of the Blueprint: what the prototype draws of a unit. */
export type BlueprintKnot = Kinded & {
  name: string;
  output?: string;
  /** What the knot says that it is: the name of its kind, or what it is when it is of no node. */
  type: string;
  icon: string;
  /** Where the knot is, by its short path, or else what it is. It is shown under the name, but where a plug serves the knot. */
  detail: string;
  /** The place in full, which `detail` shortens. */
  title?: string;
  summary: string;
  /** What the node is for, in its own words: the description of the knot, which the open knot says under its path. */
  description?: string;
  children: string[];
  /** The preceding sibling in an exposure, by child ID. Independent requirements have no order. */
  after?: Record<string, string>;
  /** The sections of the knot, which every knot has the same way. */
  sections?: KnotSection[];
  /** The decorations of the node, in the order that Wire applies them: the first is the innermost. The knot says that it is decorated, and lists them when it is open. */
  decorations?: string[];
  /** The guards that run before the knot, in the order that they run: the name of each, and its knot when the analysis resolves it. */
  guards?: { name: string; id?: string }[];
  /** What the knot declares and no knot says, in rows within it: those of a knot of metadata, the invariants of a model, the schedule of a scheduler. */
  details?: { label: string; value: string; fields?: Field[] }[];
  /**
   * What the knot lists, which it shows and hides in place by a link that says what it lists: the knots that a node requires, or
   * the errors it can raise. Each row leads to the knot that it names.
   */
  expandable?: { text: string; id: string }[];
  /** The relations that the node had and a Plan takes away, which the open knot lists: what each led to, and which relation it was. */
  removed?: { text: string; relation: string; id?: string }[];
  /**
   * The knot is no subject: it says what its owner says as one knot, which is its errors or its metadata, and is
   * there only while its owner is open. It has the look of what it says, which `style` names.
   */
  passive?: true;
  style?: "errors" | "metadata";
  source?: { path: string; line: number; text: string; uri: string };
  /** What the knot is, which holds when the graph is read again, which its ID does not (see identity.ts). */
  identity: string;
  /** The knot has no declaration and is the same as another, in the same place: a comment could not tell which it is on. */
  ambiguous?: true;
};

/** The data the Blueprint draws, which says what there is and not where it lies: the knots, the overview and the layers of the categories. */
export type BlueprintData = {
  target: { kind: string; name: string; summary: string; title?: string };
  N: Record<string, BlueprintKnot>;
  /** The plugs and input transports, by knot: the side of the flow where each meets it, what names it, and its binding knots. */
  infrastructure: Record<string, { side: "input" | "output"; title: string; bindings: string[] }>;
  /** The plug or transport, and its binding knot, that serve a port. */
  plugByPort: Record<string, { root: string; unit: string }>;
  /** The plug or transport that holds a binding knot, and the port that it binds. */
  bindingByUnit: Record<string, { root: string; port: string }>;
  /** What a knot publishes through its publishers: the type of the message, and the publisher. */
  publications: Record<string, { message: string; publisher: string }[]>;
  rootLayout: {
    edges: [string, string][];
    /** The label of a column of the overview has its number, and that of a bay of plugs its side. */
    labels: ({ text: string; count: string } & (
      | { column: number; side?: never }
      | { side: "input" | "output"; column?: never }
    ))[];
    /** The knots of each column of the overview: what receives input first, then the Units of Work, then the other kinds of inputs. */
    columns: string[][];
    /** What each composition holds, by its knot: the knots that lie below it when it is open. */
    members: Record<string, string[]>;
  };
  /** The views behind the Application, by mode: the category, and the pick of its picker when only that is shown. */
  graphLayouts: Record<
    string,
    {
      category: Category;
      pick?: string;
      title: string;
      summary: string;
      roots: LensRef[];
    }
  >;
  /**
   * What the picker of each category lists: the kinds that it has knots of. Only the Flow, Behavior and Infrastructure pick.
   */
  pickers: Record<Category, { pick: string; label: string }[]>;
  /** The distinct Units of Work reached through the handlers of each knot. */
  uowByPath: Record<string, string[]>;
  /** Where the application breaks the contract of its primitives. */
  violations: Violation[];
};

/**
 * A knot that breaks the contract of its primitive, and the knot that it does so with: the event that it leaves `unpublished`, the
 * operation whose change of state it leaves `unpersisted`, or the error that it `throws`, where it is to fail with an outcome.
 */
export type Violation = { rule: "unpublished" | "unpersisted" | "throws"; node: string; subject: string };

/** The nodes of a graph, by ID. */
export type Definitions = Map<number, GraphNode>;
