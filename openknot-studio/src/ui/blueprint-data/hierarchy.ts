import { inputKinds, inputPortKinds, nodeRelations, valueKinds } from "../../graph.ts";
import type { Graph, GraphNode, GraphRelation } from "../../graph.ts";
import { identify } from "./shared.ts";
import type { Definitions } from "./types.ts";

/**
 * The hierarchy of the knots: the plugs that bind ports, the order of what a knot declares, the roots that receive
 * input, what each knot has below it and the Unit of Work that it runs in.
 */
export function hierarchyOf(graph: Graph, definitions: Definitions, unused: ReadonlySet<number>) {
  // The overview is of what the target wires: a knot that nothing wires is a knot of its section, and neither binds a port nor
  // uses a knot, whatever it is declared to do.
  const wired = graph.definitions.filter(({ id }) => !unused.has(id));
  // A transport serves the ports that it implements, and the inputs that it requires, with a binding knot for each.
  // It sits in the bay of the side where it meets the flow: input transports take the inputs, plugs implement the rest.
  const bound = wired.flatMap((node) => {
    if (node.kind !== "plug" && node.kind !== "unit") {
      return [];
    }
    const ports = [
      ...new Set(
        nodeRelations(node)
          .filter(
            ({ id, implementation }) =>
              id !== node.id &&
              (implementation || inputPortKinds.has(definitions.get(id)?.kind ?? "")) &&
              definitions.has(id),
          )
          .map(({ id }) => id),
      ),
    ];
    return ports.length ? [{ plug: node, ports }] : [];
  });
  const bays = new Set(bound.map(({ plug }) => plug.id));
  const served = new Map(bound.map(({ plug, ports }) => [plug.id, new Set(ports)]));
  const relations = (node: GraphNode) =>
    nodeRelations(node).filter(
      (edge) =>
        !edge.implementation &&
        !edge.wraps &&
        edge.id !== node.id &&
        definitions.has(edge.id) &&
        !served.get(node.id)?.has(edge.id),
    );

  // The hierarchy of a knot is what it declares, guards first; cycles are cut where they close.
  const ordered = new Map<GraphNode, GraphRelation[]>();
  const after = new Map<number, Record<string, string>>();
  const order = (node: GraphNode): GraphRelation[] => {
    const known = ordered.get(node);
    if (known) {
      return known;
    }
    const seen = new Set<number>();
    const guards: GraphRelation[] = [],
      others: GraphRelation[] = [];
    for (const edge of relations(node)) {
      if (!seen.has(edge.id)) {
        seen.add(edge.id);
        (definitions.get(edge.id)?.kind === "guard" ? guards : others).push(edge);
      }
    }
    if (node.kind === "expose") {
      // The view takes the handler's output regardless of property order.
      others.sort((a, b) => Number(a.relation === "view") - Number(b.relation === "view"));
      const previous: Record<string, string> = {};
      const handler = others.find((edge) => edge.relation === "handler");
      guards.forEach(({ id }, index) => {
        if (index) {
          previous[identify(id)] = identify(guards[index - 1]!.id);
        }
      });
      for (const { id, relation } of others) {
        const predecessor = relation === "view" ? handler : guards.at(-1);
        if (predecessor) {
          previous[identify(id)] = identify(predecessor.id);
        }
      }
      if (Object.keys(previous).length) {
        after.set(node.id, previous);
      }
    }
    const result = guards.concat(others);
    ordered.set(node, result);
    return result;
  };
  const inputs = wired.filter(({ kind }) => inputKinds.has(kind));
  function inferredRoots() {
    const incoming = new Set(wired.flatMap((node) => order(node).map((edge) => edge.id)));
    return wired.filter(({ id, kind }) => inputKinds.has(kind) || (!incoming.has(id) && !valueKinds.has(kind)));
  }
  const starts = (graph.inputs?.map((id) => definitions.get(id)) ?? inferredRoots()).filter(
    (node): node is GraphNode =>
      !!node && node.kind !== "unit-of-work" && node.kind !== "composition" && !bays.has(node.id),
  );
  // A target starts at its inputs, and one without any at its unreferenced definitions: what no input reaches is no start of its
  // flow, and the view of its kind has it.
  const inputRoots = starts.filter(({ kind }) => inputKinds.has(kind));
  const rootNodes = inputRoots.length ? inputRoots : starts;

  const children = new Map<number, number[]>();
  // Direct scopes and forwarded handlers own their transaction. Inline inputs can run
  // several handlers. Propagate their scopes independently of the tree's cycle cuts.
  const scopes = new Map<number, Set<number>>();
  const parents = new Map<number, number[]>();
  for (const node of wired) {
    const edges = order(node);
    const direct = edges.filter(({ id }) => definitions.get(id)!.kind === "unit-of-work");
    if (direct.length) {
      scopes.set(node.id, new Set(direct.map(({ id }) => id)));
    } else {
      const handlers = edges.filter(({ relation }) => relation === "handler");
      const requirements = edges.filter(({ relation }) => relation === "requirements");
      const sources = handlers.length ? handlers : requirements.length ? requirements : edges;
      for (const { id } of sources) {
        const list = parents.get(id) ?? [];
        list.push(node.id);
        parents.set(id, list);
      }
    }
  }
  const queue = [...scopes].flatMap(([id, units]) => [...units].map((unit) => ({ id, unit })));
  for (const { id, unit } of queue) {
    for (const parent of parents.get(id) ?? []) {
      const units = scopes.get(parent) ?? new Set<number>();
      if (!units.has(unit)) {
        units.add(unit);
        scopes.set(parent, units);
        queue.push({ id: parent, unit });
      }
    }
  }
  const uowOf = new Map([...scopes].map(([id, units]) => [id, [...units]]));
  const expanded = new Set<number>();
  const path = new Set<number>();
  const visit = (node: GraphNode): void => {
    expanded.add(node.id);
    path.add(node.id);
    const kept: number[] = [];
    for (const { id } of order(node)) {
      const child = definitions.get(id)!;
      if (child.kind === "unit-of-work") {
        continue;
      }
      if (path.has(id)) {
        continue;
      }
      kept.push(id);
      if (!expanded.has(id)) {
        visit(child);
      }
    }
    path.delete(node.id);
    children.set(node.id, kept);
  };
  for (const node of [...rootNodes, ...inputs]) {
    if (!expanded.has(node.id)) {
      visit(node);
    }
  }
  // The plugs and the Units of Work (with their hooks) are not reached from an input, but they are drawn.
  for (const node of [...bound.map(({ plug }) => plug), ...wired.filter(({ kind }) => kind === "unit-of-work")]) {
    if (!expanded.has(node.id)) {
      visit(node);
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
  return { bound, order, rootNodes, children, uowOf, after };
}

export type Hierarchy = ReturnType<typeof hierarchyOf>;
