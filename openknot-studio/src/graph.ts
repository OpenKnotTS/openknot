import type { Selection } from "./application-graph.ts";
import { nodeIdentity } from "./identity.ts";
import { texts } from "./texts/index.ts";

type Dependency = { name: string; id?: number; optional: boolean };
/** Where a declaration is: its file and line, and its column. */
export type Source = { file: string; line: number; column?: number };
/** An event that an operation or a publisher publishes, or that a listener listens to: the `type` that it has, where its type is declared. */
export type EventRelation = { type: string; source?: Source };
/**
 * An error that an operation can fail with, as the type of its `run` says: the `type` of the error, whether the
 * `error()` call that defines it declares it `expected` (absent when the definition is not found), the node of it when
 * the graph has one, and where it is defined.
 */
export type ErrorRelation = { type: string; expected?: boolean; id?: number; source?: Source };
/** A model that an operation uses, by the model declaration that its `run` refers to. */
export type ModelRelation = { name: string; id?: number; source?: Source };
/** A use of a model member, by a knot, another member, or a standalone function. */
export type MemberUse =
  | { id: number; section?: string; name?: string }
  | { name: string; source: Source & { uri: string }; value: string };
/**
 * A row of what a type is made of: a field of it, or, with no name, a type that the rows after it are the fields of. The first row of
 * each member of a union after the first is an `alternative`.
 */
export type Field = { name: string; type: string; alternative?: true };
export type GraphNode = {
  id: number;
  kind: string;
  names: string[];
  binding: string;
  overrideValue?: string;
  lifetime: string;
  /** The factory call chain, as JSON of an `Instance`. */
  instance?: string;
  /** What tells a node that a factory returns from the others that it returns: what its call is bound to, or the call itself. */
  made?: string;
  /** What the factory call that returns the node is bound to, which declares it whatever the factory is: its own source does not. */
  bound?: Binding;
  /** The constants that the source binds a node to when its own declaration does not name it, as a factory's does not. */
  aliases?: string[];
  dependencies: Dependency[];
  references: number[];
  /** The decorations of the node, as the ids of their nodes, in the order that Wire applies them: the first is the innermost. */
  decorations: number[];
  /** Whether the `error()` call that defines an error node declares it expected, as `{ expected: true }`. */
  expected?: boolean;
  /** What an operation or a publisher publishes: the events of its declared contract or message type, none when it declares none. */
  events?: EventRelation[];
  /** An operation that can return a change of state, which is a created, an updated or a deleted one. */
  changes?: true;
  /** What a listener listens to: the events that its message type is, none when its message type does not say them. */
  listens?: EventRelation[];
  /** A composition, which groups the nodes of its `members`: the API that it is of (`expose`, `writer`, `reader`, `operation`). */
  composition?: string;
  /** The nodes that a composition groups, which are what they are without it. */
  members?: number[];
  /** What an operation can fail with: the errors of the return type of its `run`, none when it cannot. */
  raises?: ErrorRelation[];
  /** The models that an operation refers to in its `run`, none when it refers to none. */
  models?: ModelRelation[];
  /**
   * The models that the declared return type of an operation is: the `model()` declarations that its `typeof` names, in the
   * state of its head or in the return type of its `run`. A model that no declaration of the return type leads to is none.
   */
  returns?: ModelRelation[];
  /**
   * An entry that is declared in source (a guard of an exposure) also says where. What a primitive says about itself, read
   * from its declaration and from nothing that it is called, is in these sections, and what the source does not resolve is
   * not in them:
   * - a model: `mutations` and `queries`, an entry for each name that it declares, `state`, the type argument of
   *   `model<State>()` (a model with a schema has none), and `invariants`, whose value is `schema` or `function`;
   * - an exposure: `output`, the successful result after its view, when known;
   * - a reader or a writer of a function, `reader<F>()` and `writer<F>()`: `input`, the parameters of `F`, and `output`,
   *   what it returns, when `F` is one function;
   * - a node whose `run` raises errors: `errors`, those it fails with, `failure(X())`, and `throws`, those it throws,
   *   `throw X()`. They are not one relation: an error is the outcome of the first and is thrown at the second;
   * - a decoration: `target`, the node that it wraps, and `requirements`.
   * An entry of `mutations` or `queries` also says the `errors` of its outcome, as an operation's `raises` does: the nodes of
   * the `error()` definitions that its result can fail with, and only those that the graph has a node of, and the `throws` that it
   * throws, as those of a `run` are, which are no outcome of it.
   */
  sections?: {
    name: string;
    entries: {
      name: string;
      id?: number;
      value?: string;
      /** What the type that an `input` or an `output` says is made of, when it has fields to list. */
      fields?: Field[];
      usedBy?: MemberUse[];
      errors?: number[];
      throws?: number[];
      source?: { file: string; line: number; column?: number; uri?: string };
    }[];
  }[];
  /** `declaration`, `name` and `body` identify a declaration by its name and order among those of that name; `name` is the one it declares. */
  location?: {
    file: string;
    line: number;
    /** Where its declaration is in the file, in characters and in lines, when its source is carried. */
    offset?: number;
    endOffset?: number;
    endLine?: number;
    /** The call of the API that defines the node, in characters. */
    definition?: { offset: number; endOffset: number };
    column?: number;
    /** An unnamed call by its text and its order among identical calls in its source file. */
    site?: string;
    uri: string;
    declaration?: string;
    name?: string;
    body?: string;
    source?: string;
  };
};
type NodeLocation = NonNullable<GraphNode["location"]>;
/** The declaration that a factory call is bound to: where it is, and the factory calls that it is itself in, as JSON of an `Instance`. */
export type Binding = Pick<
  NodeLocation,
  "file" | "offset" | "endOffset" | "line" | "endLine" | "definition" | "body"
> & {
  declaration: string;
  instance?: string;
};
/** The factory calls that made a node, outermost first: the workspace file that holds each call and what it says. */
export type Instance = [file: string, call: string][];
/** Where a launch is: its file, the declaration that starts it, and the name that the container is called. */
export type Launch = { file: string; anchor: string; name: string };
/** A launch that uses a Flow. Its graph is requested separately. */
export type ContainerEntry = {
  id: string;
  name: string;
  file: string;
  line: number;
  launch: Launch;
  ambiguous?: true;
};
/** What names a selection: the target by its ID, with the container of a Flow when it has one. */
export const selectionKey = ({ applicationId, container }: Selection) =>
  container === undefined ? applicationId : JSON.stringify([applicationId, container]);
/** The arguments of the tools that name a selection, which are what a selection is and no more. A proposal hands them to the host as data. */
export const selectionArguments = ({ applicationId, container }: Selection): Selection => ({
  applicationId,
  ...(container === undefined ? {} : { container }),
});
export type Graph = {
  /** The workspace that the files of the graph are in, as an absolute path. */
  root?: string;
  definitions: GraphNode[];
  problems: string[];
  inputs?: number[];
  /** The sources listed as inputs, with each composition kept as a group. `inputs` holds the effective ports. */
  declaredInputs?: number[];
  /**
   * The nodes that nothing in the target wires, as ids of `definitions`: what a selection (`includeOnly`, `exclude`, `when`)
   * takes out, and what the packages of the target declare that its roots do not reach. A model or an error that some code
   * refers to is not one. A target that is a package has no container to lack anything, so it names only what its consumers
   * declare: the packages that depend on its own, and that no target has. It is the target's: a node is the same in every
   * target, and this is what the target does with it.
   */
  unused?: number[];
  /**
   * The nodes of a module whose selection (`includeOnly`, `exclude`, `when`) the analysis could not decide statically, as ids of
   * `definitions`. They stay in the graph and nothing wires them, so it is always a subset of `unused`: what the launch would
   * activate of them is not known. A node that a decided selection excludes is not one of them: its exclusion is known.
   */
  unresolved?: number[];
  app?: GraphNode;
  composition?: NonNullable<GraphNode["sections"]>;
};
/**
 * The nodes that code uses by naming them, and that no wiring reaches: one that nothing in the target wires is unused, and any
 * other kind is not wired. The analysis keeps one that code refers to out of the unused; the page puts each in its section.
 */
export const valueKinds = new Set(["model", "error"]);
/** Invoked by input transports. Subscriptions also carry Wire's InputMarker, but bind through output plugs. */
export const inputPortKinds: ReadonlySet<string> = new Set(["expose", "listener", "scheduler"]);
export const subscriptionKinds: ReadonlySet<string> = new Set(["topic", "broadcast"]);
export const inputKinds: ReadonlySet<string> = new Set([...inputPortKinds, ...subscriptionKinds]);
/** Each of these ports has a single implementation, including the two subscription types. */
export const outputPortKinds: ReadonlySet<string> = new Set([
  "publisher",
  "reader",
  "writer",
  "unit-of-work",
  ...subscriptionKinds,
]);
/** The kinds that Wire does not compose a decoration of: only units and contracts are decorated. */
export const undecorated: ReadonlySet<string> = new Set(["decoration", "resource", "hook", "flow-hook", "plug"]);
export const hookPhases = ["beforeCommit", "afterCommit", "afterRollback", "afterCompletion"] as const;
/** The framework APIs that can declare a composition node. */
export const compositionApis = new Map([
  ["@openknot-ts/flow", new Set(["expose", "writer"])],
  ["@openknot-ts/behavior", new Set(["operation", "reader"])],
]);
/** What a workspace target is, in the order the picker lists them. */
export const targetKinds = ["flow", "behavior"] as const;
export type TargetKind = (typeof targetKinds)[number];
/** What a node is called: its declared name, its names, or, when it has none, what it is. Never its ID, which no other graph shares. */
export const nodeName = (node: GraphNode) =>
  node.location?.name ?? (node.names.join(", ") || texts.graph.unnamed(node.kind));
/** What a node is called where each node is shown: a node that a factory returns is told from the others that it returns. */
export const shownName = (node: GraphNode) => node.made ?? nodeName(node);
/** The nodes of a graph by their identity; an identity that several nodes share names none of them. */
export function nodesByIdentity(graph: Graph): Map<string, GraphNode> {
  const found = new Map<string, GraphNode | null>();
  for (const node of [...graph.definitions, ...(graph.app ? [graph.app] : [])]) {
    const identity = nodeIdentity(node, graph.root);
    if (identity !== undefined) {
      found.set(identity, found.has(identity) ? null : node);
    }
  }
  return new Map([...found].flatMap(([identity, node]) => (node ? [[identity, node] as const] : [])));
}

/** Match the unique declaration used to locate a knot in the refreshed graph. */
export function refreshedDeclaration(previous: GraphNode, graph: Graph, prior?: Graph): GraphNode | undefined {
  if (!previous.location?.declaration) {
    return undefined;
  }
  if (previous.kind === "app") {
    return graph.app?.location?.file === previous.location.file &&
      graph.app.location.declaration === previous.location.declaration
      ? graph.app
      : undefined;
  }
  const sameDeclaration = (node: GraphNode) =>
    node.kind === previous.kind &&
    node.instance === previous.instance &&
    node.location?.file === previous.location!.file &&
    node.location?.declaration === previous.location!.declaration;
  if (prior && prior.definitions.filter(sameDeclaration).length !== 1) {
    return undefined;
  }
  const matches = graph.definitions.filter(sameDeclaration);
  return matches.length === 1 ? matches[0] : undefined;
}

export type CompositionBranch = {
  node: GraphNode;
  relation?: string;
  children: CompositionBranch[];
  cycle: boolean;
  truncated?: boolean;
  implementation?: true;
};
type CompositionGroup = { kind: "exposures" | "listeners" | "other"; branches: CompositionBranch[] };

/**
 * `usedBy` is the other side of a relation that the node at the other end declares, which a tree does not lead back along.
 * `implementation` is a relation that is not a use of what it names, since the node is what implements it, and `wraps` one
 * that is not a use either, since the node is around what it names. Neither is a knot that uses the other.
 */
export type GraphRelation = { id: number; relation: string; implementation?: true; usedBy?: true; wraps?: true };

/** The section of each kind that names what the node is not a use of, and how: a plug implements its port, a decoration wraps its target. */
const notUsed: Record<string, { section: string; flag: Pick<GraphRelation, "implementation" | "wraps"> }> = {
  plug: { section: "port", flag: { implementation: true } },
  decoration: { section: "target", flag: { wraps: true } },
};

type TypedRelation = {
  field: "events" | "listens" | "raises" | "models" | "returns";
  relation: string;
  shared?: "event" | "error";
  section?: true;
};
/**
 * The relations that a node holds in a `field` of their own, and what each is called. `shared` is the kind that names what it leads
 * to when no node declares it (see `sharedIdentity`): no plan is told of a model that no node declares. A relation with `section` is
 * in the section of its name too.
 */
export const typedRelations: readonly TypedRelation[] = [
  { field: "events", relation: "publishes", shared: "event" },
  { field: "listens", relation: "listens", shared: "event" },
  { field: "raises", relation: "raises", shared: "error" },
  { field: "models", relation: "models", section: true },
  { field: "returns", relation: "returns" },
];

export function nodeRelations(node: GraphNode): GraphRelation[] {
  // The errors that a node throws are a violation of it, and no relation of it: the application is not to throw them.
  const edges: GraphRelation[] = node.sections
    ? node.sections
        .filter(({ name }) => name !== "throws")
        .flatMap(({ name, entries }) =>
          entries.flatMap(({ id }) =>
            id === undefined
              ? []
              : [
                  {
                    id,
                    relation: name,
                    ...(notUsed[node.kind]?.section === name ? notUsed[node.kind]!.flag : {}),
                  },
                ],
          ),
        )
    : node.dependencies.flatMap(({ id, name }) => (id === undefined ? [] : [{ id, relation: name }]));
  if (!node.references.length) {
    return edges;
  }
  const linked = new Set(edges.map(({ id }) => id));
  for (const id of node.references) {
    if (!linked.has(id)) {
      linked.add(id);
      edges.push(
        node.kind === "plug" ? { id, relation: "port", implementation: true } : { id, relation: texts.graph.reference },
      );
    }
  }
  return edges;
}

/** The knot's own wiring, with expanded application inputs represented by their declared sources. */
export function declaredSections(graph: Graph | undefined, node: GraphNode): GraphNode["sections"] {
  const sections = node.sections;
  if (node.kind !== "app" || !graph?.declaredInputs) {
    return sections;
  }
  const names = new Map(graph.definitions.map((definition) => [definition.id, nodeName(definition)]));
  const entries = graph.declaredInputs.map((id) => ({ id, name: names.get(id)! }));
  return [{ name: "inputs", entries }, ...(sections ?? []).filter(({ name }) => name !== "inputs")];
}

/** Relations of declarations used by Plan and conformance. The Blueprint keeps the effective wiring for navigation. */
export function declaredRelations(graph: Graph | undefined, node: GraphNode): GraphRelation[] {
  const sections = declaredSections(graph, node);
  const edges = nodeRelations(sections ? { ...node, sections } : node);
  if (!node.members?.length) {
    return edges;
  }
  const members = new Set(edges.filter(({ relation }) => relation === "members").map(({ id }) => id));
  for (const id of node.members) {
    if (!members.has(id)) {
      members.add(id);
      edges.push({ id, relation: "members" });
    }
  }
  return edges;
}

/** Build a hierarchy only from declared edges, preserving shared dependencies and stopping cycles. */
export function compositionGroups(
  graph: Graph,
  options?: { edges?: (node: GraphNode) => GraphRelation[]; roots?: readonly number[] },
): CompositionGroup[] {
  const rootIds = options?.roots;
  const nodes = new Map(graph.definitions.map((node) => [node.id, node]));
  const adapters = new Map<number, number[]>();
  for (const node of graph.definitions) {
    if (node.kind !== "plug") {
      continue;
    }
    const inputReferences = node.references.filter((id) => inputPortKinds.has(nodes.get(id)?.kind ?? ""));
    for (const id of new Set(inputReferences)) {
      if (!nodes.has(id)) {
        continue;
      }
      const existing = adapters.get(id) ?? [];
      existing.push(node.id);
      adapters.set(id, existing);
    }
  }
  const declared =
    options?.edges ??
    ((node: GraphNode): GraphRelation[] => [
      ...nodeRelations(node),
      ...(adapters.get(node.id) ?? []).map((id) => ({
        id,
        relation: texts.graph.adapter,
        implementation: true as const,
      })),
    ]);
  // A node that wraps another is around it, and does not lead to it: the tree of what it wraps is not under it.
  const edges = (node: GraphNode) => declared(node).filter(({ wraps }) => !wraps);
  const incoming = rootIds
    ? new Set<number>()
    : new Set(graph.definitions.flatMap((node) => edges(node).map((edge) => edge.id)));
  const reached = new Set<number>();
  let remaining = 500;
  const branch = (
    node: GraphNode,
    path: Set<number>,
    relation?: string,
    implementation?: true,
    from?: { id: number; usedBy?: true },
  ): CompositionBranch => {
    const cycle = path.has(node.id);
    reached.add(node.id);
    const next = new Set(path).add(node.id);
    const children: CompositionBranch[] = [];
    let truncated = false;
    if (!cycle) {
      for (const edge of edges(node)) {
        if (
          !nodes.has(edge.id) ||
          (node.kind === "plug" && path.has(edge.id) && adapters.get(edge.id)?.includes(node.id)) ||
          // A relation that is declared at one end and said at the other is one relation: it is not followed back.
          ((edge.usedBy || from?.usedBy) && edge.id === from?.id)
        ) {
          continue;
        }
        if (remaining <= 0 || path.size >= 24) {
          truncated = true;
          break;
        }
        remaining--;
        const target = nodes.get(edge.id);
        if (target) {
          children.push(
            branch(target, next, edge.relation, edge.implementation, {
              id: node.id,
              ...(edge.usedBy ? { usedBy: true as const } : {}),
            }),
          );
        }
      }
    }
    return {
      node,
      ...(implementation ? { implementation } : {}),
      ...(relation ? { relation } : {}),
      cycle,
      children,
      ...(truncated ? { truncated } : {}),
    };
  };
  const groups: CompositionGroup[] = [
    { kind: "exposures", branches: [] },
    { kind: "listeners", branches: [] },
    { kind: "other", branches: [] },
  ];
  const roots = rootIds
    ? rootIds.flatMap((id) => nodes.get(id) ?? [])
    : graph.definitions.filter((node) => inputKinds.has(node.kind) || !incoming.has(node.id));
  for (const node of roots) {
    const group = node.kind === "expose" ? groups[0]! : node.kind === "listener" ? groups[1]! : groups[2]!;
    group.branches.push(branch(node, new Set()));
  }
  for (const node of graph.definitions) {
    if (!rootIds && !reached.has(node.id)) {
      groups[2]!.branches.push(branch(node, new Set()));
    }
  }
  return groups.filter((group) => group.branches.length);
}
