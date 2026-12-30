import type { Graph, GraphNode } from "../../graph.ts";
import { nodeIdentity, placedIdentity, undeclaredIdentity, workspaceFile } from "../../identity.ts";

/**
 * What a knot is, by what holds when the graph is read again, which the IDs of the knots do not: a comment on a knot, a draft of
 * it, and the knot that a request leads to are found by it. It is made here, for every knot, from what the knot is:
 *
 * - a node that has a declaration or a site is its `nodeIdentity`, which the server names it by (the identities of
 *   nodes are made and read in `identity.ts`);
 * - a node that has none is its kind, its names, its file, what it composes and the identities of its members, told apart from
 *   a node that is the same by all of it by where its source is, and by nothing else: not by the order of the graph;
 * - a binding knot is the plug and the port that it binds;
 * - the knot of an event, an error or a model that no node declares is its kind and its name, and a group knot its key.
 *
 * Knots that have no declaration and are still the same by all of it are in the same place, and have the same identity, which is
 * said to be ambiguous: nothing is asked of such a knot, as it cannot be told from the other. Knots that share a declaration are
 * not ambiguous: the graph has a node for each call and each Environment of a declaration, and they are one subject, which a
 * comment is on, and which marks all of them.
 */

/** The identity of the knot of a mutation or a query of a model, which is the model's and the name that it declares it by. */
export const memberIdentity = (model: string, section: string, name: string) => `member:${model}:${section}:${name}`;

/** The identity of a binding knot, which is of a plug and of the port that it binds, and is not the plug's. */
export const bindingIdentity = (plug: string, port: string) => `binding:${plug}->${port}`;

/** The identity of a group knot, by the key of what it groups. */
export const groupIdentity = (key: string) => (key.startsWith("group:") ? key : `group:${key}`);

/**
 * A short, fixed text that a text gives: what a member says of itself in the identity of the composition that has it, so that an
 * identity does not grow with the depth of the compositions that it is in. Two texts that give the same one are taken as the same.
 */
const digest = (text: string) => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
};

/** The identity that each node of a graph has, by its ID, and the identity of one of them. A file is named as `nodeIdentity` names it. */
export function nodeIdentities(graph: Graph) {
  const nodes = [...graph.definitions, ...(graph.app ? [graph.app] : [])];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const declarations = new Map(nodes.map((node) => [node.id, nodeIdentity(node, graph.root)]));
  /** What a node that has no declaration is, before it is told apart from another: memoized, and safe where members cycle. */
  const told = new Map<number, string>();
  const tell = (node: GraphNode, stack: ReadonlySet<number>): { text: string; complete: boolean } => {
    const declared = declarations.get(node.id);
    if (declared !== undefined) {
      return { text: declared, complete: true };
    }
    const known = told.get(node.id);
    if (known !== undefined) {
      return { text: known, complete: true };
    }
    let complete = true;
    let path: Set<number> | undefined;
    const members = [...new Set(node.members ?? [])].flatMap((id) => {
      const member = byId.get(id);
      if (!member) {
        return [];
      }
      // A member that is on the way already is a cycle: it says only what it is, which does not reach the node again.
      if (stack.has(member.id)) {
        complete = false;
        return [JSON.stringify([member.kind, member.names])];
      }
      path ??= new Set(stack).add(node.id);
      const inner = tell(member, path);
      complete &&= inner.complete;
      return [declarations.get(member.id) === undefined ? digest(inner.text) : inner.text];
    });
    const text = undeclaredIdentity({
      kind: node.kind,
      names: node.names,
      file: node.location ? workspaceFile(graph.root, node.location.file) : null,
      composition: node.composition ?? null,
      members: members.sort(),
    });
    if (complete) {
      told.set(node.id, text);
    }
    return { text, complete };
  };
  const root = new Set<number>();
  const bases = new Map(nodes.map((node) => [node.id, tell(node, root).text]));
  const sharing = new Map<string, number>();
  for (const [id, base] of bases) {
    if (declarations.get(id) === undefined) {
      sharing.set(base, (sharing.get(base) ?? 0) + 1);
    }
  }
  const identities = new Map<number, string>();
  for (const node of nodes) {
    const base = bases.get(node.id)!;
    const alike = declarations.get(node.id) === undefined && (sharing.get(base) ?? 0) > 1;
    const { location } = node;
    identities.set(node.id, alike && location ? placedIdentity(base, location.line, location.column ?? 0) : base);
  }
  // The nodes that have no declaration and are still the same by all of it, position too, are in the same place: that is what is
  // ambiguous. Nodes that share a declaration are not: they are one subject, which the graph has as a node for each call.
  const placed = new Map<string, number>();
  for (const node of nodes) {
    if (declarations.get(node.id) === undefined) {
      placed.set(identities.get(node.id)!, (placed.get(identities.get(node.id)!) ?? 0) + 1);
    }
  }
  return {
    identityOf: (node: GraphNode) => identities.get(node.id) ?? nodeIdentity(node, graph.root),
    /** Whether another node that has no declaration is the same as this one, in the same place. */
    ambiguous: (node: GraphNode) =>
      declarations.get(node.id) === undefined && (placed.get(identities.get(node.id) ?? "") ?? 0) > 1,
  };
}
