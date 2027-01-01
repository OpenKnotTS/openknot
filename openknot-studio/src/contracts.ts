import { nodeName } from "./graph.ts";
import type { Graph, GraphNode } from "./graph.ts";
import { z } from "zod";

/** A type, as it is written in the code. */
const typeText = z.string().trim().min(1);

/**
 * What a knot takes and gives, in the types that its declaration says: what is agreed here is what lets each body be written on its
 * own. The page reads this too, so nothing of node is here.
 */
export const contractSchema = z.strictObject({
  input: typeText.optional(),
  output: typeText.optional(),
  /** The events that an operation may publish. */
  events: typeText.optional(),
  message: typeText.optional(),
  key: typeText.optional(),
});
export type Contract = z.infer<typeof contractSchema>;
export type ContractPart = keyof Contract;

/** The section of a node that says each part. */
const sectionOf: Record<ContractPart, string> = {
  input: "input",
  output: "output",
  events: "event type",
  message: "message type",
  key: "key type",
};

/** The parts that a declaration of each kind says. A kind that is not here says none. */
const partsOf: Record<string, readonly ContractPart[]> = {
  operation: ["input", "output", "events"],
  reader: ["input", "output"],
  writer: ["input", "output"],
  command: ["input", "output"],
  query: ["input", "output"],
  expose: ["input", "output"],
  guard: ["input"],
  "flow-hook": ["input"],
  publisher: ["message"],
  listener: ["message"],
  broadcast: ["message"],
  topic: ["key", "message"],
};
/** What Flow infers from the handler, or a guard takes from any exposure: it may be said, and is not asked for. */
const inferred = new Set(["expose", "guard", "flow-hook"]);

/** Whether only the body of what a node of a kind runs says a part, as the output of an exposure. */
export const partInBody = (kind: string, part: ContractPart): boolean => kind === "expose" && part === "output";

export const contractParts = (kind: string): readonly ContractPart[] => partsOf[kind] ?? [];

/** The parts that a new knot has to say before anything is written against it. A writer of a model takes what the model says. */
export const openParts = (
  { kind, links }: { kind: string; links: readonly { rel: string }[] },
  contract: Contract = {},
): ContractPart[] =>
  inferred.has(kind) || (kind === "writer" && links.some(({ rel }) => rel === "model"))
    ? []
    : contractParts(kind).filter(
        (part) => contract[part] === undefined && !(kind === "operation" && part === "events"),
      );

/** What the declaration of a node says. */
export function contractOf(node: GraphNode): Contract {
  const contract: Contract = {};
  for (const part of contractParts(node.kind)) {
    const value = node.sections?.find(({ name }) => name === sectionOf[part])?.entries[0]?.value;
    if (value !== undefined) {
      contract[part] = value;
    }
  }
  return contract;
}

/** The node with what a plan says that it takes and gives, where the analysis has it. */
export function withContract(node: GraphNode, contract: Contract = {}): GraphNode {
  const said = contractParts(node.kind).filter((part) => contract[part] !== undefined);
  const names = new Set(said.map((part) => sectionOf[part]));
  return said.length
    ? {
        ...node,
        sections: [
          ...said.map((part) => ({
            name: sectionOf[part],
            entries: [{ name: sectionOf[part], value: contract[part]! }],
          })),
          ...(node.sections ?? []).filter(({ name }) => !names.has(name)),
        ],
      }
    : node;
}

/** The relations of a node to events and errors, which are types and have no node of their own that a change could be compared by. */
export const signalRelations = ["publishes", "listens", "raises"] as const;
export type SignalRelation = (typeof signalRelations)[number];
/** The events and errors that a node leads to by each of those relations, by their names. */
export type Signals = Partial<Record<SignalRelation, string[]>>;

const signalFields = { publishes: "events", listens: "listens", raises: "raises" } as const;

export function signalsOf(node: GraphNode, nameOf: (id: number) => string | undefined): Signals {
  const signals: Signals = {};
  for (const relation of signalRelations) {
    const entries: readonly { type: string; id?: number }[] = node[signalFields[relation]] ?? [];
    if (entries.length) {
      signals[relation] = [
        ...new Set(entries.map(({ type, id }) => (id === undefined ? undefined : nameOf(id)) ?? type)),
      ];
    }
  }
  return signals;
}

/** What a node says of itself in its types: its contract, and its events and errors. */
export type Said = { contract: Contract; signals: Signals };

/** The part that a port takes from its handler when its own declaration does not say it. */
const forwarded: Record<string, ContractPart> = { listener: "message", expose: "input" };

export function saidIn(graph: Graph): (node: GraphNode) => Said {
  const nodes = new Map(graph.definitions.map((node) => [node.id, node]));
  return (node) => {
    const contract = contractOf(node);
    const part = forwarded[node.kind];
    if (part && contract[part] === undefined) {
      const id = node.sections?.find(({ name }) => name === "handler")?.entries[0]?.id;
      const handler = id === undefined ? undefined : nodes.get(id);
      const { input } = handler ? contractOf(handler) : {};
      if (input !== undefined) {
        contract[part] = input;
      }
    }
    const nameOf = (id: number) => {
      const found = nodes.get(id);
      return found && nodeName(found);
    };
    return { contract, signals: signalsOf(node, nameOf) };
  };
}

const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[\w$]+|=>|\.\.\.|\S/g;
const closers = new Set(["}", ")", "]", ">"]);

/**
 * A type with nothing in it of how it is laid out: its spaces, its comments, its quotes, what separates or ends its members, and the
 * bar that a union may begin with.
 */
export function sameType(text: string): string {
  const read = (text.match(tokens) ?? [])
    .filter((token) => !token.startsWith("/*") && !token.startsWith("//"))
    .map((token) => (token.startsWith("'") ? JSON.stringify(token.slice(1, -1).replaceAll("\\'", "'")) : token));
  const open: string[] = [];
  const kept: string[] = [];
  for (const [at, token] of read.entries()) {
    const next = read[at + 1];
    if (token === "{" || token === "(" || token === "[" || token === "<") {
      open.push(token);
    } else if (closers.has(token)) {
      open.pop();
    }
    const separates = token === ";" || token === ",";
    if (separates && (next === undefined || closers.has(next))) {
      continue;
    }
    const previous = kept.at(-1);
    if (token === "|" && (previous === undefined || /^(?:[{([<,;:=|&]|=>)$/.test(previous))) {
      continue;
    }
    kept.push(separates && open.at(-1) === "{" ? ";" : token);
  }
  return kept.join(" ");
}

/** What is said where nothing is: a function that takes nothing has no input, and one that gives nothing has no output. */
const nothing = new Set(["void", "undefined", "never", "()", "{}"].map(sameType));
const typeOf = (text: string | undefined) => {
  const type = text === undefined ? "void" : sameType(text);
  return nothing.has(type) ? "void" : type;
};

/** The parts of a contract that are not as they were agreed, with what the code says. */
export const contractDifferences = (kind: string, agreed: Contract, found: Contract) =>
  contractParts(kind).flatMap((part) =>
    agreed[part] === undefined || typeOf(agreed[part]) === typeOf(found[part])
      ? []
      : [{ part, agreed: agreed[part], found: found[part] }],
  );

/** The events and errors that are agreed and are not in the code, and those that the code has besides. */
export const signalDifferences = (agreed: Signals, found: Signals, relations: readonly SignalRelation[]) =>
  relations.flatMap((relation) => {
    const [expected, actual] = [agreed[relation] ?? [], found[relation] ?? []];
    return [
      ...expected.filter((name) => !actual.includes(name)).map((name) => ({ relation, name, missing: true })),
      ...actual.filter((name) => !expected.includes(name)).map((name) => ({ relation, name, missing: false })),
    ];
  });
