import { shownName, nodeRelations } from "../../graph.ts";
import type { ErrorRelation, Graph, GraphNode, GraphRelation, MemberUse, ModelRelation, Source } from "../../graph.ts";
import { shortPath } from "../../short-path.ts";
import { texts } from "../../texts/index.ts";
import { identify } from "./shared.ts";
import type { KnotRow, KnotSection, Definitions } from "./types.ts";

/**
 * What a graph says of its events, errors and models: the ids of their knots, and the sections that tell them: what an operation
 * publishes, raises and uses, and what publishes and listens to an event.
 */
export function behaviorOf(
  graph: Graph,
  definitions: Definitions,
  placeOf: (source: Source | undefined) => string | undefined,
  /** The nodes that nothing in the target wires. */
  unused: ReadonlySet<number>,
) {
  // The events, errors and models of the operations are knots of their own, which the operations that share one share.
  const synthesized = (id: number | undefined) => id === undefined || !definitions.has(id);
  const eventId = (type: string) => `event:${type}`;
  const errorId = ({ type, id }: ErrorRelation) => (synthesized(id) ? `error:${type}` : identify(id!));
  const modelId = ({ name, id }: ModelRelation) => (synthesized(id) ? `model:${name}` : identify(id!));
  /** The knot of a mutation or a query of a model: one for each, by the model and its name. */
  const memberId = (model: GraphNode, section: string, name: string) =>
    `member:${identify(model.id)}:${section}:${name}`;
  const callerId = (use: MemberUse) => {
    if ("source" in use) {
      return `source:${use.source.uri}:${use.source.column}`;
    }
    const node = definitions.get(use.id);
    return node && use.section && use.name ? memberId(node, use.section, use.name) : identify(use.id);
  };
  const operationsOf = graph.definitions.filter((node) => node.kind === "operation");
  const eventsOf = graph.definitions.flatMap(({ events, listens }) => [...(events ?? []), ...(listens ?? [])]);
  const extraEvents = [...new Set(eventsOf.map(({ type }) => eventId(type)))];
  const extraErrors = [
    ...new Set(
      operationsOf.flatMap(({ raises }) =>
        (raises ?? []).filter(({ id }) => synthesized(id)).map((error) => errorId(error)),
      ),
    ),
  ];
  // The models of an operation: the ones that its `run` uses, and the ones that its declared return type is.
  const modelsOf = ({ models, returns }: GraphNode) => [...(models ?? []), ...(returns ?? [])];
  const extraModels = [
    ...new Set(
      operationsOf.flatMap((node) =>
        modelsOf(node)
          .filter(({ id }) => synthesized(id))
          .map((model) => modelId(model)),
      ),
    ),
  ];
  // What each node is used by, from what every node declares that it uses, with the name that the declaration gives the relation.
  // A node that wraps another, as a decoration does, does not use it.
  const incoming = new Map<number, GraphRelation[]>();
  for (const node of graph.definitions) {
    for (const edge of nodeRelations(node).filter(({ wraps }) => !wraps)) {
      const used = incoming.get(edge.id) ?? [];
      used.push({
        id: node.id,
        relation: edge.relation,
        ...(edge.implementation ? { implementation: true as const } : {}),
      });
      incoming.set(edge.id, used);
    }
  }
  /** The nodes that use a node, each once, with the relations that it has to it: what implements it is not one of them. */
  const usedByOf = (node: GraphNode) => {
    const callers = new Map<number, { id: string; name: string; relations: Set<string> }>();
    for (const { id, relation, implementation } of incoming.get(node.id) ?? []) {
      const caller = definitions.get(id);
      if (caller && !implementation) {
        callers.set(id, callers.get(id) ?? { id: identify(id), name: shownName(caller), relations: new Set() });
        callers.get(id)!.relations.add(relation);
      }
    }
    return [...callers.values()].map(({ id, name, relations }) => ({
      id,
      name,
      relation: [...relations].map(texts.graph.relationName).join(", "),
    }));
  };
  /** What uses an operation, which its panel says in the Application. */
  const callersOf = (node: GraphNode) => (node.kind === "operation" ? usedByOf(node) : []);
  /** The events that an operation publishes: what a publisher publishes is said by the knots of the events, and not by its own. */
  const emittedBy = (node: GraphNode) => (node.kind === "operation" ? (node.events ?? []) : []);
  // The publishers that publish each event and the listeners that listen to it, each once, which the knots of an event say.
  const publishersOf = new Map<string, GraphNode[]>();
  const listenersOf = new Map<string, GraphNode[]>();
  const index = (found: Map<string, GraphNode[]>, node: GraphNode, types: { type: string }[] | undefined) => {
    for (const id of new Set((types ?? []).map(({ type }) => eventId(type)))) {
      const nodes = found.get(id) ?? [];
      nodes.push(node);
      found.set(id, nodes);
    }
  };
  for (const node of graph.definitions.filter(({ kind }) => kind === "publisher")) {
    index(publishersOf, node, node.events);
  }
  for (const node of graph.definitions.filter(({ kind }) => kind === "listener")) {
    index(listenersOf, node, node.listens);
  }
  const row = (text: string, source: Source | undefined, id: string | undefined): KnotRow => {
    const place = placeOf(source);
    return { text, ...(place ? { detail: shortPath(place), title: place } : {}), ...(id ? { id } : {}) };
  };
  /** What a knot says besides what it is: what an operation publishes, raises and uses. */
  const sectionsOf = (node: GraphNode): KnotSection[] => {
    const { sections: titles } = texts.blueprint;
    const raised = (expected: boolean | undefined) =>
      (node.raises ?? [])
        .filter((error) => error.expected === expected)
        .map((error) => row(error.type, error.source, errorId(error)));
    const found: KnotSection[] = [
      {
        key: "usedBy",
        title: titles.usedBy,
        groups: [{ rows: callersOf(node).map(({ id, name, relation }) => ({ text: name, detail: relation, id })) }],
      },
      {
        key: "publishes",
        title: titles.publishes,
        groups: [{ rows: emittedBy(node).map(({ type, source }) => row(type, source, eventId(type))) }],
      },
      {
        key: "raises",
        title: titles.raises,
        groups: [
          { label: titles.expected, rows: raised(true) },
          { label: titles.unexpected, rows: raised(false) },
          { label: titles.unclassified, rows: raised(undefined) },
        ],
      },
      {
        key: "model",
        title: titles.model,
        groups: [{ rows: (node.models ?? []).map((model) => row(model.name, model.source, modelId(model))) }],
      },
      // What the declared return type is, which the operation does not use: the knot of the model is reached from here.
      {
        key: "returns",
        title: titles.returns,
        groups: [{ rows: (node.returns ?? []).map((model) => row(model.name, model.source, modelId(model))) }],
      },
    ];
    return found
      .map(({ key, title, groups }) => ({ key, title, groups: groups.filter(({ rows }) => rows.length) }))
      .filter(({ groups }) => groups.length);
  };
  /**
   * What an event says besides what it is: the publishers that publish it and the listeners that listen to it, which are knots of
   * Flow and are opened there. Both are what the message types of the nodes say, and a node whose message type does not say the
   * event is not one of them.
   */
  const eventSectionsOf = (id: string): KnotSection[] => {
    const { sections: titles } = texts.blueprint;
    const where = (node: GraphNode) =>
      node.location ? { file: node.location.file, line: node.location.line } : undefined;
    const publishers = publishersOf.get(id) ?? [];
    const listeners = listenersOf.get(id) ?? [];
    return [
      {
        key: "publishedBy" as const,
        title: titles.publishedBy,
        groups: [{ rows: publishers.map((node) => row(shownName(node), where(node), identify(node.id))) }],
      },
      {
        key: "listenedBy" as const,
        title: titles.listenedBy,
        groups: [
          {
            rows: listeners.map((node) => ({
              ...row(shownName(node), where(node), undefined),
              event: identify(node.id),
            })),
          },
        ],
      },
    ]
      .map(({ key, title, groups }) => ({ key, title, groups: groups.filter(({ rows }) => rows.length) }))
      .filter(({ groups }) => groups.length);
  };
  // The errors that a graph declares and no operation raises are not below any operation: they are under a group of their own,
  // unless nothing wires them, and then they are unused, which is a section of its own.
  const raisedIds = new Set(operationsOf.flatMap(({ raises }) => (raises ?? []).map((error) => errorId(error))));
  const unraisedErrors = graph.definitions
    .filter(({ id, kind }) => kind === "error" && !raisedIds.has(identify(id)) && !unused.has(id))
    .map(({ id }) => identify(id));
  return {
    eventId,
    errorId,
    modelId,
    memberId,
    callerId,
    operationsOf,
    extraEvents,
    eventsOf,
    extraErrors,
    extraModels,
    modelsOf,
    incoming,
    usedByOf,
    publishersOf,
    listenersOf,
    sectionsOf,
    eventSectionsOf,
    unraisedErrors,
  };
}

export type Behavior = ReturnType<typeof behaviorOf>;
