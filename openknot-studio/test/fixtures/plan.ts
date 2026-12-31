import { resolveKnots } from "../../src/architecture.ts";
import type { KnotInput } from "../../src/architecture.ts";
import { indexReferences } from "../../src/code-coverage.ts";
import type { Contract } from "../../src/contracts.ts";
import { graphNodes, nodeName } from "../../src/graph.ts";
import type { Graph, GraphNode } from "../../src/graph.ts";
import { nodeIdentity, parseIdentity } from "../../src/identity.ts";
import type { Decision, PlanContext } from "../../src/plan.ts";

/** A node of the graph, as a test names it: by its kind and its name, or by its identity. */
type Meant = { kind: string; name: string } | { identity: string };

/**
 * A knot that a test plans: the `links` of a knot that is modified are those that it has after the change, which it keeps when none
 * are given.
 */
export type PlannedKnot = {
  action: string;
  kind: string;
  name: string;
  description: string;
  target?: Meant;
  /** What a link ends at is a node of the graph, or a knot of the plan by the name that it adds. */
  links?: readonly { relation: string; to: string | Meant }[];
  /** The name that a knot that exists gets: it is renamed, and nothing else is said of it. */
  renamed?: string;
  contract?: Contract;
};

/** The knot of the change that most patches here make: the guard `policy` is modified. */
export const policyKnot = {
  action: "modify",
  kind: "guard",
  name: "policy",
  description: "Changes the policy.",
  target: { kind: "guard", name: "policy" },
} as const;

/** A knot as the resolver is asked for it, but that it names what exists by its kind and name too. */
export type AskedKnot = Omit<KnotInput, "target" | "links"> & Pick<PlannedKnot, "target" | "links">;

/** The knots as they are resolved in a graph that no declaration of the code is read with. */
export function resolveIn(graph: Graph, knots: readonly AskedKnot[], references = indexReferences(noDeclarations)) {
  const identityOf = (node: GraphNode) => nodeIdentity(node, graph.root);
  const meant = (target: Meant) => {
    const node =
      "kind" in target && graphNodes(graph).find((node) => node.kind === target.kind && nodeName(node) === target.name);
    return { identity: "identity" in target ? target.identity : (node && identityOf(node)) || "missing" };
  };
  return resolveKnots(
    graph,
    knots.map(({ target, links = [], ...knot }) => ({
      ...knot,
      target: target && meant(target),
      links: links.map(({ relation, to }) => ({ relation, to: typeof to === "string" ? { knot: to } : meant(to) })),
    })),
    references,
    identityOf,
  );
}
const noDeclarations = { reserved: [], declarations: [] };

/** The reference of the node that has a kind and a name. */
export function referenceTo(context: PlanContext, kind: string, name: string): string {
  for (const [reference, identity] of context.references) {
    const node = context.byIdentity.get(identity)!;
    if (node.kind === kind && nodeName(node) === name) {
      return reference;
    }
  }
  return "missing";
}

/** The decisions that make a plan of the knots, as the chat gives them. */
export function decisionsOf(context: PlanContext, knots: readonly PlannedKnot[]): Decision[] {
  const reference = (target: Meant) => {
    const meant = "identity" in target ? parseIdentity(target.identity) : target;
    return referenceTo(context, meant?.kind ?? "", meant?.name ?? "");
  };
  return knots.map((knot): Decision => {
    const { kind, name, description: does, renamed, contract } = knot;
    const links = (knot.links ?? []).map(({ relation, to }) => ({
      rel: relation,
      to: [typeof to === "string" ? to : reference(to)],
    }));
    if (knot.action === "add") {
      return { status: "new", kind, names: [name], does, links, ...(contract ? { contract } : {}) };
    }
    const identity = reference(knot.target!);
    if (renamed !== undefined) {
      return { status: "rename", renames: [{ identity, name: renamed }], does };
    }
    if (knot.action === "remove") {
      return { status: "remove", identities: [identity], does };
    }
    const had = (context.codeLinks.get(context.references.get(identity) ?? "") ?? []).map(({ rel, to }) => ({
      rel,
      to: [context.referenceOf.get(to)!],
    }));
    const without = (some: typeof links, others: typeof links) =>
      some.filter(({ rel, to }) => !others.some((other) => other.rel === rel && other.to[0] === to[0]));
    return {
      status: "modify",
      identities: [identity],
      does,
      ...(knot.links ? { add: without(links, had), drop: without(had, links) } : {}),
      ...(contract ? { contract } : {}),
    };
  });
}
