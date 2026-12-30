import { inputKinds } from "../../graph.ts";
import type { GraphNode } from "../../graph.ts";
import { texts } from "../../texts/index.ts";
import { labelRise } from "../knot-size.ts";
import { defaultAspect, overviewLayout } from "../layout-grid.ts";
import type { Compositions } from "./compositions.ts";
import type { Hierarchy } from "./hierarchy.ts";
import { identify, vector } from "./shared.ts";
import type { BlueprintData } from "./types.ts";

/**
 * The overview: the Units of Work, what receives input below them, by kind, and the bays of the plugs beside them. A
 * composition stands for the roots that it holds, and is the end of their lines to the Units of Work.
 */
export function overviewOf(
  infrastructure: BlueprintData["infrastructure"],
  { rootNodes, uowOf }: Pick<Hierarchy, "rootNodes" | "uowOf">,
  { compositions, membersOf, standInsOf }: Compositions,
) {
  const uows = [...new Set(rootNodes.flatMap(({ id }) => uowOf.get(id) ?? []))];
  const exposures = rootNodes.filter(({ kind }) => kind === "expose");
  const primary = exposures.length ? exposures : rootNodes.filter(({ kind }) => !inputKinds.has(kind));
  const others = [...inputKinds].filter((kind) => kind !== "expose" && rootNodes.some((node) => node.kind === kind));
  const starts = [primary, ...others.map((kind) => rootNodes.filter((node) => node.kind === kind))];
  const standIns = standInsOf(new Set(rootNodes.map(({ kind }) => kind)));
  const shownAs = ({ id }: GraphNode) => identify(standIns.get(identify(id))?.id ?? id);
  const [first, ...rest] = starts.map((nodes) => [...new Set(nodes.map(shownAs))]);
  const scopes = new Map<string, Set<string>>();
  for (const node of starts.flat()) {
    const units = scopes.get(shownAs(node)) ?? new Set();
    uowOf.get(node.id)?.forEach((unit) => units.add(identify(unit)));
    scopes.set(shownAs(node), units);
  }
  const columns = [first!, uows.map(identify), ...rest];
  const layout = overviewLayout(columns, defaultAspect);
  const counts = [primary.length, uows.length, ...starts.slice(1).map(({ length }) => length)];
  const names = [
    exposures.length ? texts.blueprint.plural.expose!.toUpperCase() : texts.blueprint.columns.units,
    texts.blueprint.columns.unitOfWork,
    ...others.map((kind) => texts.blueprint.plural[kind]!.toUpperCase()),
  ];
  const labels = layout.columns.flatMap(({ middle, top, nodes }, column) =>
    nodes.length
      ? [
          {
            text: names[column]!,
            count: String(counts[column]!),
            p: vector(middle, top + labelRise, nodes[0]!.p.z),
            column,
          },
        ]
      : [],
  );
  // The plugs wait in bays beside the flow, in the plane of the view: input plugs on the left, output plugs on the right. That
  // they are behind it is the layer that the scene gives what the view does not face.
  const bayLayout = (["input", "output"] as const).map((side) => {
    const x = (side === "input" ? -1 : 1) * layout.sides;
    const ids = Object.keys(infrastructure).filter((id) => infrastructure[id]!.side === side);
    return {
      nodes: ids.map((id, i) => ({ id, p: vector(x, 2.65 - i * 2.65, 0) })),
      labels: ids.length
        ? [
            {
              text: side === "input" ? texts.blueprint.columns.inputPlugs : texts.blueprint.columns.outputPlugs,
              count: String(ids.length),
              p: vector(x, 4.45, 0),
            },
          ]
        : [],
    };
  });
  return {
    nodes: [...layout.columns.flatMap(({ nodes }) => nodes), ...bayLayout.flatMap(({ nodes }) => nodes)],
    columns,
    // In the order of the columns, which is the order that an open Unit of Work has its inputs in.
    edges: [...scopes].flatMap(([root, units]) => [...units].map((unit): [string, string] => [root, unit])),
    members: Object.fromEntries(
      compositions.map((node) => [identify(node.id), membersOf(node).map(({ id }) => identify(id))]),
    ),
    labels: [...labels, ...bayLayout.flatMap(({ labels: bay }) => bay)],
  };
}
