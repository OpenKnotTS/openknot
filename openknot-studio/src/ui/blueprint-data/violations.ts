import { inputPortKinds, nodeRelations, subscriptionKinds } from "../../graph.ts";
import type { Graph, GraphNode } from "../../graph.ts";
import type { Behavior } from "./behavior.ts";
import { identify } from "./shared.ts";
import type { Definitions, Violation } from "./types.ts";

/**
 * What a node throws, `throw X()`, where the application is to fail with it as the outcome of its run, and what a mutation or a
 * query of a model throws. Each is the knot that throws, which is the node, or the mutation or the query, and the error, as the
 * knots of both say it, in the order of the graph.
 */
export function thrownOf(
  graph: Graph,
  definitions: Definitions,
  { memberId }: Pick<Behavior, "memberId">,
): Violation[] {
  const known = (ids: (number | undefined)[]) =>
    ids.filter((id): id is number => id !== undefined && definitions.has(id));
  return graph.definitions.flatMap((node) =>
    (node.sections ?? []).flatMap(({ name: section, entries }) =>
      entries.flatMap(({ name, id, throws }) => {
        const by = section === "throws" ? identify(node.id) : memberId(node, section, name);
        return known(section === "throws" ? [id] : (throws ?? [])).map((error) => ({
          rule: "throws" as const,
          node: by,
          subject: identify(error),
        }));
      }),
    ),
  );
}

/** What runs an operation and is to handle what it returns. A query and a guard only read, so what they compute is not to be kept. */
const handlerKinds: ReadonlySet<string> = new Set(["command", "flow-hook", ...inputPortKinds]);

/**
 * What an operation returns and the node that runs it leaves unhandled: an event that no publisher of the node publishes, and a
 * change of state when the node has no writer. The outputs of a node are those that it requires and those of the commands that it
 * runs. A publisher whose message type says no event, and a topic or a broadcast, can take any event, so no event of a node that
 * has one is unpublished.
 */
export function unhandledOf(
  graph: Graph,
  definitions: Definitions,
  { eventId }: Pick<Behavior, "eventId">,
): Violation[] {
  const requiredBy = (node: GraphNode) => nodeRelations(node).flatMap(({ id }) => definitions.get(id) ?? []);
  const outputsOf = (handler: GraphNode) => {
    const handlers = new Set([handler]);
    const outputs: GraphNode[] = [];
    for (const node of handlers) {
      for (const required of requiredBy(node)) {
        if (required.kind === "command") {
          handlers.add(required);
        } else {
          outputs.push(required);
        }
      }
    }
    return outputs;
  };
  const publishes = (output: GraphNode, event: string) =>
    subscriptionKinds.has(output.kind) ||
    (output.kind === "publisher" && (!output.events?.length || output.events.some(({ type }) => type === event)));
  return graph.definitions
    .filter(({ kind }) => handlerKinds.has(kind))
    .flatMap((handler) => {
      const operations = requiredBy(handler).filter(({ kind }) => kind === "operation");
      if (!operations.length) {
        return [];
      }
      const outputs = outputsOf(handler);
      const node = identify(handler.id);
      const events = new Set(operations.flatMap(({ events }) => (events ?? []).map(({ type }) => type)));
      return [
        ...[...events]
          .filter((event) => !outputs.some((output) => publishes(output, event)))
          .map((event) => ({ rule: "unpublished" as const, node, subject: eventId(event) })),
        ...(outputs.some(({ kind }) => kind === "writer") ? [] : operations)
          .filter(({ changes }) => changes)
          .map(({ id }) => ({ rule: "unpersisted" as const, node, subject: identify(id) })),
      ];
    });
}
