import { graphNodes, shownName } from "../../graph.ts";
import type { Graph, Source } from "../../graph.ts";
import { sharedIdentity } from "../../identity.ts";
import { shortPath } from "../../short-path.ts";
import { texts } from "../../texts/index.ts";
import type { Behavior } from "./behavior.ts";
import type { Hierarchy } from "./hierarchy.ts";
import { memberIdentity } from "./identity.ts";
import type { Places } from "./places.ts";
import type { Relations } from "./relations.ts";
import { icons, identify, kindName, noModelId, noOperationId } from "./shared.ts";
import type { BlueprintKnot, KnotSection } from "./types.ts";

/** The knot of each node of a graph, and the knots that the operations share: of an event, an error and a model. */
export function knotsOf(
  graph: Graph,
  descriptions: Map<number, string>,
  { definitions, where, identityOf, ambiguous, sourceOf, entrySourceOf, placeOf }: Places,
  behavior: Behavior,
  { extrasOf, memberExtras, requirementsOf }: Pick<Relations, "extrasOf" | "memberExtras" | "requirementsOf">,
  { order, children, after }: Pick<Hierarchy, "order" | "children" | "after">,
) {
  const {
    operationsOf,
    extraEvents,
    eventsOf,
    extraErrors,
    extraModels,
    eventId,
    errorId,
    modelId,
    memberId,
    callerId,
    modelsOf,
    sectionsOf,
    eventSectionsOf,
    unraisedErrors,
  } = behavior;
  const N: Record<string, BlueprintKnot> = {};
  for (const node of graphNodes(graph)) {
    const type = kindName(node.kind);
    const { kind, composition } = node;
    const icon = icons[node.kind] ?? "cube";
    const place = where(node);
    const sections = sectionsOf(node);
    const decorations = node.decorations.map(identify);
    // A guard that the analysis cannot resolve guards the knot too: it is told by the name that the knot gives it.
    const guards = (node.sections?.find(({ name }) => name === "guards")?.entries ?? []).map(({ id, name }) => {
      const guard = id === undefined ? undefined : definitions.get(id);
      return guard ? { name: shownName(guard), id: identify(guard.id) } : { name };
    });
    const requirements = requirementsOf(node);
    const description = descriptions.get(node.id);
    const sequence = after.get(node.id);
    const output = node.kind === "expose" && node.sections?.find(({ name }) => name === "output")?.entries[0]?.value;
    N[identify(node.id)] = {
      name: shownName(node),
      ...(output ? { output } : {}),
      ...(sequence ? { after: sequence } : {}),
      kind,
      ...(composition === undefined ? {} : { composition }),
      type,
      icon,
      detail: place ? shortPath(place) : "",
      ...(place ? { title: place } : {}),
      summary: [type, ...(node.binding === "unknown" ? [] : [node.binding]), place, descriptions.get(node.id)]
        .filter(Boolean)
        .join(" · "),
      children: (node.kind === "app"
        ? order(node).map(({ id }) => id)
        : node.kind === "composition"
          ? [...new Set(node.members ?? [])]
          : (children.get(node.id) ?? [])
      ).map(identify),
      ...(description ? { description } : {}),
      ...(sections.length ? { sections } : {}),
      ...(decorations.length ? { decorations } : {}),
      ...(guards.length ? { guards } : {}),
      // What the node requires is listed in its knot, and is no knot around it.
      ...(requirements.length ? { expandable: requirements } : {}),
      ...sourceOf(node),
      identity: identityOf(node)!,
      ...(ambiguous(node) ? { ambiguous: true as const } : {}),
    };
    // Grouped errors and details are local to their owner.
    for (const { id, knot } of extrasOf(node)) {
      if (knot) {
        N[id] = { ...knot, identity: `${id}:${identityOf(node)}` };
      }
    }
  }
  // The knot of each mutation and each query that a model declares, which says the code of it, from where it is.
  for (const node of graph.definitions.filter(({ kind }) => kind === "model")) {
    for (const { name: section, entries } of node.sections ?? []) {
      if (section !== "mutations" && section !== "queries") {
        continue;
      }
      for (const entry of entries) {
        const { name, source, errors } = entry;
        const place = placeOf(source);
        const owner = memberId(node, section, name);
        for (const use of entry.usedBy ?? []) {
          if ("source" in use) {
            const id = callerId(use);
            const title = placeOf(use.source)!;
            N[id] = {
              name: use.name,
              type: texts.blueprint.function,
              icon: icons.model!,
              detail: shortPath(title),
              title,
              summary: title,
              children: [],
              ...entrySourceOf(use),
              identity: id,
            };
          }
        }
        for (const { id, knot } of memberExtras(
          owner,
          (errors ?? []).filter((error) => definitions.has(error)),
        )) {
          if (knot) {
            N[id] = { ...knot, identity: `${id}:${identityOf(node)}` };
          }
        }
        N[owner] = {
          name,
          type: texts.blueprint.memberTypes[section],
          icon: icons.model!,
          detail: place ? shortPath(place) : "",
          ...(place ? { title: place } : {}),
          summary: [texts.blueprint.memberTypes[section], place].filter(Boolean).join(" · "),
          children: [],
          ...entrySourceOf(entry),
          identity: memberIdentity(identityOf(node)!, section, name),
        };
      }
    }
  }
  // The knot of an event, of an error that no node declares, and of a model that no node declares: one for each.
  const first = <T extends { source?: Source }>(items: T[], pick: (item: T) => string, id: string) =>
    items.find((item) => pick(item) === id);
  const shared = (
    id: string,
    name: string,
    kind: string,
    source: Source | undefined,
    sections: KnotSection[] = [],
  ): void => {
    const place = placeOf(source);
    N[id] = {
      name,
      kind,
      type: kindName(kind),
      icon: icons[kind] ?? "cube",
      detail: place ? shortPath(place) : "",
      ...(place ? { title: place } : {}),
      summary: [kindName(kind), place].filter(Boolean).join(" · "),
      children: [],
      ...(sections.length ? { sections } : {}),
      // The operations that name it share it, once, by its name.
      identity: sharedIdentity(kind, name),
    };
  };
  for (const id of extraEvents) {
    const event = first(eventsOf, ({ type }) => eventId(type), id);
    shared(id, event!.type, "event", event!.source, eventSectionsOf(id));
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
    // A model is a knot of the operations that use it and of those that return it: one knot, whichever says it.
    const model = first(operationsOf.flatMap(modelsOf), modelId, id);
    shared(id, model!.name, "model", model!.source);
  }
  // The errors that no operation raises have the operations that raise them none to be under: they are under a group of their own.
  if (unraisedErrors.length) {
    N[noOperationId] = {
      name: texts.blueprint.noOperation,
      kind: "group",
      type: kindName("group"),
      icon: icons.group!,
      detail: texts.blueprint.noOperationDetail,
      summary: texts.blueprint.noOperationDetail,
      children: unraisedErrors,
      identity: noOperationId,
    };
  }
  // The operations that use or return no model are under a group of their own, as the models hold those that have one.
  if (operationsOf.some((operation) => !modelsOf(operation).length)) {
    N[noModelId] = {
      name: texts.blueprint.noModel,
      kind: "group",
      type: kindName("group"),
      icon: icons.group!,
      detail: texts.blueprint.noModelDetail,
      summary: texts.blueprint.noModelDetail,
      children: [],
      identity: noModelId,
    };
  }
  return N;
}
