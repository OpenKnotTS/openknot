import { hasResultingNode, resolveKnots, resultingName } from "./architecture.ts";
import type { ArchitectureKnot, KnotInput } from "./architecture.ts";
import { indexReferences } from "./code-coverage.ts";
import type { ReferenceSnapshot } from "./code-coverage.ts";
import { contractParts, contractSchema, saidIn, signalRelations } from "./contracts.ts";
import type { Contract, Signals } from "./contracts.ts";
import { declaredRelations, graphNodes, nodeName, shownName, typedRelations } from "./graph.ts";
import type { Graph, GraphNode, GraphRelation, Source } from "./graph.ts";
import { knownAs, parseIdentity, sharedIdentity, workspaceFile } from "./identity.ts";
import type { Coded, PlanKnot } from "./plan-knot.ts";
import { relationRule } from "./relations.ts";
import { texts } from "./texts/index.ts";
import { nodeIdentities } from "./ui/blueprint-data/identity.ts";
import { unwiredSection } from "./ui/blueprint-data/shared.ts";
import { createHash } from "node:crypto";
import { z } from "zod";

/** What changes in the knot and exactly why: the description of a change knot, whatever its status. */
const does = z.string().trim();
const names = z.array(z.string().min(1)).min(1);
/** The links by one relation, which may go to several knots. */
const linksSchema = z.array(z.strictObject({ rel: z.string().min(1), to: names }));
/**
 * One decision, for all the knots that it is of: what is the same for many knots is said once. New knots are named and
 * have a kind. A knot that exists is told by the reference that the graph gives its node (see `planContext`), and one that the plan
 * adds by its name; of its links only those that come (`add`) and go (`drop`) are said, and of its contract only what changes. Which
 * layer a knot is of is the kind's, which Studio knows.
 */
export const decisionSchema = z.union([
  z.strictObject({
    status: z.literal("new"),
    kind: z.string().min(1),
    names,
    does,
    links: linksSchema.default([]),
    contract: contractSchema.optional(),
  }),
  z.strictObject({
    status: z.literal("modify"),
    identities: names,
    does,
    /** Whether `does` takes the place of what the plan says of the knots already, which it is added to otherwise. */
    restates: z.boolean().optional(),
    add: linksSchema.optional(),
    drop: linksSchema.optional(),
    contract: contractSchema.optional(),
  }),
  /** The code names that nodes of the graph get: one decision for all that are renamed for the same reason. */
  z.strictObject({
    status: z.literal("rename"),
    renames: z.array(z.strictObject({ identity: z.string().min(1), name: z.string().min(1) })).min(1),
    does,
  }),
  z.strictObject({ status: z.literal("remove"), identities: names, does }),
  /** The nodes that the plan does nothing to any more, whatever it did to them. */
  z.strictObject({ status: z.literal("keep"), identities: names }),
]);
export type Decision = z.infer<typeof decisionSchema>;

/** Present all graph relations as edges for the same resolver used by conformance. */
function planningGraph(graph: Graph) {
  let next = Math.max(0, ...graphNodes(graph).map(({ id }) => id)) + 1;
  const virtual = new Map<string, GraphNode>();
  /** What a virtual node is by its ID, as the page names the knot of an event or an error. */
  const identities = new Map<number, string>();
  const typeNode = (kind: string, name: string, source?: Source) => {
    const key = `${kind}:${name}`;
    const existing = virtual.get(key);
    if (existing) {
      return existing.id;
    }
    const node: GraphNode = {
      id: next++,
      kind,
      names: [name],
      binding: "type",
      lifetime: "unknown",
      dependencies: [],
      references: [],
      decorations: [],
      ...(source ? { location: { ...source, uri: "" } } : {}),
    };
    virtual.set(key, node);
    identities.set(node.id, sharedIdentity(kind, name));
    return node.id;
  };
  const withRelations = (node: GraphNode, sections: NonNullable<GraphNode["sections"]> = []): GraphNode => {
    const edges = declaredRelations(graph, node);
    const known = new Set(edges.map(({ relation, id }) => JSON.stringify([relation, id])));
    const additional: GraphRelation[] = [];
    const add = (relation: string, id: number) => {
      const key = JSON.stringify([relation, id]);
      if (!known.has(key)) {
        known.add(key);
        additional.push({ relation, id });
      }
    };
    for (const { id, name } of node.dependencies) {
      if (id !== undefined && !edges.some((edge) => edge.id === id)) {
        add(name, id);
      }
    }
    for (const { name, entries } of sections) {
      for (const { id } of entries) {
        if (id !== undefined) {
          add(name, id);
        }
      }
    }
    // What the sections, the dependencies, the references and the members say is there already; the decorations wrap the node, and are
    // no relation of it.
    for (const { field, relation, shared } of typedRelations) {
      const entries: readonly { id?: number; type?: string; source?: Source }[] = node[field] ?? [];
      for (const { type, source, id = shared && type ? typeNode(shared, type, source) : undefined } of entries) {
        if (id !== undefined) {
          add(relation, id);
        }
      }
    }
    return additional.length
      ? {
          ...node,
          decorations: [],
          references: [],
          sections: [...edges, ...additional].map(({ relation, id }) => ({
            name: relation,
            entries: [{ name: relation, id }],
          })),
        }
      : node;
  };
  const definitions = graph.definitions.map((node) => withRelations(node));
  const app = graph.app ? withRelations(graph.app, graph.composition) : undefined;
  return {
    graph: { ...graph, definitions: [...definitions, ...virtual.values()], ...(app ? { app } : {}) },
    identities,
  };
}

const graphLinks = (graph: Graph) => {
  const nodes = graphNodes(graph);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return nodes.flatMap((node) =>
    declaredRelations(graph, node).flatMap(({ relation, id }) => {
      const target = byId.get(id);
      return target ? [{ node, relation, target }] : [];
    }),
  );
};
type Link = PlanKnot["links"][number];
const linkKey = ({ rel, to }: Link) => JSON.stringify([rel, to]);

export type PlanContext = ReturnType<typeof planContext>;

/** The graph of a selection as a plan is made on it and checked against it: its nodes by reference and identity, and the links between them. */
export function planContext(raw: Graph, declarations: ReferenceSnapshot = { reserved: [], declarations: [] }) {
  const { graph, identities } = planningGraph(raw);
  const nodes = graphNodes(graph);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const named = nodeIdentities(raw);
  // Every node of the graph has an identity: a node that nothing declares has the one that its kind, names and place make.
  const identityOf = (node: GraphNode): string => identities.get(node.id) ?? named.identityOf(node)!;
  const byIdentity = new Map<string, GraphNode>();
  /**
   * What a decision names a node by: its reference (`#1`, `#2`…), which this snapshot gives to each identity once, since an
   * identity holds the path of a file and is long. `references` has the identity that each reference stands for, and `referenceOf`
   * the reference of each identity: nothing else of a decision is read as a node.
   */
  const references = new Map<string, string>();
  const referenceOf = new Map<string, string>();
  // Nodes of one identity are one subject (the uses of one declaration, or the twins that a factory returns): the first in the order
  // of the graph stands for it, as it does where the knots are resolved. It has the name of each, by which the page shows them.
  const names = new Map<string, Set<string>>();
  for (const node of nodes) {
    const identity = identityOf(node);
    names.set(identity, (names.get(identity) ?? new Set()).add(shownName(node)));
    if (!referenceOf.has(identity)) {
      byIdentity.set(identity, node);
      const reference = `#${referenceOf.size + 1}`;
      referenceOf.set(identity, reference);
      references.set(reference, identity);
    }
  }
  /**
   * The identities that conformance finds in the patch: those of the nodes of the graph that are in a source, declared or not (the
   * comparison of the sources names each by the same identity), and not a type that is no node, or a node that no source holds.
   */
  const observable = new Set(
    graphNodes(raw)
      .filter(({ location }) => location !== undefined)
      .map(identityOf),
  );
  const linkIndex = graphLinks(graph);
  const said = saidIn(raw);
  const indexed = indexReferences(declarations);
  const declared = new Map(graphNodes(raw).map((node) => [node.id, node]));
  /** The links that the code has, by the identity of the knot that they are of. */
  const codeLinks = new Map<string, Link[]>();
  for (const { node, relation, target } of linkIndex) {
    const from = identityOf(node);
    codeLinks.set(from, [...(codeLinks.get(from) ?? []), { rel: relation, to: identityOf(target) }]);
  }
  return {
    graph,
    raw,
    /** What tells this list of references from that of another state of the code, which numbers the nodes otherwise. */
    digest: createHash("sha256")
      .update(JSON.stringify([...references]))
      .digest("hex")
      .slice(0, 12),
    declarations: indexed,
    /** The nodes that read an internal declaration, none when the code no longer has it. */
    readersOf: (identity: string) =>
      (indexed.byIdentity.get(identity)?.readers ?? []).flatMap((id) => byId.get(id) ?? []),
    /** What a node says of itself in its types, which the graph of the links does not hold. */
    said: (node: GraphNode) => said(declared.get(node.id) ?? node),
    /** What nothing in the target wires is told as the page says it, so that a node that exists is wired and gets no twin. */
    unwired: new Set(raw.unused),
    identityOf,
    byIdentity,
    /** What a node that the graph has is called: a declaration that a factory makes several nodes of has a name for each. */
    namesOf: (identity: string) => [...names.get(identity)!],
    references,
    referenceOf,
    observable,
    linkIndex,
    codeLinks,
  };
}

/**
 * The knots that a stored plan holds, read in the graph as it is now: the one place where what was stored meets what the graph has. A
 * knot of a node that the graph still has by its identity is as it was. A knot whose identity is gone, and whose kind and name are
 * those of one node, is of that node (it moved), and a link follows the node in the same way. A knot of a node that is gone has no
 * identity: it is stale, which is told by its having no node and a status other than "new", and it is named by its name, as a link to
 * its node is. A link to a node that is gone, of which no knot says the name, ends at `texts.plan.unknownNode`. A knot that removes a
 * node that is gone has nothing left to do. A link that the code got since the plan was decided (`coded`) is one of the knot, and one
 * that it lost is none: neither is a decision. Internal declarations keep their exact identity, including when they become stale.
 */
export function resolveStored(context: PlanContext, knots: readonly PlanKnot[], coded: Coded = {}): PlanKnot[] {
  const { byIdentity, codeLinks } = context;
  const byName = new Map<string, Set<string>>();
  for (const [identity, node] of byIdentity) {
    for (const name of knownAs(nodeName(node), identity)) {
      const key = JSON.stringify([node.kind, name]);
      byName.set(key, (byName.get(key) ?? new Set()).add(identity));
    }
  }
  const only = (kind: string, name: string) => {
    const found = byName.get(JSON.stringify([kind, name]));
    return found?.size === 1 ? [...found][0] : undefined;
  };
  const names = new Set(knots.map(({ name }) => name));
  const moved = new Map<string, string>();
  const gone = new Map<string, string>();
  for (const { identity, kind, name } of knots) {
    if (kind !== "declaration" && identity !== undefined && !byIdentity.has(identity)) {
      const current = only(kind, name);
      if (current === undefined) {
        gone.set(identity, name);
      } else {
        moved.set(identity, current);
      }
    }
  }
  const retarget = (to: string) => {
    // Only a stored identity that the graph no longer has is replaced: any other text is a name.
    const meant = parseIdentity(to);
    if (meant === undefined || byIdentity.has(to) || names.has(to)) {
      return to;
    }
    return (
      moved.get(to) ??
      (meant.name === undefined ? undefined : only(meant.kind, meant.name)) ??
      gone.get(to) ??
      texts.plan.unknownNode
    );
  };
  const retargeted = ({ rel, to }: Link): Link => ({ rel, to: retarget(to) });
  /** The links of a knot after the change: what the plan decides of them, and the others as the code has them now. */
  const linksOf = ({ identity = "", status, links }: PlanKnot): Link[] => {
    const had = coded[identity];
    const current = moved.get(identity) ?? identity;
    if (!had || status === "remove" || !byIdentity.has(current)) {
      return links.map(retargeted);
    }
    const has = codeLinks.get(current) ?? [];
    const before = new Set(had.map(linkKey));
    const known = new Set(had.map((link) => linkKey(retargeted(link))));
    const now = new Set(has.map(linkKey));
    const after = [
      ...links.filter((link) => !before.has(linkKey(link)) || now.has(linkKey(retargeted(link)))).map(retargeted),
      ...has.filter((link) => !known.has(linkKey(link))),
    ];
    return [...new Map(after.map((link) => [linkKey(link), link])).values()];
  };
  return knots.flatMap((knot) => {
    const links = linksOf(knot);
    const { identity, ...rest } = knot;
    if (knot.kind === "declaration" || identity === undefined || byIdentity.has(identity)) {
      return [{ ...knot, links }];
    }
    const current = moved.get(identity);
    if (current !== undefined) {
      return [{ ...knot, identity: current, links }];
    }
    return knot.status === "remove" ? [] : [{ ...rest, links }];
  });
}

/** A knot of the plan that is of a node that the graph no longer has: it is told by its name, and is to be removed or given again. */
const isStale = (context: PlanContext, { status, identity, kind }: PlanKnot) =>
  status !== "new" &&
  (identity === undefined || (kind === "declaration" && !context.declarations.byIdentity.has(identity)));

/** What a finding calls a node: the reference, for the identity of a node of the graph, and otherwise the text as it was written. */
const named = (context: PlanContext, text: string) => context.referenceOf.get(text) ?? text;

/** What a knot of each status asks of the graph: a node that is renamed is modified, whether more of it changes or not. */
const actions = { new: "add", modify: "modify", rename: "modify", remove: "remove" } as const;

/** A token of a line of the graph: a plain word as it is, and any other text as a JSON string, so that it is told from the tokens around it. */
const word = (text: string) => (/^[\w.$-]+$/.test(text) ? text : JSON.stringify(text));

/**
 * A node of the graph on one line, in the format that the skill says: its reference, its kind and name, where it is, what it takes and
 * gives, and each relation that it has with the references of what it leads to. A knot of the plan has its status, what changes in it
 * and why, and a sign on each link that comes or goes.
 */
function graphLine(context: PlanContext, identity: string | undefined, knot?: PlanKnot) {
  const { byIdentity, referenceOf, codeLinks, namesOf, unwired, said, raw } = context;
  const node = identity === undefined ? undefined : byIdentity.get(identity);
  const stale = knot && isStale(context, knot);
  const relations = new Map<string, string[]>();
  const add = ({ rel, to }: Link, sign = "") => {
    const label = sign + word(rel);
    relations.set(label, [...(relations.get(label) ?? []), referenceOf.get(to) ?? word(to)]);
  };
  const code = new Map(
    (identity === undefined ? [] : (codeLinks.get(identity) ?? [])).map((link) => [linkKey(link), link]),
  );
  const planned = new Map((knot?.links ?? []).map((link) => [linkKey(link), link]));
  const changes = knot && actions[knot.status] === "modify" && !stale;
  for (const [key, link] of knot ? planned : code) {
    add(link, changes && !code.has(key) ? "+" : "");
  }
  for (const [key, link] of changes ? code : []) {
    if (!planned.has(key)) {
      add(link, "-");
    }
  }
  const contract = { ...(node && knot?.status !== "remove" ? said(node).contract : {}), ...knot?.contract };
  return [
    ...(identity === undefined ? [] : [referenceOf.get(identity) ?? identity]),
    ...(knot ? [stale ? "stale" : knot.status] : []),
    word(knot?.kind ?? node!.kind),
    word(node ? namesOf(identity!).join(", ") : knot!.name),
    ...(knot?.renamed === undefined ? [] : [`=>${word(knot.renamed)}`]),
    ...(node?.location ? [`@${workspaceFile(raw.root, node.location.file)}:${node.location.line}`] : []),
    ...(node && unwired.has(node.id) ? [JSON.stringify(texts.blueprint.unwired[unwiredSection(node.kind)])] : []),
    ...(knot?.description ? [JSON.stringify(knot.description)] : []),
    ...contractParts(knot?.kind ?? node!.kind).flatMap((part) =>
      contract[part] === undefined ? [] : [`${part}=${JSON.stringify(contract[part].replace(/\s+/g, " "))}`],
    ),
    ...[...relations].map(([label, targets]) => `${label}:${targets.join(",")}`),
  ].join(" ");
}

/**
 * The graph with the plan in it, a line for each node, and for each knot that is of none. `around` keeps those that it names, by
 * reference or by name, and those that they are linked to, in the code or by the plan, and says which of the names is of nothing;
 * without it every line is told.
 */
export function graphLines(context: PlanContext, plan: readonly PlanKnot[], around: readonly string[] = []): string[] {
  const { byIdentity, references, codeLinks, namesOf } = context;
  const planned = new Map(
    plan.flatMap((knot) => (knot.identity === undefined ? [] : [[knot.identity, knot] as const])),
  );
  /** Each node and each knot that is of none, by what a link calls it: its identity, or its name when it has none. */
  const all = [
    ...[...byIdentity.keys()].map((id) => ({ id, identity: id, knot: planned.get(id) })),
    ...plan
      .filter(({ identity }) => identity === undefined || !byIdentity.has(identity))
      .map((knot) => ({ id: knot.identity ?? knot.name, identity: knot.identity, knot })),
  ];
  const linesOf = (some: typeof all) => some.map(({ identity, knot }) => graphLine(context, identity, knot));
  if (!around.length) {
    return linesOf(all);
  }
  const isCalled = ({ id, knot }: (typeof all)[number], text: string) =>
    id === (references.get(text) ?? text) || knot?.name === text || (byIdentity.has(id) && namesOf(id).includes(text));
  const centre = new Set(all.filter((one) => around.some((text) => isCalled(one, text))).map(({ id }) => id));
  const near = new Set<string>();
  for (const { id: from, knot } of all) {
    for (const { to } of [...(codeLinks.get(from) ?? []), ...(knot?.links ?? [])]) {
      if (centre.has(from)) {
        near.add(to);
      }
      if (centre.has(to)) {
        near.add(from);
      }
    }
  }
  return [
    ...around.filter((text) => !all.some((one) => isCalled(one, text))).map(texts.plan.unknownIdentity),
    ...linesOf(all.filter(({ id }) => centre.has(id))),
    ...linesOf(all.filter(({ id }) => near.has(id) && !centre.has(id))),
  ];
}

/** What a knot of the plan is told apart by: the node that it is of, or its name when it is of none. */
const subjectOf = ({ identity, name }: Pick<PlanKnot, "identity" | "name">) =>
  identity === undefined ? `new:${name}` : `node:${identity}`;

/** What is said of a knot when more is decided of it: each decision on a line, in the order that they were made. */
const andThen = (earlier: string, more: string) => [earlier, more].filter(Boolean).join("\n");

/**
 * Add a change to what was decided, which gives all that is decided then. A knot of the change takes the place of the knot of the
 * same node, or of the same name when the plan adds it, and a knot that removes a knot that the plan adds drops it: what linked to
 * that one loses the link (see `withoutLinksTo`), since nothing of it is left to take back.
 */
export function mergePlan(context: PlanContext, head: readonly PlanKnot[], change: readonly PlanKnot[]): PlanKnot[] {
  const merged = new Map(head.map((knot) => [subjectOf(knot), knot]));
  const dropped = new Map<string, PlanKnot>();
  for (const knot of change) {
    if (knot.status === "remove" && (knot.identity === undefined || knot.kind === "declaration")) {
      merged.delete(subjectOf(knot));
      dropped.set(knot.identity ?? knot.name, knot);
    } else {
      merged.set(subjectOf(knot), knot);
    }
  }
  return withoutLinksTo(context, [...merged.values()], dropped);
}

/**
 * A plan: its knots, with what follows from the nodes that it removes. Where more follows than was decided, `decided` has what was
 * decided alone, which the next decision is made on: a removal that is taken back takes with it what followed from it.
 */
export type Planned = { knots: PlanKnot[]; decided?: PlanKnot[] | undefined };

/** What was decided, as the plan that it comes to. */
export function plannedOf(context: PlanContext, decided: PlanKnot[]): Planned {
  const removed = decided.flatMap((knot) =>
    knot.status === "remove" && knot.identity ? [[knot.identity, knot] as const] : [],
  );
  const knots = withoutLinksTo(context, decided, new Map(removed));
  return knots === decided ? { knots } : { knots, decided };
}

/** The links that the code has now of the nodes that the knots of a plan are of, which are stored beside them. */
export const codedOf = ({ codeLinks }: PlanContext, knots: readonly PlanKnot[]): Coded =>
  Object.fromEntries(knots.flatMap(({ identity }) => (identity ? [[identity, codeLinks.get(identity) ?? []]] : [])));

/** A stored plan in the graph as it is now (see `resolveStored`). */
export const standingPlan = (
  context: PlanContext,
  { knots, decided = knots, coded }: Planned & { coded?: Coded | undefined },
): Planned => plannedOf(context, resolveStored(context, decided, coded));

/**
 * The knots of a plan without the links to those that go (`gone`, by what a link calls them), which are the same knots when nothing
 * has such a link. A knot that keeps another link by the same relation loses the link to the one that goes, and says why in the words
 * of the removal; a node of the code that the plan did not change becomes a change of it. The last link by a relation is not dropped,
 * since what the knot is without it (an exposure with no guard, or no handler) is to be decided: `validatePlan` finds it.
 */
function withoutLinksTo(context: PlanContext, knots: PlanKnot[], gone: ReadonlyMap<string, PlanKnot>): PlanKnot[] {
  const settled = new Map<string, PlanKnot>();
  const settle = (knot: PlanKnot) => {
    const kept = new Set(knot.links.filter(({ to }) => !gone.has(to)).map(({ rel }) => rel));
    const lost = knot.links.filter(({ rel, to }) => gone.has(to) && kept.has(rel));
    if (!lost.length) {
      return;
    }
    const why = lost.map(({ rel, to }) => {
      const { name, description } = gone.get(to)!;
      return texts.plan.lostLink(rel, name, description);
    });
    settled.set(subjectOf(knot), {
      ...knot,
      status: knot.status === "rename" ? "modify" : knot.status,
      links: knot.links.filter((link) => !lost.includes(link)),
      description: why.reduce(andThen, knot.description),
    });
  };
  knots.forEach(settle);
  const planned = new Set(knots.map(subjectOf));
  for (const [identity, links] of context.codeLinks) {
    if (!planned.has(subjectOf({ identity, name: "" })) && links.some(({ to }) => gone.has(to))) {
      settle(asInCode(context, identity));
    }
  }
  if (!settled.size) {
    return knots;
  }
  const kept = knots.map((knot) => settled.get(subjectOf(knot)) ?? knot);
  return [...kept, ...[...settled].filter(([subject]) => !planned.has(subject)).map(([, knot]) => knot)];
}

/** A node of the graph as a knot of which nothing is changed yet: the links are those that the code has. */
function asInCode({ byIdentity, codeLinks }: PlanContext, identity: string): PlanKnot {
  const node = byIdentity.get(identity)!;
  const links = new Map((codeLinks.get(identity) ?? []).map((link) => [linkKey(link), link]));
  return {
    status: "modify",
    kind: node.kind,
    name: nodeName(node),
    identity,
    description: "",
    links: [...links.values()],
  };
}

/**
 * What was decided, as the knots that it comes to: the one place where its references are the identities that they stand for.
 * The reference that it copied is a node's, and a name is a knot that the plan has by it, which it adds or which is stale. What is
 * neither is a finding. A decision is made on the knot as it stands: as the decisions before it left it, or else as it was decided (`head`, as `resolveStored` gives it), or else as it is in
 * the code, which is also what a knot that the plan removes comes back as. `kept` are the knots that are as in the code again: the plan
 * has no change of them.
 */
function interpret(
  context: PlanContext,
  head: readonly PlanKnot[],
  decisions: readonly Decision[],
): { knots: PlanKnot[]; kept: ReadonlySet<string> } | { findings: string[] } {
  const { references, declarations } = context;
  const planned = new Map(head.map((knot) => [subjectOf(knot), knot]));
  const decided = new Map<string, PlanKnot>();
  const kept = new Set<string>();
  const findings: string[] = [];
  const unknown = (text: string) =>
    findings.push(texts.plan.finding(named(context, text), texts.plan.unknownIdentity(named(context, text))));
  const linksOf = (links: z.infer<typeof linksSchema> | undefined): Link[] =>
    (links ?? []).flatMap(({ rel, to }) => to.map((target) => ({ rel, to: references.get(target) ?? target })));
  const standing = (subject: string) => {
    const knot = decided.get(subject) ?? (kept.has(subject) ? undefined : planned.get(subject));
    return knot?.status === "remove" ? undefined : knot;
  };
  /**
   * The knot that a text names, as it stands: that of a node by its reference, that of an internal declaration by its identity, which the
   * code has or only the plan has still, or a knot that the plan has by its name.
   */
  const found = (text: string): PlanKnot | undefined => {
    const identity = references.get(text);
    if (identity !== undefined) {
      return standing(subjectOf({ identity, name: text })) ?? asInCode(context, identity);
    }
    const planned = standing(subjectOf({ identity: text, name: text }));
    if (planned?.kind === "declaration") {
      return planned;
    }
    const declaration = declarations.byIdentity.get(text);
    return declaration
      ? { status: "modify", kind: "declaration", name: declaration.name, identity: text, description: "", links: [] }
      : standing(subjectOf({ name: text }));
  };
  const keep = (knot: PlanKnot) => {
    decided.delete(subjectOf(knot));
    kept.add(subjectOf(knot));
  };
  const decide = (knot: PlanKnot, does: string) => {
    if (!does) {
      findings.push(texts.plan.finding(knot.name, texts.plan.emptyDescription));
    }
    decided.set(subjectOf(knot), knot);
  };
  const checkParts = (name: string, kind: string, contract: Contract | undefined) => {
    for (const part of Object.keys(contract ?? {})) {
      if (!contractParts(kind).some((known) => known === part)) {
        findings.push(texts.plan.finding(name, texts.plan.unknownPart(kind, part, contractParts(kind))));
      }
    }
  };
  for (const decision of decisions) {
    if (decision.status === "keep") {
      for (const text of decision.identities) {
        const knot = found(text);
        if (!knot) {
          unknown(text);
        } else if (knot.identity === undefined) {
          findings.push(texts.plan.finding(knot.name, texts.plan.keepOfNode));
        } else {
          keep(knot);
        }
      }
      continue;
    }
    const { does } = decision;
    if (decision.status === "new") {
      const links = linksOf(decision.links);
      for (const name of new Set(decision.names)) {
        const { kind, contract } = decision;
        const subject = subjectOf({ name });
        const had = standing(subject);
        // Given again it is what it was, decided anew: another kind of the name, or a second one in one answer, is another knot.
        if (had?.status === "new" && (had.kind !== kind || decided.has(subject))) {
          findings.push(texts.plan.finding(name, texts.plan.nameTaken(had.kind)));
          continue;
        }
        decide({ status: "new", kind, name, description: does, links, ...(contract ? { contract } : {}) }, does);
        checkParts(name, kind, contract);
      }
      continue;
    }
    if (decision.status === "rename") {
      for (const { identity: text, name } of decision.renames) {
        const knot = found(text);
        if (!knot) {
          unknown(text);
        } else if (knot.identity === undefined || knot.kind === "declaration") {
          findings.push(texts.plan.finding(knot.name, texts.plan.renameOfNode));
        } else {
          const { renamed: _, ...rest } = knot;
          const status = standing(subjectOf(knot))?.status ?? "rename";
          if (name !== knot.name) {
            decide({ ...rest, status, renamed: name, description: andThen(knot.description, does) }, does);
          } else if (status === "rename") {
            // Its name was all that changed, so with its own name it is as in the code.
            keep(knot);
          } else {
            decide({ ...rest, description: andThen(knot.description, does) }, does);
          }
        }
      }
      continue;
    }
    const knots = [...new Set(decision.identities)].flatMap((text) => {
      const knot = found(text);
      if (!knot) {
        unknown(text);
      }
      return knot ? [knot] : [];
    });
    if (decision.status === "remove") {
      for (const { renamed: _, ...knot } of knots) {
        if (knot.kind === "declaration" && !isStale(context, knot)) {
          findings.push(texts.plan.finding(knot.name, texts.architecture.declarationKnot));
          continue;
        }
        decide({ ...knot, status: "remove", description: does, links: [] }, does);
      }
      continue;
    }
    const added = linksOf(decision.add);
    const dropped = linksOf(decision.drop);
    const had = new Set(knots.flatMap(({ links }) => links.map(linkKey)));
    for (const link of knots.length ? dropped : []) {
      if (!had.has(linkKey(link))) {
        const target = named(context, link.to);
        findings.push(texts.plan.finding(target, texts.plan.nothingToDrop(link.rel, target)));
      }
    }
    const going = new Set(dropped.map(linkKey));
    for (const knot of knots) {
      const links = new Map(
        knot.links.filter((link) => !going.has(linkKey(link))).map((link) => [linkKey(link), link]),
      );
      for (const link of added) {
        links.set(linkKey(link), link);
      }
      decide(
        {
          ...knot,
          // A knot that is of no node is one that the plan adds, a stale one that is given again among them.
          status: knot.identity === undefined ? "new" : "modify",
          description: decision.restates ? does : andThen(knot.description, does),
          links: [...links.values()],
          ...(knot.contract || decision.contract ? { contract: { ...knot.contract, ...decision.contract } } : {}),
        },
        does,
      );
      checkParts(knot.name, knot.kind, decision.contract);
    }
  }
  return findings.length ? { findings: [...new Set(findings)] } : { knots: [...decided.values()], kept };
}

/**
 * Check the final graph that the knots make against the graph of the application: each knot names a node or a knot that is there,
 * each link is one that OpenKnot has between its kinds, a knot that removes a node leaves no knot that uses it, and an event is
 * published or listened to. What is wrong is told by the knot, with its reason, and nothing is left out or cut off: a knot is
 * valid or the knots are not.
 */
export function validatePlan(
  context: PlanContext,
  given: readonly PlanKnot[],
): { knots: PlanKnot[]; architecture: ArchitectureKnot[] } | { findings: string[] } {
  const { graph, byIdentity, observable, linkIndex, identityOf, declarations, readersOf, referenceOf, namesOf } =
    context;
  // The knots are of the graph as it is now (`resolveStored` makes the knots of a plan so): a knot with no node of it is stale.
  const knots = [...given];
  const findings: string[] = [];
  const fail = (knot: PlanKnot, reason: string) => {
    findings.push(texts.plan.finding(knot.name, reason));
  };
  const addedNames = new Set(knots.flatMap((knot) => (knot.status === "new" ? [knot.name] : [])));
  const byNode = new Map(
    knots.flatMap((knot) => (knot.identity === undefined ? [] : [[knot.identity, knot] as const])),
  );
  const edgeExists = (from: string, rel: string, to: string) =>
    linkIndex.some(
      ({ node, relation, target }) => relation === rel && identityOf(node) === from && identityOf(target) === to,
    );
  /** What the graph is asked of: the knots that are of a node or are new. A stale knot is a finding, and is asked of nothing. */
  const asked: number[] = [];
  const planned = knots.flatMap((knot, index): KnotInput[] => {
    if (isStale(context, knot)) {
      fail(
        knot,
        knot.kind === "declaration" && knot.identity ? texts.plan.staleDeclaration(knot.identity) : texts.plan.stale,
      );
      return [];
    }
    asked.push(index);
    // A link ends at a node of the graph, by its identity, or at a knot that the plan adds, by its name.
    const links = knot.links.flatMap(({ rel, to }): KnotInput["links"] => {
      if (byIdentity.has(to)) {
        return [{ relation: rel, to: { identity: to } }];
      }
      if (addedNames.has(to) || knot.kind === "declaration") {
        return [{ relation: rel, to: { knot: to } }];
      }
      fail(knot, texts.plan.unknownTarget(rel, named(context, to)));
      return [];
    });
    return [
      {
        action: actions[knot.status],
        kind: knot.kind,
        name: knot.name,
        ...(knot.renamed === undefined ? {} : { renamed: knot.renamed }),
        description: knot.description,
        ...(knot.contract ? { contract: knot.contract } : {}),
        ...(knot.identity === undefined ? {} : { target: { identity: knot.identity } }),
        links: knot.status === "remove" ? [] : links,
      },
    ];
  });
  const result = resolveKnots(graph, planned, declarations, identityOf);
  if ("errors" in result) {
    for (const error of result.errors) {
      const knot = knots[asked[error.knot]!]!;
      if ("declaration" in error) {
        const { name, identity } = error.declaration;
        const users = new Set(readersOf(identity).map((node) => referenceOf.get(identityOf(node))!));
        fail(knot, texts.architecture.internalDeclaration(name, identity, [...users]));
      } else {
        fail(knot, error.message);
      }
    }
  }
  for (const knot of knots) {
    if (knot.kind === "composition" && knot.status !== "remove" && !knot.links.some(({ rel }) => rel === "members")) {
      fail(knot, texts.plan.emptyComposition);
    }
    if (knot.status === "remove" && knot.identity !== undefined) {
      for (const { node, relation, target } of linkIndex) {
        const owner = byNode.get(identityOf(node));
        if (
          identityOf(target) === knot.identity &&
          (!owner ||
            (owner.status !== "remove" && owner.links.some(({ rel, to }) => rel === relation && to === knot.identity)))
        ) {
          fail(knot, texts.plan.stillUsed(namesOf(identityOf(node)).join(", "), relation));
        }
      }
    }
    if (knot.kind === "event") {
      const event = knot.identity ?? knot.name;
      const connected = knots.some(
        (from) =>
          (from.status !== "remove" &&
            from.links.some(({ rel, to }) => to === event && (rel === "publishes" || rel === "listens"))) ||
          (knot.status === "remove" &&
            from.status !== "new" &&
            from.identity !== undefined &&
            ["publishes", "listens"].some((rel) => edgeExists(from.identity!, rel, event))),
      );
      if (!connected) {
        fail(knot, texts.plan.eventOwner);
      }
    }
  }
  if ("errors" in result || findings.length) {
    return { findings: [...new Set(findings)] };
  }
  // The graph diff verifies the declared nodes and relations, and conformance finds a node by its identity,
  // which a node that nothing declares has as well: what a type is (an event, an error) is no node of the code.
  const kindsByKnot = new Map(result.knots.filter(hasResultingNode).map((knot) => [resultingName(knot), knot.kind]));
  const renames = new Map(knots.flatMap(({ identity, renamed }) => (identity && renamed ? [[identity, renamed]] : [])));
  /** The events and errors that a knot leads to, by the names that they have after the change; none for a kind that leads to none. */
  const signalsIn = (knot: ArchitectureKnot): Signals | undefined => {
    const relations = signalRelations.filter(
      (relation) => relationRule(knot.kind, relation, "event") ?? relationRule(knot.kind, relation, "error"),
    );
    return knot.action === "remove" || !relations.length
      ? undefined
      : Object.fromEntries(
          relations.map((relation) => [
            relation,
            knot.links.flatMap((link) =>
              link.relation !== relation
                ? []
                : ["knot" in link.to ? link.to.knot : (renames.get(link.to.identity) ?? link.to.name)],
            ),
          ]),
        );
  };
  const architecture = result.knots.flatMap((knot) => {
    if (
      knot.kind === "event" ||
      (knot.kind !== "declaration" && knot.target && !observable.has(knot.target.identity))
    ) {
      return [];
    }
    const signals = signalsIn(knot);
    const links = knot.links.filter(({ relation, to }) => {
      if (!("knot" in to) && !observable.has(to.identity)) {
        return false;
      }
      const targetKind = "knot" in to ? kindsByKnot.get(to.knot) : to.kind;
      return targetKind !== undefined && !relationRule(knot.kind, relation, targetKind)?.unobserved;
    });
    return [{ ...knot, links, ...(signals ? { signals } : {}) }];
  });
  return { knots, architecture };
}

/** The plan with what is decided now added to what was (`head`), checked whole, or what is wrong, and then nothing of it is taken. */
export function decide(
  context: PlanContext,
  head: readonly PlanKnot[],
  decisions: readonly Decision[],
): (Planned & { architecture: ArchitectureKnot[] }) | { findings: string[] } {
  const changed = interpret(context, head, decisions);
  if ("findings" in changed) {
    return changed;
  }
  const rest = head.filter((knot) => !changed.kept.has(subjectOf(knot)));
  const planned = plannedOf(context, mergePlan(context, rest, changed.knots));
  const checked = validatePlan(context, planned.knots);
  return "findings" in checked ? checked : { ...checked, ...planned };
}
