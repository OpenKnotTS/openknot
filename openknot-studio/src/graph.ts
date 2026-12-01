import { texts } from "./texts/index.ts";

type Dependency = { name: string; id?: number; optional: boolean };
/** Where a declaration is: its file and line, and its column. */
export type Source = { file: string; line: number; column?: number };
/** An event that an operation declares that it publishes: the `type` that it has, where its type is declared. */
export type EventRelation = { type: string; source?: Source };
/**
 * An error that an operation can fail with, as the type of its `run` says: the `type` of the error, whether the
 * `error()` call that defines it declares it `expected` (absent when the definition is not found), the node of it when
 * the graph has one, and where it is defined.
 */
export type ErrorRelation = { type: string; expected?: boolean; id?: number; source?: Source };
/** A model that an operation uses, by the model declaration that its `run` refers to. */
export type ModelRelation = { name: string; id?: number; source?: Source };
export type GraphNode = {
  id: number;
  kind: string;
  names: string[];
  binding: string;
  overrideValue?: string;
  lifetime: string;
  /** The factory call chain, as JSON of an `Instance`. */
  instance?: string;
  dependencies: Dependency[];
  references: number[];
  decorations: { dependencies: Dependency[] }[];
  /** Whether the `error()` call that defines an error node declares it expected, as `{ expected: true }`. */
  expected?: boolean;
  /** What an operation publishes: the events of its declared contract, none when it declares none. */
  events?: EventRelation[];
  /** A composition, which groups the nodes of its `members`: the API that it is of (`expose`, `writer`, `reader`, `operation`). */
  composition?: string;
  /** The nodes that a composition groups, which are what they are without it. */
  members?: number[];
  /** What an operation can fail with: the errors of the return type of its `run`, none when it cannot. */
  raises?: ErrorRelation[];
  /** The models that an operation refers to in its `run`, none when it refers to none. */
  models?: ModelRelation[];
  /** An entry that is declared in source (a guard of an exposure) also says where. */
  sections?: {
    name: string;
    entries: { name: string; id?: number; value?: string; source?: { file: string; line: number; column?: number } }[];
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
/** The factory calls that made a node, outermost first: the workspace file that holds each call and what it says. */
export type Instance = [file: string, call: string][];
/** What names a launch in any process, whatever else moved: where it is, under which declaration, what it says. */
export type Launch = { file: string; anchor: string; name: string; text: string };
/** What a selection is: a launch by what it says, any other target by its ID. */
export const selectionKey = ({ id, launch }: { id: string; launch?: Launch | undefined }) =>
  launch ? JSON.stringify([launch.file, launch.anchor, launch.text]) : id;
/** The arguments of the `graph` tool that name a selection. A proposal hands them to the host as data. */
export const selectionArguments = (selection: { id: string; launch?: Launch | undefined }) => ({
  applicationId: selection.id,
  ...(selection.launch ? { launch: selection.launch } : {}),
});
export type Graph = {
  /** The workspace that the files of the graph are in, as an absolute path. */
  root?: string;
  definitions: GraphNode[];
  problems: string[];
  inputs?: number[];
  app?: GraphNode;
  composition?: NonNullable<GraphNode["sections"]>;
};
/** What a workspace target is, in the order the picker lists them. */
export const targetKinds = ["app", "flow", "behavior"] as const;
export type TargetKind = (typeof targetKinds)[number];
export const nodeName = (node: GraphNode) =>
  node.location?.name ?? (node.names.join(", ") || `${node.kind} #${node.id}`);
/** The path of a file from the workspace root; a file outside it, or in a graph without a root, keeps its own path. */
function workspaceFile(root: string | undefined, file: string) {
  const prefix = root === undefined ? "" : `${root.replace(/\/$/, "")}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

/**
 * What a node is wherever the workspace is shown: its kind, its file in the workspace, what declares it (a name, or an
 * unnamed call by its text) and the factory calls that made it. Nothing else of a graph names it, since IDs only count
 * the nodes in the order of a walk.
 */
export function nodeIdentity(node: GraphNode, root: string | undefined): string | undefined {
  const { location } = node;
  const declared = location?.declaration ?? location?.site;
  return location && declared !== undefined
    ? JSON.stringify([node.kind, workspaceFile(root, location.file), declared, node.instance ?? null])
    : undefined;
}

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

/** Match the unique declaration used to locate a card in the refreshed graph. */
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

export type GraphRelation = { id: number; relation: string; implementation?: true };

export function nodeRelations(node: GraphNode): GraphRelation[] {
  const edges: GraphRelation[] = node.sections
    ? node.sections.flatMap(({ name, entries }) =>
        entries.flatMap(({ id }) =>
          id === undefined
            ? []
            : [
                {
                  id,
                  relation: name,
                  ...(node.kind === "plug" && name === "port" ? { implementation: true as const } : {}),
                },
              ],
        ),
      )
    : node.dependencies.flatMap(({ id, name }) => (id === undefined ? [] : [{ id, relation: name }]));
  for (const id of node.references) {
    if (!edges.some((edge) => edge.id === id)) {
      edges.push(
        node.kind === "plug" ? { id, relation: "port", implementation: true } : { id, relation: texts.graph.reference },
      );
    }
  }
  for (const decoration of node.decorations) {
    for (const { id, name } of decoration.dependencies) {
      if (id !== undefined) {
        edges.push({ id, relation: `${texts.graph.decoration}: ${name}` });
      }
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
    const inputReferences = node.references.filter((id) =>
      ["expose", "listener", "scheduler"].includes(nodes.get(id)?.kind ?? ""),
    );
    for (const id of new Set(inputReferences)) {
      if (!nodes.has(id)) {
        continue;
      }
      const existing = adapters.get(id) ?? [];
      existing.push(node.id);
      adapters.set(id, existing);
    }
  }
  const edges =
    options?.edges ??
    ((node: GraphNode): GraphRelation[] => [
      ...nodeRelations(node),
      ...(adapters.get(node.id) ?? []).map((id) => ({
        id,
        relation: texts.graph.adapter,
        implementation: true as const,
      })),
    ]);
  const incoming = rootIds
    ? new Set<number>()
    : new Set(graph.definitions.flatMap((node) => edges(node).map((edge) => edge.id)));
  const reached = new Set<number>();
  let remaining = 500;
  const branch = (node: GraphNode, path: Set<number>, relation?: string, implementation?: true): CompositionBranch => {
    const cycle = path.has(node.id);
    reached.add(node.id);
    const next = new Set(path).add(node.id);
    const children: CompositionBranch[] = [];
    let truncated = false;
    if (!cycle) {
      for (const edge of edges(node)) {
        if (
          !nodes.has(edge.id) ||
          (node.kind === "plug" && path.has(edge.id) && adapters.get(edge.id)?.includes(node.id))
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
          children.push(branch(target, next, edge.relation, edge.implementation));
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
    : graph.definitions.filter((node) => node.kind === "expose" || node.kind === "listener" || !incoming.has(node.id));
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
