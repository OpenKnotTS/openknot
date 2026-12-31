import { hookPhases, inputKinds, shownName } from "../../graph.ts";
import type { Field, Graph, GraphNode } from "../../graph.ts";
import { texts } from "../../texts/index.ts";
import { categoryOfNode } from "../categories.ts";
import type { Behavior } from "./behavior.ts";
import type { Hierarchy } from "./hierarchy.ts";
import { icons, identify } from "./shared.ts";
import type { BlueprintKnot, Definitions, KnotRow, LensRef, SectionKey } from "./types.ts";

type Builder = (node: GraphNode) => LensRef[];
type Placed = Exclude<SectionKey, "returns">;

/** What a row says of a knot that it leads to: what the knot is called, and its ID. */
type KnotRef = Required<Pick<KnotRow, "text" | "id">>;
/** What a knot declares of itself, as a row: what it is called, what the declaration says of it, and the fields that this has. */
type Detail = [label: string, read: (node: GraphNode) => string, fields?: (node: GraphNode) => Field[] | undefined];
/** A primitive exposes its direct neighbours, events, errors and inline details. */
type Row = {
  around: Builder[];
  errors?: (node: GraphNode) => KnotRef[];
  events?: { section: "publishes" | "consumes"; of: (node: GraphNode) => { type: string }[] | undefined };
  details?: Detail[];
  layer?: true;
};

/**
 * The sections of what a knot runs, in the order that it runs it: the knots of them are the knots that run, each with what it runs.
 * The page has the same sections as the ones that are no reference (see `sectionSides`).
 */
export const runSections: ReadonlySet<SectionKey> = new Set([
  "guards",
  "handler",
  "view",
  "operations",
  "hooks",
  "writers",
  "publishers",
]);

/** A knot that a knot says as one, with the section that says it: the knot itself, when it is not the knot of a node. */
export type Said = { section: Placed; id: string; knot?: Omit<BlueprintKnot, "identity"> };

/**
 * What the primitives say of each other, as the knots around an open knot, by kind: only the sections that have knots are there.
 * What a knot says is what the primitives declare: the entries of its sections, what runs below it and what uses it, the events of
 * its types and the errors of its outcome. Nothing is read from a name. Each knot lists all of its requirements.
 * What a knot runs (`runSections`) is the knot that runs, with what that runs in turn below it, so that a view of Flow goes from an
 * exposure through its command and the operations of that to the knots of Behavior. The others are references to the knot that
 * they are, which has no knots of its own where it is said.
 */
export function relationsOf(graph: Graph, definitions: Definitions, behavior: Behavior, hierarchy: Hierarchy) {
  const { eventId, errorId, modelId, memberId, callerId, incoming, usedByOf, publishersOf, listenersOf } = behavior;
  const entryIds = (node: GraphNode, name: string) =>
    (node.sections ?? [])
      .filter((section) => section.name === name)
      .flatMap(({ entries }) => entries.flatMap(({ id }) => (id !== undefined && definitions.has(id) ? [id] : [])));
  const ref = (id: string, section: Placed): LensRef => ({ id, section, children: [] });
  const refs = (section: Placed, ids: string[]) => [...new Set(ids)].map((id) => ref(id, section));
  /** The knots of what a node runs, each with what it runs in turn: a knot that several run is the same below each of them. */
  const running = (section: Placed, ids: number[]): LensRef[] =>
    [...new Set(ids)].map((id) => ({ ...ref(identify(id), section), children: carried(id) }));
  const carries = new Map<number, LensRef[]>();
  /** Nested knots have the same relations as their roots. References terminate the traversal. */
  const carried = (id: number): LensRef[] => {
    if (!carries.has(id)) {
      carries.set(id, aroundOf(definitions.get(id)!));
    }
    return carries.get(id)!;
  };
  /** The knots that a node leads to by a section of its own: what its declaration says, as it says it. */
  const entered =
    (section: Placed, name: string = section): Builder =>
    (node) =>
      runSections.has(section)
        ? running(section, entryIds(node, name))
        : refs(section, entryIds(node, name).map(identify));
  /** What a row says of a node, whose knot it leads to. */
  const refOf = (node: GraphNode): KnotRef => ({ text: shownName(node), id: identify(node.id) });
  const refTo = (id: number) => refOf(definitions.get(id)!);
  /** Errors share a disclosure when more than one can occur. */
  const errorsOf = (owner: string, errors: KnotRef[]): Said[] => {
    const section = "raises" as const;
    const unique = [...new Map(errors.map((error) => [error.id, error])).values()];
    if (unique.length < 2) {
      return unique.map(({ id }) => ({ section, id }));
    }
    const { lists } = texts.blueprint;
    return [
      {
        section,
        id: `errors:${owner}`,
        knot: {
          name: lists.title(lists.errors, unique.length),
          type: lists.errors,
          icon: icons.error!,
          detail: "",
          summary: "",
          children: [],
          passive: true,
          style: "errors",
          expandable: unique,
        },
      },
    ];
  };
  /** The knot of what a knot declares and no knot says, in rows: its metadata. */
  const metadataOf = (owner: string, details: NonNullable<BlueprintKnot["details"]>): Said[] =>
    details.length
      ? [
          {
            section: "metadata",
            id: `metadata:${owner}`,
            knot: {
              name: texts.blueprint.lists.metadata,
              type: texts.blueprint.lists.metadata,
              icon: icons.config!,
              detail: "",
              summary: "",
              children: [],
              details,
              passive: true,
              style: "metadata",
            },
          },
        ]
      : [];
  const asRef = ({ section, id }: Said) => ref(id, section);

  /** The direct callers, including the knot that opened this one. */
  const usedBy: Builder = (node) =>
    refs(
      "usedBy",
      usedByOf(node)
        .map(({ id }) => id)
        .filter((id) => id !== identify(node.id)),
    );
  /** What a node runs, told apart by the kind of each requirement: `as` says the section of each kind, and a kind that it does not say is not run. */
  const runs =
    (as: Partial<Record<string, Placed>>): Builder =>
    (node) =>
      entryIds(node, "requirements").flatMap((id) => {
        const section = as[definitions.get(id)!.kind];
        return section ? running(section, [id]) : [];
      });
  /** The errors that a return type declares, which is the outcome of an operation: what its run recovers from or maps is not. */
  const declared = (node: GraphNode) =>
    (node.raises ?? []).map((error) => {
      const known = error.id !== undefined && definitions.get(error.id);
      return known ? refOf(known) : { text: error.type, id: errorId(error) };
    });
  /** The errors of the outcome of a node that has no return type to say them: those that its run fails with, as an Outcome. */
  const outcome = (node: GraphNode) => [...declared(node), ...entryIds(node, "errors").map(refTo)];
  /** Group subscription requirements by layer. Implementing a port does not make the plug a subscriber. */
  const topicUsers =
    (publishing: boolean): Builder =>
    (node) =>
      refs(
        publishing ? "publishedInto" : "subscribedBy",
        (incoming.get(node.id) ?? []).flatMap(({ id, implementation }) => {
          const user = definitions.get(id);
          const category = user && categoryOfNode(user);
          return !implementation && category === (publishing ? "flow" : "infrastructure") ? [identify(id)] : [];
        }),
      );
  /** What an exposure runs, in the order that it runs it, from the knot to its guards, then its handler, then its view. */
  const exposure: Builder = (node) => {
    const sequence = hierarchy.after.get(node.id);
    const steps = [
      ...entered("guards")(node),
      ...entered("handler")(node),
      ...runs({ command: "handler", query: "handler" })(node),
      ...entered("view")(node),
    ];
    return steps.map((step) => {
      const previous = sequence?.[step.id];
      return previous === undefined ? step : { ...step, after: previous };
    });
  };
  const section = (node: GraphNode, name: string) => (node.sections ?? []).find((found) => found.name === name);
  const value = (name: string) => (node: GraphNode) => section(node, name)?.entries[0]?.value ?? "";
  const fields = (name: string) => (node: GraphNode) => section(node, name)?.entries[0]?.fields;
  const names = (name: string) => (node: GraphNode) =>
    entryIds(node, name)
      .map((id) => shownName(definitions.get(id)!))
      .join(", ");
  const { details: labels } = texts.blueprint;
  // A forwarding exposure or listener takes the handler's input, even when a view transforms the output.
  const inputOwner = (node: GraphNode) => {
    if (node.kind === "expose" || node.kind === "listener") {
      const [handler] = entryIds(node, "handler");
      if (handler !== undefined) {
        return definitions.get(handler)!;
      }
    }
    return node;
  };
  const input: Detail = [
    labels.input,
    (node) => value("input")(inputOwner(node)),
    (node) => fields("input")(inputOwner(node)),
  ];
  const output: Detail = [labels.output, value("output"), fields("output")];
  const handlerDetails: Detail[] = [input, output, [labels.unitOfWork, names("unitOfWork")]];
  const hookPhase: Detail = [
    labels.phase,
    (node) => {
      const uses = incoming.get(node.id) ?? [];
      return hookPhases
        .flatMap((phase) =>
          uses.flatMap(({ id, relation }) =>
            relation === "hooks." + phase ? [shownName(definitions.get(id)!) + " · " + labels.phases[phase]] : [],
          ),
        )
        .join("\n");
    },
  ];
  const message: Detail = [
    labels.messageType,
    (node) => {
      if (node.events?.length || node.listens?.length) {
        return "";
      }
      return value("message type")(node) || value("input")(inputOwner(node));
    },
  ];
  const subscriptions: Builder = (node) =>
    entryIds(node, "requirements").flatMap((id) => {
      const kind = definitions.get(id)!.kind;
      return kind === "topic" || kind === "broadcast"
        ? [ref(identify(id), kind === "topic" ? "topics" : "broadcasts")]
        : [];
    });

  /**
   * The mutations or the queries that a model declares, each a knot of its own, which says its model above it and the errors of its
   * outcome: the errors that its entry says, as the nodes of the definitions that its result can fail with.
   */
  const members =
    (key: "mutations" | "queries"): Builder =>
    (node) =>
      (section(node, key)?.entries ?? []).map(({ name, errors, usedBy }) => {
        const owner = memberId(node, key, name);
        return {
          ...ref(owner, key),
          children: [
            ref(identify(node.id), "model"),
            ...refs(
              "usedBy",
              (usedBy ?? [])
                .filter((use) => "source" in use || definitions.has(use.id))
                .map(callerId)
                .filter((id) => id !== owner),
            ),
            ...memberExtras(
              owner,
              (errors ?? []).filter((id) => definitions.has(id)),
            ).map(asRef),
          ],
        };
      });
  /** The knots that a mutation or a query says as one: its errors. */
  const memberExtras = (owner: string, errors: number[]): Said[] => errorsOf(owner, errors.map(refTo));

  /** The kinds that say anything, each with the knots that it says and the rows that it has. */
  const byKind: Record<string, Row> = {
    operation: {
      around: [usedBy, (node) => refs("models", (node.models ?? []).map(modelId))],
      events: { section: "publishes", of: (node) => node.events },
      errors: declared,
      details: [input, output],
    },
    model: {
      around: [members("mutations"), members("queries")],
      details: [[labels.invariants, (node) => section(node, "invariants")?.entries[0]?.name ?? ""]],
    },
    "unit-of-work": {
      around: [
        (node) =>
          running(
            "hooks",
            hookPhases.flatMap((phase) => entryIds(node, "hooks." + phase)),
          ),
        // In the order of the columns of the overview.
        (node) =>
          [...inputKinds]
            .flatMap((kind) => graph.definitions.filter((input) => input.kind === kind))
            .filter((input) => hierarchy.uowOf.get(input.id)?.includes(node.id))
            .map((input) => ({
              id: identify(input.id),
              children: carried(input.id),
              relation: "usedBy",
            })),
      ],
    },
    error: { around: [] },
    reader: {
      around: [usedBy],
      details: [input, output],
    },
    writer: {
      around: [usedBy],
      details: [input, output],
    },
    publisher: { around: [usedBy], details: [message], events: { section: "publishes", of: (node) => node.events } },
    command: {
      around: [usedBy, runs({ operation: "operations", writer: "writers", publisher: "publishers" })],
      errors: outcome,
      details: handlerDetails,
    },
    query: { around: [usedBy, runs({ operation: "operations" })], errors: outcome, details: handlerDetails },
    guard: { around: [usedBy], errors: outcome, details: [input] },
    "flow-hook": { around: [usedBy], errors: outcome, details: [hookPhase, input] },
    hook: { around: [], errors: outcome },
    // A listener says its handler as a `handler`, or as the commands and queries that it requires.
    listener: {
      around: [usedBy, entered("handler"), runs({ command: "handler", query: "handler", publisher: "publishers" })],
      events: { section: "consumes", of: (node) => node.listens },
      details: [message],
      errors: outcome,
    },
    scheduler: {
      around: [usedBy, entered("handler"), runs({ command: "handler", query: "handler", publisher: "publishers" })],
      errors: outcome,
      details: [[labels.schedule, value("schedule")]],
    },
    topic: {
      around: [entered("topicGuards", "guards"), topicUsers(true), topicUsers(false)],
      details: [
        [labels.keyType, value("key type")],
        [labels.messageType, value("message type")],
      ],
    },
    broadcast: {
      around: [entered("topicGuards", "guards"), topicUsers(true), topicUsers(false)],
      details: [[labels.messageType, value("message type")]],
    },
    expose: { around: [usedBy, exposure], errors: outcome, details: [input, output] },
    // A decoration is its own knot in the layer of its kind, which says what it decorates.
    decoration: { layer: true, around: [entered("decorates", "target")] },
  };
  /** Whether the layer of a kind shows its knots with the knots around each, as its row says, and not as the tree of what they use. */
  const aroundLayer = (kind: string) => !!byKind[kind]?.layer;

  /** What a knot declares, as rows: those of its kind that its declaration says, and no knot is. */
  const detailsOf = (node: GraphNode) =>
    (byKind[node.kind]?.details ?? []).flatMap(([label, read, fieldsOf]) => {
      const text = read(node);
      const listed = fieldsOf?.(node);
      return text ? [{ label, value: text, ...(listed ? { fields: listed } : {}) }] : [];
    });
  /** Events are individual links. Only errors may share a disclosure. */
  const extrasOf = (node: GraphNode): Said[] => {
    const row = byKind[node.kind];
    const owner = identify(node.id);
    return row
      ? [
          ...(row.events
            ? [...new Set((row.events.of(node) ?? []).map(({ type }) => eventId(type)))].map((id) => ({
                section: row.events!.section,
                id,
              }))
            : []),
          ...(row.errors ? errorsOf(owner, row.errors(node)) : []),
          ...metadataOf(owner, detailsOf(node)),
        ]
      : [];
  };
  /** Keep all declared requirements available in the knot, including those shown as links. */
  const requirementsOf = (node: GraphNode) => entryIds(node, "requirements").map(refTo);
  /** Show a related knot once, in its first section. */
  const aroundOf = (node: GraphNode): LensRef[] => {
    const seen = new Set<string>();
    const builders = byKind[node.kind]?.around ?? [];
    const ports = categoryOfNode(node) === "flow" ? subscriptions(node) : [];
    return [...builders.flatMap((build) => build(node)), ...ports, ...extrasOf(node).map(asRef)].filter(
      ({ id }) => !seen.has(id) && !!seen.add(id),
    );
  };

  // What raises each error as the outcome of its run, by the knot of the error: what a kind says of its errors, which an operation
  // says by its return type, and the mutations and the queries of a model, which say theirs each.
  const outcomes = new Map<string, Set<string>>();
  const note = (error: string, by: string) => outcomes.set(error, (outcomes.get(error) ?? new Set()).add(by));
  for (const node of graph.definitions) {
    for (const { id } of byKind[node.kind]?.errors?.(node) ?? []) {
      note(id, identify(node.id));
    }
    for (const key of ["mutations", "queries"] as const) {
      for (const { name, errors } of section(node, key)?.entries ?? []) {
        (errors ?? [])
          .filter((id) => definitions.has(id))
          .forEach((id) => note(identify(id), memberId(node, key, name)));
      }
    }
  }
  /** The knots of an error: where it is the outcome of. */
  const errorAround = (knot: string): LensRef[] => refs("outcomeOf", [...(outcomes.get(knot) ?? [])]);
  /** The knots of an event: the publishers that publish it, and the listeners that listen to it; never an operation. */
  const eventAround = (knot: string): LensRef[] => [
    ...refs(
      "publishedBy",
      (publishersOf.get(knot) ?? []).map(({ id }) => identify(id)),
    ),
    ...refs(
      "listenedBy",
      (listenersOf.get(knot) ?? []).map(({ id }) => identify(id)),
    ),
  ];

  return { aroundOf, aroundLayer, errorAround, eventAround, extrasOf, memberExtras, requirementsOf };
}

export type Relations = ReturnType<typeof relationsOf>;
