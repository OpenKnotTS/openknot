import type { Binding, GraphNode } from "./graph.ts";

/**
 * What a node is wherever the workspace is shown, and the only place where that is written and read. A node has one of three
 * identities, each made here and read back here, so that no consumer decides by itself whether a text is one:
 *
 * - a declared node is its kind, its file in the workspace, what declares it (the segments of a declaration, or an unnamed call by
 *   its site) and the factory calls that made it: `nodeIdentity`. What a factory returns to a declaration is declared by that
 *   one (`declarationOf`), so it stays the same node when it gets another factory, other arguments, or none;
 * - a node that nothing declares is its kind, its names, its file, what it composes and the identities of its members, with the
 *   place of its source after it when another node is the same as it: `undeclaredIdentity` and `placedIdentity`;
 * - an event, an error or a model that no node declares is its kind and its name, once: `sharedIdentity`.
 *
 * `parseIdentity` is the inverse of all of them: a text that none of them can make is not an identity, which is a name that a knot
 * has, or what the planner wrote.
 */

/** The path of a file from the workspace root; a file outside it, or in a graph without a root, keeps its own path. */
export function workspaceFile(root: string | undefined, file: string) {
  const prefix = root === undefined ? "" : `${root.replace(/\/$/, "")}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

/** What a declared identity is made of, in the order that `parseIdentity` reads it back. */
const declaredIdentity = (kind: string, file: string, declared: string, instance: string | null) =>
  JSON.stringify([kind, file, declared, instance]);

/** What declares a node: what the factory call that returns it is bound to, or else its own declaration. */
export function declarationOf({ bound, location, instance }: GraphNode): Binding | undefined {
  if (bound || location?.declaration === undefined) {
    return bound;
  }
  return { ...location, declaration: location.declaration, ...(instance === undefined ? {} : { instance }) };
}

/** The places in the source that are a node's: its own, and what the factory call that returns it is bound to. */
export const placesOf = ({ location, bound }: GraphNode) => [location, bound].filter((place) => place !== undefined);

/**
 * The identity of a node that has a declaration or a site: its kind, its file in the workspace, what declares it and the factory
 * calls that made it. Nothing else of a graph names it, since IDs only count the nodes in the order of a walk.
 */
export function nodeIdentity(node: GraphNode, root: string | undefined): string | undefined {
  const { location, instance } = node;
  const {
    file,
    declaration,
    instance: calls,
  } = declarationOf(node) ?? {
    file: location?.file,
    declaration: location?.site,
    instance,
  };
  return file !== undefined && declaration !== undefined
    ? declaredIdentity(node.kind, workspaceFile(root, file), declaration, calls ?? null)
    : undefined;
}

/** The identity of a workspace declaration that has no graph node. */
export const internalDeclarationIdentity = (file: string, segments: readonly string[]) =>
  declaredIdentity("declaration", file, JSON.stringify(segments), null);

/** What a node that nothing declares is made of, as its identity says it. */
export type Undeclared = {
  kind: string;
  names: readonly string[];
  /** Its file in the workspace, when it has a source. */
  file: string | null;
  composition: string | null;
  /** The identities of its members, sorted, or what stands for them. */
  members: readonly string[];
};
const undeclared = "undeclared";

/** The identity of a node that nothing declares, before it is told apart from another that is the same. */
export const undeclaredIdentity = ({ kind, names, file, composition, members }: Undeclared) =>
  JSON.stringify([undeclared, kind, names, file, composition, members]);

/** The identity of a node that nothing declares and that is told apart from another that is the same by where its source is. */
export const placedIdentity = (base: string, line: number, column: number) => `${base}@${line}:${column}`;

/** The kinds of the nodes that no node declares, and that the operations naming them share. */
export const sharedKinds = ["event", "error", "model"] as const;

/** The identity of the event, the error or the model that no node declares: once, by its name. */
export const sharedIdentity = (kind: string, name: string) => `${kind}:${name}`;

/**
 * What an identity says of its node: how it was made, its kind, and its name, which for a declared node is the one that the code
 * declares it by. A node that is declared by a call has no name in its identity, and is told apart from another by its site alone.
 */
export type ParsedIdentity = {
  form: "declared" | "undeclared" | "shared";
  kind: string;
  name: string | undefined;
  /** Its file in the workspace, when it has one. */
  file?: string;
};

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const placed = /^(.*\])@\d+:\d+$/s;

/** The identity as it was before it was told apart by its place, when it has been. */
const unplaced = (text: string) => placed.exec(text)?.[1] ?? text;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What an identity is, or nothing when no producer here makes the text: it is a name, or what the planner wrote. */
export function parseIdentity(text: string): ParsedIdentity | undefined {
  const shared = sharedKinds.find((kind) => text.startsWith(`${kind}:`));
  if (shared !== undefined) {
    return { form: "shared", kind: shared, name: text.slice(shared.length + 1) };
  }
  const parsed = parseJson(unplaced(text));
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  if (parsed.length === 6 && parsed[0] === undeclared) {
    const [, kind, names, file, composition, members] = parsed as unknown[];
    return typeof kind === "string" &&
      isStrings(names) &&
      (file === null || typeof file === "string") &&
      (composition === null || typeof composition === "string") &&
      isStrings(members)
      ? { form: "undeclared", kind, name: names.join(", "), ...(file === null ? {} : { file }) }
      : undefined;
  }
  // A declared node has no place after its identity: what tells it apart is its declaration.
  if (parsed.length === 4 && text === unplaced(text)) {
    const [kind, file, declared, instance] = parsed as unknown[];
    if (typeof kind !== "string" || typeof file !== "string" || typeof declared !== "string") {
      return undefined;
    }
    if (instance !== null && typeof instance !== "string") {
      return undefined;
    }
    // A declaration is the segments that its name is made of, which end with the name that it declares; a site is a digest.
    const segments = parseJson(declared);
    return isStrings(segments) && segments.length > 1
      ? { form: "declared", kind, name: segments.at(-1)!, file }
      : { form: "declared", kind, name: undefined, file };
  }
  return undefined;
}

/**
 * The names that a node is known by: what the graph calls it (`nodeName`), and what the code declares it by, which are two where a
 * factory gives the node a tag. A plan that names a node in the code, a new one or one that it renames, means the second.
 */
export const knownAs = (name: string, identity: string | undefined): string[] => {
  const declared = identity === undefined ? undefined : parseIdentity(identity)?.name;
  return declared === undefined || declared === name ? [name] : [name, declared];
};
