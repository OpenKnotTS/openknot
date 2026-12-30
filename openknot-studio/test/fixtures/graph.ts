import { nodeRelations } from "../../src/graph.ts";
import type { Graph, GraphNode } from "../../src/graph.ts";
import assert from "node:assert/strict";

/** Whether a graph takes the node as an input or a provider, or has another node take part in a relation with it. */
export const connected = (graph: Graph, node: GraphNode) =>
  !!graph.inputs?.includes(node.id) ||
  !!graph.composition?.some(({ entries }) => entries.some(({ id }) => id === node.id)) ||
  [...graph.definitions, ...(graph.app ? [graph.app] : [])].some(
    (other) => other.id !== node.id && nodeRelations(other).some(({ id }) => id === node.id),
  );

/** The node that a graph has of a declaration, with whether anything reaches it. */
export const declared = (graph: Graph, name: string) => {
  const node = graph.definitions.find((item) => item.names.includes(name));
  return node && { node, connected: connected(graph, node) };
};

/** A declaration that nothing reaches is a node of the graph, which is no input, no provider and in no relation. */
export const assertUnconnected = (graph: Graph, name: string, message?: string) =>
  assert.deepEqual(declared(graph, name)?.connected, false, message ?? name);

/** The names of the nodes that nothing in the target wires, in the order of the graph. */
export const unusedNames = (graph: Graph) =>
  graph.definitions.filter(({ id }) => graph.unused?.includes(id)).flatMap((node) => node.names);
