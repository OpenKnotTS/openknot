import type { Graph, GraphNode } from "../../graph.ts";
import { identify } from "./shared.ts";
import type { Definitions } from "./types.ts";

/**
 * The compositions of a graph, which stand in every view for the knots that they hold: a composition is one knot, and opening it
 * shows its members.
 */
export function compositionsOf(graph: Graph, definitions: Definitions, unused: ReadonlySet<number>) {
  const compositions = graph.definitions.filter(({ kind }) => kind === "composition");
  /** What a composition holds, once each: the members that are wired when it is, or those that are not when it is not. */
  const membersOf = (node: GraphNode): GraphNode[] =>
    [...new Set(node.members ?? [])].flatMap((id) => {
      const member = definitions.get(id);
      return member && unused.has(id) === unused.has(node.id) ? [member] : [];
    });
  /** The compositions of the APIs of these kinds that are in no other, among those that are wired or those that are not. */
  const outermostOf = (kinds: ReadonlySet<string>, wired: boolean): GraphNode[] => {
    const all = compositions.filter((node) => kinds.has(node.composition ?? "") && unused.has(node.id) !== wired);
    const nested = new Set(all.flatMap(({ members }) => members ?? []));
    return all.filter(({ id }) => !nested.has(id));
  };
  const heldBy = (node: GraphNode): GraphNode[] =>
    membersOf(node).flatMap((member) => (member.kind === "composition" ? heldBy(member) : [member]));
  /** The composition that stands for each knot that a wired composition of these kinds holds, to any depth, by the ID of the knot. */
  const standInsOf = (kinds: ReadonlySet<string>) =>
    new Map(outermostOf(kinds, true).flatMap((node) => heldBy(node).map(({ id }) => [identify(id), node] as const)));
  return { compositions, membersOf, outermostOf, standInsOf };
}

export type Compositions = ReturnType<typeof compositionsOf>;
