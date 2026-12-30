import type { Graph } from "../graph.ts";
import { shortPath } from "../short-path.ts";
import { texts } from "../texts/index.ts";
import { behaviorOf } from "./blueprint-data/behavior.ts";
import { compositionsOf } from "./blueprint-data/compositions.ts";
import { hierarchyOf } from "./blueprint-data/hierarchy.ts";
import { infrastructureOf, publicationsOf } from "./blueprint-data/infrastructure.ts";
import { knotsOf } from "./blueprint-data/knots.ts";
import { layersOf } from "./blueprint-data/layers.ts";
import { overviewOf } from "./blueprint-data/overview.ts";
import { placesOf } from "./blueprint-data/places.ts";
import { markRemoved } from "./blueprint-data/proposed.ts";
import type { RemovedRelation } from "./blueprint-data/proposed.ts";
import { relationsOf } from "./blueprint-data/relations.ts";
import { identify } from "./blueprint-data/shared.ts";
import type { BlueprintData } from "./blueprint-data/types.ts";
import { thrownOf, unhandledOf } from "./blueprint-data/violations.ts";

export { planIdentity, proposedGraph, settled } from "./blueprint-data/proposed.ts";
export type { RemovedRelation };
export type { BlueprintData } from "./blueprint-data/types.ts";

/** The data that the Blueprint draws of a graph, with the target that it titles it with. */
export function blueprintData(
  graph: Graph,
  target: { kind: string; name: string; file: string; line: number },
  descriptions?: Map<number, string>,
  removed?: RemovedRelation[],
): BlueprintData {
  const place = `${target.file}:${target.line}`;
  return {
    target: {
      kind: texts.studio.targetKind[target.kind as keyof typeof texts.studio.targetKind],
      name: target.name,
      summary: shortPath(place),
      title: place,
    },
    ...drawnOf(graph, descriptions, removed),
  };
}

/** What the Blueprint draws of a graph: its knots, their layout, and the layers of the categories. It says nothing of a target. */
export function drawnOf(
  graph: Graph,
  /** What a knot proposes, by node, which the knots that it is of tell. */
  descriptions = new Map<number, string>(),
  /** The relations that the plan takes away, which the knots that had them say. */
  removed: RemovedRelation[] = [],
): Omit<BlueprintData, "target"> {
  const places = placesOf(graph);
  const { definitions } = places;
  const unused: ReadonlySet<number> = new Set(graph.unused);
  const behavior = behaviorOf(graph, definitions, places.placeOf, unused);
  const hierarchy = hierarchyOf(graph, definitions, unused);
  const relations = relationsOf(graph, definitions, behavior, hierarchy);
  const N = knotsOf(graph, descriptions, places, behavior, relations, hierarchy);
  markRemoved(N, removed, behavior);
  const { infrastructure, plugByPort, bindingByUnit } = infrastructureOf(N, definitions, places, hierarchy);
  const publications = publicationsOf(graph, definitions, hierarchy);
  const compositions = compositionsOf(graph, definitions, unused);
  const rootLayout = overviewOf(infrastructure, hierarchy, compositions);
  const { pickers, graphLayouts } = layersOf(graph, definitions, behavior, relations, compositions, unused);

  return {
    N,
    infrastructure,
    plugByPort,
    bindingByUnit,
    publications,
    rootLayout,
    graphLayouts,
    pickers,
    uowByPath: Object.fromEntries([...hierarchy.uowOf].map(([id, uow]) => [identify(id), uow.map(identify)])),
    violations: [...unhandledOf(graph, definitions, behavior), ...thrownOf(graph, definitions, behavior)],
  };
}
