import { inputKinds } from "../../graph.ts";
import type { GraphNode } from "../../graph.ts";
import { texts } from "../../texts/index.ts";
import type { Compositions } from "./compositions.ts";
import type { Hierarchy } from "./hierarchy.ts";
import { identify } from "./shared.ts";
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
  const counts = [primary.length, uows.length, ...starts.slice(1).map(({ length }) => length)];
  const names = [
    exposures.length ? texts.blueprint.plural.expose!.toUpperCase() : texts.blueprint.columns.units,
    texts.blueprint.plural["unit-of-work"]!.toUpperCase(),
    ...others.map((kind) => texts.blueprint.plural[kind]!.toUpperCase()),
  ];
  const labels = columns.flatMap((ids, column) =>
    ids.length ? [{ text: names[column]!, count: String(counts[column]!), column }] : [],
  );
  const bays = (["input", "output"] as const).flatMap((side) => {
    const plugs = Object.values(infrastructure).filter((plug) => plug.side === side);
    const text = side === "input" ? texts.blueprint.columns.inputPlugs : texts.blueprint.columns.outputPlugs;
    return plugs.length ? [{ text, count: String(plugs.length), side }] : [];
  });
  return {
    columns,
    // In the order of the columns, which is the order that an open Unit of Work has its inputs in.
    edges: [...scopes].flatMap(([root, units]) => [...units].map((unit): [string, string] => [root, unit])),
    members: Object.fromEntries(
      compositions.map((node) => [identify(node.id), membersOf(node).map(({ id }) => identify(id))]),
    ),
    labels: [...labels, ...bays],
  };
}
