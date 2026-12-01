import type { ArchitectureCard } from "../architecture.ts";
import { compositionGroups, nodeIdentity, nodeName, nodeRelations } from "../graph.ts";
import type {
  CompositionBranch,
  ErrorRelation,
  Graph,
  GraphNode,
  GraphRelation,
  ModelRelation,
  Source,
} from "../graph.ts";
import { texts } from "../texts/index.ts";
import { categories, categoryKinds, categoryOf, hasPicker, modeOf } from "./categories.ts";
import type { Category } from "./categories.ts";
import { rootPoint } from "./layout-grid.ts";

type Vector = { x: number; y: number; z: number };
type LensRef = { id: string; children: LensRef[]; relation?: string; members?: LensRef[]; p?: Vector };

/** A line of a section of a card: what it names, where that is, and the card that it leads to. */
type CardRow = { text: string; detail?: string; id?: string };
/** What a card says besides what it is, in a title and the rows under it, which are in groups when the title splits. */
type CardSection = { title: string; groups: { label?: string; rows: CardRow[] }[] };

/** A card of the Blueprint: what the prototype draws of a unit. */
type BlueprintCard = {
  name: string;
  type: string;
  icon: string;
  detail: string;
  summary: string;
  children: string[];
  /** The sections of the card, which every card has the same way. */
  sections?: CardSection[];
  source?: { path: string; line: number; text: string; uri: string };
};

/** The data the Blueprint draws, in the shape of the prototype's own: cards, their layout and the layers of its lenses. */
export type BlueprintData = {
  target: { kind: string; name: string; summary: string };
  N: Record<string, BlueprintCard>;
  /** The plugs and input transports, by card: the side of the flow where each meets it, what names it, and its binding cards. */
  infrastructure: Record<string, { side: "input" | "output"; title: string; bindings: string[] }>;
  /** The plug or transport, and its binding card, that serve a port. */
  plugByPort: Record<string, { root: string; unit: string }>;
  /** The plug or transport that holds a binding card, and the port that it binds. */
  bindingByUnit: Record<string, { root: string; port: string }>;
  /** What a card publishes through its publishers: the type of the message, and the publisher. */
  publications: Record<string, { message: string; publisher: string }[]>;
  rootLayout: {
    nodes: { id: string; p: Vector }[];
    edges: [string, string][];
    labels: { text: string; count: string; p: Vector }[];
  };
  /** The views behind the Application, by mode: the category, and the kind of it when only that kind is shown. */
  graphLayouts: Record<
    string,
    {
      category: Category;
      kind?: string;
      z: number;
      title: string;
      summary: string;
      rootLabel: string;
      roots: LensRef[];
    }
  >;
  /** The kinds that each category has cards of, which its picker lists. Only the Flow, Behavior and Infrastructure pick. */
  pickers: Record<Category, { kind: string; label: string }[]>;
  /** `parent>child` occurrences that are shown once as a leaf which leads to the unit that is expanded elsewhere. */
  references: Set<string>;
  /** The Unit of Work that a card runs in. */
  uowByPath: Record<string, string>;
  navGroups: [string, string[]][];
};

/** The icon of a card, by the kind of its node. */
const icons: Record<string, string> = {
  expose: "expose",
  listener: "listener",
  scheduler: "clock",
  topic: "expose",
  broadcast: "listener",
  command: "flow",
  query: "flow",
  guard: "shield",
  hook: "clock",
  publisher: "plug",
  reader: "plug",
  writer: "plug",
  "unit-of-work": "layers",
  operation: "cube",
  event: "flow",
  group: "layers",
  composition: "layers",
  model: "cube",
  error: "shield",
  plug: "plug",
  resource: "plug",
  unit: "cube",
  config: "plug",
  capability: "layers",
};
/** What receives input: a plug that binds one of these is an input plug, any other is an output plug. */
const inputKinds = new Set(["expose", "listener", "scheduler", "topic", "broadcast"]);
/** The file that a node of a proposed architecture is in, which is no file of the workspace. */
const proposedFile = "(proposed)";
const proposedNode = (id: number, card: Pick<ArchitectureCard, "kind" | "name">): GraphNode => ({
  id,
  kind: card.kind,
  names: [card.name],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: [],
  references: [],
  decorations: [],
  location: { file: proposedFile, line: 0, uri: "", declaration: JSON.stringify(["[]", card.name]) },
});
/** What names the node that a card adds, as it names any node of a graph. */
export const proposedIdentity = (card: Pick<ArchitectureCard, "kind" | "name">) =>
  nodeIdentity(proposedNode(0, card), undefined)!;

/**
 * The graph with what the cards of an architecture add to it: a node for each added card, and each link of a card as a
 * relation of its node. A node that is modified or removed stays as it is, and so does the ID of each node of the graph.
 * What each card does is told by node.
 */
export function proposedGraph(
  graph: Graph,
  cards: ArchitectureCard[],
): { graph: Graph; descriptions: Map<number, string> } {
  const nodes = [...(graph.app ? [graph.app] : []), ...graph.definitions];
  let next = Math.max(0, ...nodes.map(({ id }) => id)) + 1;
  const added = new Map(
    cards.flatMap((card) => (card.action === "add" ? [[card.name, proposedNode(next++, card)]] : [])),
  );
  const existing = (reference: { kind: string; name: string; identity?: string | undefined }) =>
    nodes.find((node) =>
      reference.identity === undefined
        ? node.kind === reference.kind && nodeName(node) === reference.name
        : nodeIdentity(node, graph.root) === reference.identity,
    );
  const idOf = (to: ArchitectureCard["links"][number]["to"]) =>
    "card" in to
      ? (added.get(to.card)?.id ?? existing(cards.find((card) => card.name === to.card)!.target!)?.id)
      : existing(to)?.id;
  const descriptions = new Map<number, string>();
  const linked = new Map<number, GraphNode>();
  for (const card of cards) {
    const node = card.action === "add" ? added.get(card.name) : existing(card.target!);
    if (!node) {
      continue;
    }
    descriptions.set(node.id, card.description);
    linked.set(
      node.id,
      card.links.reduce((current, { relation, to }) => {
        const id = idOf(to);
        if (id === undefined) {
          return current;
        }
        return current.sections
          ? { ...current, sections: [...current.sections, { name: relation, entries: [{ name: relation, id }] }] }
          : { ...current, dependencies: [...current.dependencies, { name: relation, id, optional: false }] };
      }, node),
    );
  }
  const changed = (node: GraphNode) => linked.get(node.id) ?? node;
  return {
    graph: {
      ...graph,
      definitions: [...graph.definitions.map(changed), ...[...added.values()].map(changed)],
      ...(graph.app ? { app: changed(graph.app) } : {}),
      ...(graph.inputs
        ? {
            inputs: [
              ...graph.inputs,
              ...[...added.values()].filter(({ kind }) => inputKinds.has(kind)).map(({ id }) => id),
            ],
          }
        : {}),
    },
    descriptions,
  };
}

const kindName = (kind: string) => texts.blueprint.kinds[kind] ?? kind.replace(/^./, (c) => c.toUpperCase());
const identify = (id: number) => `n${id}`;
const vector = (x: number, y: number, z: number): Vector => ({ x, y, z });
const padded = (count: number) => String(count).padStart(2, "0");
/** How far behind the Application the layer of each category lies. */
const categoryDepth = { container: -284, flow: -52, behavior: -168, infrastructure: -110 } as const;

export function blueprintData(
  graph: Graph,
  target: { kind: string; name: string; file: string; line: number },
  /** What a card proposes, by node, which the cards that it is of tell. */
  descriptions = new Map<number, string>(),
): BlueprintData {
  const definitions = new Map(graph.definitions.map((node) => [node.id, node]));
  // A card names its file by the path from the workspace, which is the path that the files of a patch have.
  const workspace = graph.root === undefined ? "" : `${graph.root.replace(/\/$/, "")}/`;
  const relative = (file: string) => (file.startsWith(workspace) ? file.slice(workspace.length) : file);
  const where = (node: GraphNode) =>
    node.location && node.location.file !== proposedFile ? `${relative(node.location.file)}:${node.location.line}` : "";
  const sourceOf = (node: GraphNode) =>
    node.location?.source
      ? {
          source: {
            path: relative(node.location.file),
            line: node.location.line,
            text: node.location.source,
            uri: node.location.uri,
          },
        }
      : {};
  const placeOf = (source: Source | undefined) => (source ? `${relative(source.file)}:${source.line}` : undefined);
  // The events, errors and models of the operations are cards of their own, which the operations that share one share.
  const synthesized = (id: number | undefined) => id === undefined || !definitions.has(id);
  const eventId = (type: string) => `event:${type}`;
  const errorId = ({ type, id }: ErrorRelation) => (synthesized(id) ? `error:${type}` : identify(id!));
  const modelId = ({ name, id }: ModelRelation) => (synthesized(id) ? `model:${name}` : identify(id!));
  const noModelId = "group:no-model";
  const noOperationId = "group:no-operation";
  const operationsOf = graph.definitions.filter((node) => node.kind === "operation");
  const extraEvents = [
    ...new Set(operationsOf.flatMap(({ events }) => (events ?? []).map(({ type }) => eventId(type)))),
  ];
  const extraErrors = [
    ...new Set(
      operationsOf.flatMap(({ raises }) =>
        (raises ?? []).filter(({ id }) => synthesized(id)).map((error) => errorId(error)),
      ),
    ),
  ];
  const extraModels = [
    ...new Set(
      operationsOf.flatMap(({ models }) =>
        (models ?? []).filter(({ id }) => synthesized(id)).map((model) => modelId(model)),
      ),
    ),
  ];
  const row = (text: string, source: Source | undefined, id: string | undefined): CardRow => ({
    text,
    ...(placeOf(source) ? { detail: placeOf(source)! } : {}),
    ...(id ? { id } : {}),
  });
  /** What a card says besides what it is: what an operation publishes, raises and uses. */
  const sectionsOf = (node: GraphNode): CardSection[] => {
    const { sections: titles } = texts.blueprint;
    const raised = (expected: boolean | undefined) =>
      (node.raises ?? [])
        .filter((error) => error.expected === expected)
        .map((error) => row(error.type, error.source, errorId(error)));
    const found: CardSection[] = [
      {
        title: titles.publishes,
        groups: [{ rows: (node.events ?? []).map(({ type, source }) => row(type, source, eventId(type))) }],
      },
      {
        title: titles.raises,
        groups: [
          { label: titles.expected, rows: raised(true) },
          { label: titles.unexpected, rows: raised(false) },
          { label: titles.unclassified, rows: raised(undefined) },
        ],
      },
      {
        title: titles.model,
        groups: [{ rows: (node.models ?? []).map((model) => row(model.name, model.source, modelId(model))) }],
      },
    ];
    return found
      .map(({ title, groups }) => ({ title, groups: groups.filter(({ rows }) => rows.length) }))
      .filter(({ groups }) => groups.length);
  };

  // A transport serves the ports that it implements, and the inputs that it requires, with a binding card for each.
  // It sits in the bay of the side where it meets the flow: input transports take the inputs, plugs implement the rest.
  const bound = graph.definitions.flatMap((node) => {
    const ports = [
      ...new Set(
        nodeRelations(node)
          .filter(
            ({ id, implementation }) =>
              id !== node.id &&
              (implementation || inputKinds.has(definitions.get(id)?.kind ?? "")) &&
              definitions.has(id),
          )
          .map(({ id }) => id),
      ),
    ];
    return (node.kind === "plug" || node.kind === "unit") && ports.length ? [{ plug: node, ports }] : [];
  });
  const bays = new Set(bound.map(({ plug }) => plug.id));
  const served = new Map(bound.map(({ plug, ports }) => [plug.id, new Set(ports)]));
  const relations = (node: GraphNode) =>
    nodeRelations(node).filter(
      (edge) =>
        !edge.implementation && edge.id !== node.id && definitions.has(edge.id) && !served.get(node.id)?.has(edge.id),
    );

  // The hierarchy of a card is what it declares, guards first; cycles are cut where they close.
  const order = (node: GraphNode): GraphRelation[] => {
    const seen = new Set<number>();
    const unique = relations(node).filter((edge) => !seen.has(edge.id) && !!seen.add(edge.id));
    return [
      ...unique.filter((edge) => definitions.get(edge.id)?.kind === "guard"),
      ...unique.filter((edge) => definitions.get(edge.id)?.kind !== "guard"),
    ];
  };
  const incoming = new Set(graph.definitions.flatMap((node) => relations(node).map((edge) => edge.id)));
  const rootNodes = (graph.inputs ?? graph.definitions.filter(({ id }) => !incoming.has(id)).map(({ id }) => id))
    .map((id) => definitions.get(id))
    .filter(
      (node): node is GraphNode =>
        !!node && node.kind !== "unit-of-work" && node.kind !== "composition" && !bays.has(node.id),
    );

  const children = new Map<number, number[]>();
  const references = new Set<string>();
  const uowOf = new Map<number, number>();
  const expanded = new Set<number>();
  const visit = (node: GraphNode, path: Set<number>): void => {
    expanded.add(node.id);
    const next = new Set(path).add(node.id);
    const kept: number[] = [];
    for (const { id } of order(node)) {
      const child = definitions.get(id)!;
      if (child.kind === "unit-of-work") {
        uowOf.set(node.id, id);
        continue;
      }
      if (next.has(id)) {
        continue;
      }
      kept.push(id);
      if (expanded.has(id)) {
        references.add(`${identify(node.id)}>${identify(id)}`);
      } else {
        visit(child, next);
      }
      const inherited = uowOf.get(id);
      if (inherited !== undefined && !uowOf.has(node.id)) {
        uowOf.set(node.id, inherited);
      }
    }
    children.set(node.id, kept);
  };
  for (const node of rootNodes) {
    if (!expanded.has(node.id)) {
      visit(node, new Set());
    }
  }
  // The plugs and the Units of Work (with their hooks) are not reached from an input, but they are drawn.
  for (const node of [
    ...bound.map(({ plug }) => plug),
    ...[...new Set(uowOf.values())].map((id) => definitions.get(id)!),
  ]) {
    if (!expanded.has(node.id)) {
      visit(node, new Set());
    }
  }
  // Whatever is declared and not reached from an input stays reachable for the lenses.
  for (const node of graph.definitions) {
    if (!children.has(node.id)) {
      children.set(
        node.id,
        order(node)
          .map(({ id }) => id)
          .filter((id) => definitions.get(id)?.kind !== "unit-of-work"),
      );
    }
  }

  const N: Record<string, BlueprintCard> = {};
  for (const node of [...graph.definitions, ...(graph.app ? [graph.app] : [])]) {
    const type = kindName(node.kind);
    const icon = icons[node.kind] ?? "cube";
    const place = where(node);
    const sections = sectionsOf(node);
    N[identify(node.id)] = {
      name: nodeName(node),
      type: node.kind === "app" ? texts.studio.targetKind.app : type,
      icon,
      detail: place || type,
      summary: [type, ...(node.binding === "unknown" ? [] : [node.binding]), place, descriptions.get(node.id)]
        .filter(Boolean)
        .join(" · "),
      children: (node.kind === "app"
        ? order(node).map(({ id }) => id)
        : node.kind === "composition"
          ? [...new Set(node.members ?? [])]
          : (children.get(node.id) ?? [])
      ).map(identify),
      ...(sections.length ? { sections } : {}),
      ...sourceOf(node),
    };
  }
  // The card of an event, of an error that no node declares, and of a model that no node declares: one for each.
  const first = <T extends { source?: Source }>(items: T[], pick: (item: T) => string, id: string) =>
    items.find((item) => pick(item) === id);
  const shared = (id: string, name: string, kind: string, source: Source | undefined): void => {
    const place = placeOf(source);
    N[id] = {
      name,
      type: kindName(kind),
      icon: icons[kind] ?? "cube",
      detail: place ?? kindName(kind),
      summary: [kindName(kind), place].filter(Boolean).join(" · "),
      children: [],
    };
  };
  for (const id of extraEvents) {
    const event = first(
      operationsOf.flatMap(({ events }) => events ?? []),
      ({ type }) => eventId(type),
      id,
    );
    shared(id, event!.type, "event", event!.source);
  }
  for (const id of extraErrors) {
    const error = first(
      operationsOf.flatMap(({ raises }) => raises ?? []),
      errorId,
      id,
    );
    shared(id, error!.type, "error", error!.source);
  }
  for (const id of extraModels) {
    const model = first(
      operationsOf.flatMap(({ models }) => models ?? []),
      modelId,
      id,
    );
    shared(id, model!.name, "model", model!.source);
  }
  // The errors that a graph declares and no operation raises have the operations that raise them none to be under.
  const raisedIds = new Set(operationsOf.flatMap(({ raises }) => (raises ?? []).map((error) => errorId(error))));
  const unraisedErrors = graph.definitions
    .filter(({ id, kind }) => kind === "error" && !raisedIds.has(identify(id)))
    .map(({ id }) => identify(id));
  if (unraisedErrors.length) {
    N[noOperationId] = {
      name: texts.blueprint.noOperation,
      type: kindName("group"),
      icon: icons.group!,
      detail: texts.blueprint.noOperationDetail,
      summary: texts.blueprint.noOperationDetail,
      children: unraisedErrors,
    };
  }
  if (operationsOf.some(({ models }) => !(models ?? []).length)) {
    N[noModelId] = {
      name: texts.blueprint.noModel,
      type: kindName("group"),
      icon: icons.group!,
      detail: texts.blueprint.noModelDetail,
      summary: texts.blueprint.noModelDetail,
      children: [],
    };
  }

  // Each port that a plug binds has a binding card within the plug; the port names the plug that implements it.
  const infrastructure: BlueprintData["infrastructure"] = {};
  const plugByPort: BlueprintData["plugByPort"] = {};
  const bindingByUnit: BlueprintData["bindingByUnit"] = {};
  for (const { plug, ports } of bound) {
    const plugId = identify(plug.id);
    const units = ports.map((port) => `${plugId}-${identify(port)}`);
    infrastructure[plugId] = {
      side: ports.some((port) => inputKinds.has(definitions.get(port)!.kind)) ? "input" : "output",
      title: [nodeName(plug), where(plug)].filter(Boolean).join(" · "),
      bindings: units,
    };
    ports.forEach((port, i) => {
      const card = definitions.get(port)!;
      const portId = identify(port);
      N[units[i]!] = {
        name: nodeName(card),
        type: texts.blueprint.binding,
        icon: "plug",
        detail: texts.blueprint.bindingDetail(kindName(card.kind)),
        summary: texts.blueprint.binds(nodeName(plug), nodeName(card)),
        children: [],
        ...sourceOf(plug),
      };
      bindingByUnit[units[i]!] = { root: plugId, port: portId };
      if (!plugByPort[portId]) {
        plugByPort[portId] = { root: plugId, unit: units[i]! };
        N[portId]!.detail = nodeName(plug);
      }
    });
    N[plugId]!.children = [...units, ...N[plugId]!.children];
  }

  // A card that depends on a publisher publishes the type of message that the publisher takes.
  const publications: BlueprintData["publications"] = {};
  for (const node of graph.definitions) {
    const published = order(node).flatMap(({ id }) => {
      const publisher = definitions.get(id);
      return publisher?.kind === "publisher" && node.kind !== "publisher"
        ? [
            {
              message:
                publisher.sections?.find(({ name }) => name === "message type")?.entries[0]?.value ??
                nodeName(publisher),
              publisher: identify(id),
            },
          ]
        : [];
    });
    if (published.length) {
      publications[identify(node.id)] = published;
    }
  }

  // The overview: what receives input on the left and right, the Units of Work between them.
  const left = rootNodes.filter(({ kind }) => !["listener", "scheduler"].includes(kind));
  const right = rootNodes.filter(({ kind }) => ["listener", "scheduler"].includes(kind));
  const uows = [...new Set(rootNodes.flatMap(({ id }) => (uowOf.has(id) ? [uowOf.get(id)!] : [])))];
  const column = (nodes: { id: string }[], x: number, spacing = 2.55) =>
    nodes.map(({ id }, i) => ({
      id,
      p: vector(x, ((nodes.length - 1) / 2 - i) * spacing, [1.3, 0.2, 1.5, 1][i % 4]!),
    }));
  const leftLayout = column(
    left.map(({ id }) => ({ id: identify(id) })),
    -7.2,
  );
  const rightLayout = column(
    right.map(({ id }) => ({ id: identify(id) })),
    7.15,
  );
  const uowLayout = column(
    uows.map((id) => ({ id: identify(id) })),
    0,
    3.9,
  ).map((node) => ({ ...node, p: { ...node.p, z: 0.5 } }));
  const top = (layout: { p: Vector }[]) => Math.max(...layout.map(({ p }) => p.y)) + 1.65;
  const labels = [
    ...(leftLayout.length
      ? [
          {
            text: left.some(({ kind }) => kind === "expose")
              ? texts.blueprint.columns.inputPorts
              : texts.blueprint.columns.units,
            count: padded(left.length),
            p: vector(-7.2, top(leftLayout), 1.3),
          },
        ]
      : []),
    ...(uowLayout.length
      ? [{ text: texts.blueprint.columns.unitOfWork, count: padded(uows.length), p: vector(0, top(uowLayout), 0.5) }]
      : []),
    ...(rightLayout.length
      ? [{ text: texts.blueprint.columns.listeners, count: padded(right.length), p: vector(7.15, top(rightLayout), 1) }]
      : []),
  ];
  // The plugs wait in bays behind and beside the flow: input plugs on the left, output plugs on the right.
  const bayLayout = (["input", "output"] as const).map((side) => {
    const x = side === "input" ? -16.85 : 16.85;
    const ids = Object.keys(infrastructure).filter((id) => infrastructure[id]!.side === side);
    return {
      nodes: ids.map((id, i) => ({ id, p: vector(x, 2.65 - i * 2.65, -9) })),
      labels: ids.length
        ? [
            {
              text: side === "input" ? texts.blueprint.columns.inputPlugs : texts.blueprint.columns.outputPlugs,
              count: padded(ids.length),
              p: vector(x, 4.45, -9),
            },
          ]
        : [],
    };
  });
  const rootLayout = {
    nodes: [...leftLayout, ...uowLayout, ...rightLayout, ...bayLayout.flatMap(({ nodes }) => nodes)],
    edges: rootNodes.flatMap(({ id }): [string, string][] =>
      uowOf.has(id) ? [[identify(id), identify(uowOf.get(id)!)]] : [],
    ),
    labels: [...labels, ...bayLayout.flatMap(({ labels: bay }) => bay)],
  };

  const group = (label: string, nodes: GraphNode[]): [string, string[]][] =>
    nodes.length ? [[label, nodes.map(({ id }) => identify(id))]] : [];
  const navGroups: [string, string[]][] = [
    ...group(
      texts.blueprint.groups.exposures,
      rootNodes.filter(({ kind }) => kind === "expose"),
    ),
    ...group(
      texts.blueprint.groups.realtime,
      rootNodes.filter(({ kind }) => kind === "topic" || kind === "broadcast"),
    ),
    ...group(
      texts.blueprint.groups.listeners,
      rootNodes.filter(({ kind }) => kind === "listener"),
    ),
    ...group(
      texts.blueprint.groups.schedulers,
      rootNodes.filter(({ kind }) => kind === "scheduler"),
    ),
    ...group(
      texts.blueprint.groups.unitOfWork,
      uows.flatMap((id) => definitions.get(id) ?? []),
    ),
    ...group(
      texts.blueprint.groups.plugs,
      bound.map(({ plug }) => plug),
    ),
    ...group(
      texts.blueprint.groups.other,
      rootNodes.filter(({ kind }) => !["expose", "topic", "broadcast", "listener", "scheduler"].includes(kind)),
    ),
  ];

  // The other categories show the cards from another side, as layers behind the Application.
  const incomingRelations = new Map<number, GraphRelation[]>();
  for (const node of graph.definitions) {
    for (const edge of nodeRelations(node)) {
      incomingRelations.set(edge.id, [
        ...(incomingRelations.get(edge.id) ?? []),
        {
          id: node.id,
          relation: edge.implementation ? texts.graph.implementedBy : texts.graph.usedBy(edge.relation),
          ...(edge.implementation ? { implementation: true as const } : {}),
        },
      ]);
    }
  }
  /** A card that another root already shows below it is not a root of its own. */
  const topLevel = (refs: LensRef[]): LensRef[] => {
    const covered = new Set<string>();
    const within = (ref: LensRef): string[] => [ref.id, ...ref.children.flatMap(within)];
    return refs.filter((ref) => !covered.has(ref.id) && within(ref).every((id) => !!covered.add(id)));
  };
  const lensOf = (branch: CompositionBranch): LensRef => ({
    id: identify(branch.node.id),
    ...(branch.relation ? { relation: branch.relation } : {}),
    children: branch.cycle ? [] : branch.children.map(lensOf),
  });
  function lensChildren(app: GraphNode): LensRef[] {
    const entries = [...(app.sections ?? []), ...(graph.composition ?? [])].flatMap(({ name, entries: rows }) =>
      rows.flatMap(({ id }) => (id === undefined || !definitions.has(id) ? [] : [{ id, relation: name }])),
    );
    return compositionGroups(graph, { roots: [...new Set(entries.map(({ id }) => id))] })
      .flatMap(({ branches }) => branches)
      .map((branch) => ({
        ...lensOf(branch),
        relation: entries.find(({ id }) => id === branch.node.id)?.relation ?? "",
      }));
  }
  /** The compositions of a category: those of the API whose members it shows. */
  const compositionsOf = (category: Category) =>
    graph.definitions.filter((node) => node.kind === "composition" && categoryOf(node.composition ?? "") === category);
  /** A composition as a group card, which holds the cards of its members, the compositions among them as groups too. */
  const groupOf = (node: GraphNode, member: (id: number) => LensRef): LensRef => ({
    id: identify(node.id),
    children: [],
    members: [...new Set(node.members ?? [])].flatMap((id) => {
      const found = definitions.get(id);
      return found ? [found.kind === "composition" ? groupOf(found, member) : member(id)] : [];
    }),
  });
  /** The roots, with each composition that is not in another in place of the first of its members, and the others after. */
  const withCompositions = (refs: LensRef[], category: Category, member: (id: number) => LensRef): LensRef[] => {
    const all = compositionsOf(category);
    const nested = new Set(all.flatMap(({ members }) => members ?? []));
    const outermost = all.filter(({ id }) => !nested.has(id));
    const inside = (node: GraphNode): string[] =>
      [...new Set(node.members ?? [])].flatMap((id) => {
        const found = definitions.get(id);
        return found?.kind === "composition" ? inside(found) : [identify(id)];
      });
    const owner = new Map(outermost.flatMap((node) => inside(node).map((id) => [id, node] as const)));
    const placed = new Set<number>();
    const result = refs.flatMap((ref) => {
      const node = owner.get(ref.id);
      if (!node) {
        return [ref];
      }
      if (placed.has(node.id)) {
        return [];
      }
      placed.add(node.id);
      return [groupOf(node, member)];
    });
    return [...result, ...outermost.filter(({ id }) => !placed.has(id)).map((node) => groupOf(node, member))];
  };
  /** The cards of the nodes of the kinds, each with what it declares: Flow shows what a flow declares of flow, and so on. */
  const treeRoots = (category: "flow" | "infrastructure", kind?: string): LensRef[] => {
    const kinds = new Set(kind ? [kind] : categoryKinds(category));
    const own = (id: number) => categoryOf(definitions.get(id)?.kind ?? "") === category;
    const edges =
      category === "flow"
        ? (node: GraphNode) => nodeRelations(node).filter(({ id }) => own(id))
        : (node: GraphNode) => [
            ...nodeRelations(node),
            ...(incomingRelations.get(node.id) ?? []).filter(({ id, implementation }) => implementation || own(id)),
          ];
    const refs = compositionGroups(graph, {
      edges,
      roots: graph.definitions.filter((node) => kinds.has(node.kind)).map(({ id }) => id),
    }).flatMap(({ branches }) => branches.map(lensOf));
    const member = (id: number) =>
      compositionGroups(graph, { edges, roots: [id] }).flatMap(({ branches }) => branches.map(lensOf))[0]!;
    return kind ? refs : withCompositions(topLevel(refs), category, member);
  };
  /**
   * The cards of Behavior: a model, with the operations that use it, and below each operation the events that it
   * publishes and the errors that it raises, which the operations that share one share the card of. An operation with
   * several models is under each of them, and one with none is under a group of its own.
   */
  const behaviorRoots = (kind?: string): LensRef[] => {
    const operations = graph.definitions.filter((node) => node.kind === "operation");
    // A card is below an operation once, however often its declaration names it.
    const below = (operation: GraphNode): LensRef[] => [
      ...[...new Set((operation.events ?? []).map(({ type }) => eventId(type)))].map((id) => ({
        id,
        relation: texts.blueprint.relations.publishes,
        children: [],
      })),
      ...[...new Set((operation.raises ?? []).map((error) => errorId(error)))].map((id) => ({
        id,
        relation: texts.blueprint.relations.raises,
        children: [],
      })),
    ];
    const under = (models: string[] | undefined) =>
      operations
        .filter((operation) => {
          const used = (operation.models ?? []).map(modelId);
          return models ? used.some((id) => models.includes(id)) : !used.length;
        })
        .map((operation) => ({
          id: identify(operation.id),
          relation: texts.blueprint.relations.operation,
          children: below(operation),
        }));
    const models = [
      ...new Set([
        ...graph.definitions.filter(({ kind: k }) => k === "model").map(({ id }) => identify(id)),
        ...extraModels,
      ]),
    ].map((id) => ({ id, children: under([id]) }));
    const orphans = under(undefined);
    const noModel = orphans.length ? [{ id: noModelId, children: orphans }] : [];
    const leaves = (ids: string[]): LensRef[] => ids.map((id) => ({ id, children: [] }));
    const cards = (k: string) => graph.definitions.filter((node) => node.kind === k).map(({ id }) => identify(id));
    const errors = [...cards("error"), ...extraErrors];
    // An error that no operation raises is not loose among the models: it is under the group of those that have none.
    const noOperation = unraisedErrors.length ? [{ id: noOperationId, children: leaves(unraisedErrors) }] : [];
    const member = (id: number): LensRef =>
      definitions.get(id)?.kind === "operation"
        ? { id: identify(id), relation: texts.blueprint.relations.operation, children: below(definitions.get(id)!) }
        : { id: identify(id), children: [] };
    switch (kind) {
      case undefined:
        return withCompositions(
          [...models, ...noModel, ...leaves(cards("reader")), ...leaves(cards("capability")), ...noOperation],
          "behavior",
          member,
        );
      case "model":
        return models;
      case "operation":
        return [...models.filter(({ children }) => children.length), ...noModel];
      case "event":
        return leaves(extraEvents);
      case "error":
        return leaves(errors);
      default:
        return leaves(cards(kind));
    }
  };
  /** What each category has cards of, which its picker lists in the order of its kinds. */
  const present = (category: Category) => {
    const found = new Set(graph.definitions.map(({ kind }) => kind));
    if (extraEvents.length) {
      found.add("event");
    }
    if (extraErrors.length) {
      found.add("error");
    }
    return categoryKinds(category).filter((kind) => found.has(kind));
  };
  const pickers = Object.fromEntries(
    categories.map((category) => [
      category,
      hasPicker(category) ? present(category).map((kind) => ({ kind, label: kindName(kind) })) : [],
    ]),
  ) as BlueprintData["pickers"];
  const graphLayouts: BlueprintData["graphLayouts"] = {};
  for (const category of categories.filter((name): name is keyof typeof categoryDepth => name !== "application")) {
    const { title, label, description } = texts.blueprint.categories[category];
    const picks = [undefined, ...pickers[category].map(({ kind }) => kind)];
    for (const kind of picks) {
      const refs =
        category === "container"
          ? graph.app
            ? [{ id: identify(graph.app.id), children: lensChildren(graph.app) }]
            : []
          : category === "behavior"
            ? behaviorRoots(kind)
            : treeRoots(category, kind);
      const roots = refs.map((ref, i, all) => ({ ...ref, p: rootPoint(i, all.length, categoryDepth[category]) }));
      graphLayouts[modeOf(category, kind)] = {
        category,
        ...(kind ? { kind } : {}),
        z: categoryDepth[category],
        title: kind ? texts.blueprint.kindLayer(title, kindName(kind)) : title,
        rootLabel: kind ? texts.blueprint.kindLayer(label, kindName(kind).toUpperCase()) : label,
        summary: roots.length ? description : texts.blueprint.emptyLayer(description),
        roots,
      };
    }
  }

  return {
    target: {
      kind: texts.studio.targetKind[target.kind as keyof typeof texts.studio.targetKind],
      name: target.name,
      summary: `${target.file}:${target.line}`,
    },
    N,
    infrastructure,
    plugByPort,
    bindingByUnit,
    publications,
    rootLayout,
    graphLayouts,
    pickers,
    references,
    uowByPath: Object.fromEntries([...uowOf].map(([id, uow]) => [identify(id), identify(uow)])),
    navGroups,
  };
}
