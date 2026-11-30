import type { ArchitectureCard } from "../architecture.ts";
import { compositionGroups, nodeIdentity, nodeName, nodeRelations } from "../graph.ts";
import type { CompositionBranch, Graph, GraphNode, GraphRelation } from "../graph.ts";
import { texts } from "../texts/index.ts";

type Vector = { x: number; y: number; z: number };
type LensRef = { id: string; children: LensRef[]; relation?: string; p?: Vector };

/** A card of the Blueprint: what the prototype draws of a unit. */
type BlueprintCard = {
  name: string;
  type: string;
  icon: string;
  detail: string;
  summary: string;
  children: string[];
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
  graphLayouts: Record<string, { z: number; title: string; summary: string; rootLabel: string; roots: LensRef[] }>;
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
const lensDepth = { events: -52, plugs: -110, models: -168, errors: -226, composition: -284 } as const;
const lensKinds = {
  events: new Set(["publisher", "listener", "topic", "broadcast"]),
  models: new Set(["model"]),
  errors: new Set(["error"]),
};
const infrastructureKinds = new Set(["resource", "plug", "unit-of-work", "capability", "config", "unit", "hook"]);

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
    .filter((node): node is GraphNode => !!node && node.kind !== "unit-of-work" && !bays.has(node.id));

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
    N[identify(node.id)] = {
      name: nodeName(node),
      type: node.kind === "app" ? texts.studio.targetKind.app : type,
      icon,
      detail: place || type,
      summary: [type, ...(node.binding === "unknown" ? [] : [node.binding]), place, descriptions.get(node.id)]
        .filter(Boolean)
        .join(" · "),
      children: (node.kind === "app" ? order(node).map(({ id }) => id) : (children.get(node.id) ?? [])).map(identify),
      ...sourceOf(node),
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

  // The other lenses show the same cards from another side, as layers behind the architecture.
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
  const lensRoots = (mode: keyof typeof lensDepth): LensRef[] => {
    const outgoing = (node: GraphNode) => nodeRelations(node);
    const usedBy = (node: GraphNode) => incomingRelations.get(node.id) ?? [];
    let ids: number[];
    let edges: (node: GraphNode) => GraphRelation[];
    if (mode === "composition") {
      return graph.app ? [{ id: identify(graph.app.id), children: lensChildren(graph.app) }] : [];
    }
    if (mode === "plugs") {
      ids = graph.definitions.filter(({ kind }) => infrastructureKinds.has(kind)).map(({ id }) => id);
      edges = (node) => [
        ...outgoing(node),
        ...usedBy(node).filter(
          ({ id, implementation }) => implementation || infrastructureKinds.has(definitions.get(id)?.kind ?? ""),
        ),
      ];
    } else {
      ids = graph.definitions.filter(({ kind }) => lensKinds[mode].has(kind)).map(({ id }) => id);
      edges =
        mode === "errors"
          ? usedBy
          : mode === "models"
            ? (node) => [...outgoing(node), ...(node.kind === "model" ? usedBy(node) : [])]
            : (node) => [...outgoing(node), ...usedBy(node).filter(({ implementation }) => !implementation)];
    }
    return topLevel(
      compositionGroups(graph, { edges, roots: ids }).flatMap((groupOfBranches) =>
        groupOfBranches.branches.map(lensOf),
      ),
    );
  };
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
  const graphLayouts: BlueprintData["graphLayouts"] = {};
  for (const mode of Object.keys(lensDepth) as (keyof typeof lensDepth)[]) {
    // The roots of a layer lie in a grid, four across, so that a target with many of them stays in view.
    const roots = lensRoots(mode).map((ref, i, all) => {
      const across = Math.min(4, all.length);
      return {
        ...ref,
        p: vector(
          ((i % across) - (across - 1) / 2) * 7.6,
          0.25 + ((Math.ceil(all.length / across) - 1) / 2 - Math.floor(i / across)) * 3.6,
          lensDepth[mode],
        ),
      };
    });
    const { title, label, description } = texts.blueprint.layers[mode];
    graphLayouts[mode] = {
      z: lensDepth[mode],
      title,
      rootLabel: label,
      summary: roots.length ? description : texts.blueprint.emptyLayer(description),
      roots,
    };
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
    references,
    uowByPath: Object.fromEntries([...uowOf].map(([id, uow]) => [identify(id), identify(uow)])),
    navGroups,
  };
}
