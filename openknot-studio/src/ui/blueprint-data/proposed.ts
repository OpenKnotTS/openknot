import { withContract } from "../../contracts.ts";
import {
  declaredSections,
  graphNodes,
  inputKinds,
  nodeName,
  nodeRelations,
  shownName,
  typedRelations,
} from "../../graph.ts";
import type { ErrorRelation, EventRelation, Graph, GraphNode, ModelRelation } from "../../graph.ts";
import { knownAs, nodeIdentity, parseIdentity, sharedIdentity } from "../../identity.ts";
import type { Coded, PlanKnot } from "../../plan-knot.ts";
import { texts } from "../../texts/index.ts";
import type { Behavior } from "./behavior.ts";
import { placesOf } from "./places.ts";
import { identify, proposedFile } from "./shared.ts";
import type { BlueprintKnot } from "./types.ts";

const proposedNode = (id: number, knot: PlanKnot): GraphNode => ({
  id,
  kind: knot.kind,
  names: [knot.name],
  binding: "unknown",
  lifetime: "unknown",
  dependencies: [],
  references: [],
  decorations: [],
  location: { file: proposedFile, line: 0, uri: "", declaration: JSON.stringify(["[]", knot.name]) },
});

export const planIdentity = (knot: PlanKnot) =>
  knot.identity ??
  (knot.kind === "event" ? sharedIdentity(knot.kind, knot.name) : nodeIdentity(proposedNode(0, knot), undefined)!);

/**
 * The knots of a plan that is being implemented, as the graph of the code has them by now: a knot that the plan adds, and the code has
 * already, is of its node, and so is one that has been renamed. What the code does not have yet stays as the plan says it.
 */
export function settled(graph: Graph, knots: readonly PlanKnot[]): PlanKnot[] {
  const { identityOf } = placesOf(graph);
  const present = new Set<string>();
  const called = new Map<string, Set<string>>();
  for (const node of graphNodes(graph)) {
    const identity = identityOf(node)!;
    present.add(identity);
    for (const name of knownAs(nodeName(node), identity)) {
      const key = JSON.stringify([node.kind, name]);
      called.set(key, (called.get(key) ?? new Set()).add(identity));
    }
  }
  /** What the plan calls a knot, which its links go to, and the identity that it has in the code. */
  const now = new Map<string, string>();
  for (const { identity, kind, name, renamed } of knots) {
    const awaited =
      identity === undefined ? name : renamed !== undefined && !present.has(identity) ? renamed : undefined;
    const [found, other] = awaited === undefined ? [] : (called.get(JSON.stringify([kind, awaited])) ?? []);
    if (found !== undefined && other === undefined) {
      now.set(identity ?? name, found);
    }
  }
  return knots.map((knot) => {
    const identity = now.get(knot.identity ?? knot.name) ?? knot.identity;
    return {
      ...knot,
      ...(identity === undefined ? {} : { identity }),
      links: knot.links.map(({ rel, to }) => ({ rel, to: now.get(to) ?? to })),
    };
  });
}

/**
 * A relation that a node has in the graph and the plan takes away: the node, what the relation is called, and what it leads to,
 * which is a node, or a model, an error or an event that no node declares.
 */
export type RemovedRelation = {
  from: number;
  relation: string;
  name: string;
  to: { id: number } | { model: ModelRelation } | { error: ErrorRelation } | { event: EventRelation };
};

type Sections = NonNullable<GraphNode["sections"]>;
/** What a relation leads to: its identity, and its node, which an event or an error that no node declares does not have. */
type Target = { identity: string; node: GraphNode | undefined };
/** Whether a node keeps a relation that it has: its name, the identity of what it leads to, and what that is called and is. */
type Keep = (relation: string, identity: string, name: string, to: RemovedRelation["to"]) => boolean;

/**
 * A node with the relations that `keep` keeps, each where the node holds it, and all else that it says as it is. The relations are
 * those that the planner is told of the node (see `planningGraph` in plan.ts): what a section leads to is told by the section alone,
 * and a reference or a dependency that leads there too goes with it. What the planner is not told of stays.
 */
function keepRelations(
  node: GraphNode,
  targetOf: (id: number) => (Target & { node: GraphNode }) | undefined,
  keep: Keep,
): GraphNode {
  const told = new Set<number>();
  const kept = new Set<number>();
  const keeps = (relation: string, id: number) => {
    const target = targetOf(id);
    return !target || keep(relation, target.identity, shownName(target.node), { id });
  };
  const tell = (relation: string, id: number) => {
    const stays = keeps(relation, id);
    told.add(id);
    if (stays) {
      kept.add(id);
    }
    return stays;
  };
  const follow = (relation: string, id: number) => (told.has(id) ? kept.has(id) : tell(relation, id));
  const depends = (stays: typeof tell) =>
    node.dependencies.filter(({ id, name }) => id === undefined || stays(name, id));

  const sections = node.sections?.flatMap((section) => {
    // What a node throws is a violation of it, and no relation.
    const entries =
      section.name === "throws"
        ? section.entries
        : section.entries.filter(({ id }) => id === undefined || tell(section.name, id));
    return entries.length || !section.entries.length ? [{ ...section, entries }] : [];
  });
  // The dependencies of a node that has no section are its relations.
  const declared = sections ? undefined : depends(tell);
  const references = node.references.filter((id) => follow(node.kind === "plug" ? "port" : texts.graph.reference, id));
  const result: GraphNode = {
    ...node,
    ...(sections ? { sections } : {}),
    references,
    dependencies: declared ?? depends(follow),
    ...(node.members ? { members: node.members.filter((id) => keeps("members", id)) } : {}),
  };
  for (const { field, relation, shared } of typedRelations) {
    const entries: (EventRelation | ErrorRelation | ModelRelation)[] | undefined = node[field];
    const stays = entries?.filter((entry) => {
      const name = "type" in entry ? entry.type : entry.name;
      const target = "id" in entry && entry.id !== undefined ? targetOf(entry.id) : undefined;
      const identity = target?.identity ?? (shared && sharedIdentity(shared, name));
      const to = "name" in entry ? { model: entry } : shared === "error" ? { error: entry } : { event: entry };
      return !identity || keep(relation, identity, name, to);
    });
    if (stays) {
      Object.assign(result, { [field]: stays });
    }
  }
  return result;
}

/** The sections with an entry more, which is the last of the section of its name: a node has one section of a name. */
const withEntry = (sections: Sections, name: string, entry: Sections[number]["entries"][number]): Sections =>
  sections.some((section) => section.name === name)
    ? sections.map((section) =>
        section.name === name ? { ...section, entries: [...section.entries, entry] } : section,
      )
    : [...sections, { name, entries: [entry] }];

/** A node with a relation more, held where the analysis holds the relations of its name, after those that it has. */
function withRelation(node: GraphNode, relation: string, { identity, node: target }: Target): GraphNode {
  const typed = typedRelations.find((candidate) => candidate.relation === relation);
  const name = target ? shownName(target) : parseIdentity(identity)?.name;
  if (name === undefined || !(target || typed?.shared)) {
    return node;
  }
  const result = { ...node };
  if (typed) {
    const entry = { [typed.shared ? "type" : "name"]: name, ...(target ? { id: target.id } : {}) };
    Object.assign(result, { [typed.field]: [...(node[typed.field] ?? []), entry] });
  }
  if (!target || (typed && !typed.section)) {
    return result;
  }
  if (relation === "members") {
    return { ...result, members: [...(node.members ?? []), target.id] };
  }
  if (relation === texts.graph.reference) {
    return { ...result, references: [...node.references, target.id] };
  }
  const sections =
    node.sections ??
    node.dependencies.reduce<Sections>(
      (all, { name: dependency, id }) =>
        withEntry(all, dependency, { name: dependency, ...(id === undefined ? {} : { id }) }),
      [],
    );
  return { ...result, sections: withEntry(sections, relation, { name, id: target.id }) };
}

/** What a link of a node is told apart by. */
const linkKey = (relation: string, identity: string) => JSON.stringify([relation, identity]);

/** The input ports that a list of inputs has: its own, and those of the compositions in it, to any depth. */
function portsOf(ids: readonly number[], nodeOf: (id: number) => GraphNode | undefined) {
  const reached = new Set(ids);
  for (const id of reached) {
    for (const member of nodeOf(id)?.members ?? []) {
      reached.add(member);
    }
  }
  return new Set([...reached].filter((id) => nodeOf(id)?.kind !== "composition"));
}

/**
 * Say the removed relations in the knots of the nodes that had them, in rows, each leading to the knot of what it led to when that
 * knot is there: the knot is drawn as it is, and the row says that the relation is gone.
 */
export function markRemoved(
  N: Record<string, BlueprintKnot>,
  removed: RemovedRelation[],
  { eventId, errorId, modelId }: Pick<Behavior, "eventId" | "errorId" | "modelId">,
) {
  for (const { from, relation, name, to } of removed) {
    const owner = N[identify(from)];
    if (!owner) {
      continue;
    }
    const target =
      "id" in to
        ? identify(to.id)
        : "model" in to
          ? modelId(to.model)
          : "error" in to
            ? errorId(to.error)
            : eventId(to.event.type);
    owner.removed = [...(owner.removed ?? []), { text: name, relation, ...(N[target] ? { id: target } : {}) }];
  }
}

/**
 * The graph as the plan leaves it: the difference that the plan makes, and nothing else. The links of a knot are all the relations
 * of its node after the change, so the node loses those that the knot leaves out, which are told in `removed` for the review to
 * show, and is given those that it did not have; what it keeps is where it was. What the graph got or lost since the plan was decided
 * (`coded`) is no change of the plan. A node that no knot is of, and a node that a knot removes, are as the graph has them, so that the
 * review can show the removal.
 */
export function proposedGraph(
  graph: Graph,
  knots: PlanKnot[],
  coded: Coded = {},
): { graph: Graph; descriptions: Map<number, string>; removed: RemovedRelation[] } {
  // The planner is told of an application by what it declares: its inputs, as it lists them, and its composition.
  const app = graph.app && {
    ...graph.app,
    sections: [...(declaredSections(graph, graph.app) ?? []), ...(graph.composition ?? [])],
  };
  const nodes = graphNodes({ ...graph, ...(app && { app }) });
  let next = Math.max(0, ...nodes.map(({ id }) => id)) + 1;
  const added = knots
    .filter(({ status, kind, identity }) => status === "new" && kind !== "event" && identity === undefined)
    .map((knot) => proposedNode(next++, knot));
  // The nodes of one identity are one subject, and the first of them stands for it, as it does for the planner.
  const { identityOf } = placesOf(graph);
  const subjects = new Map<string, GraphNode[]>();
  const targets = new Map<number, Target & { node: GraphNode }>();
  for (const node of [...nodes, ...added]) {
    const identity = identityOf(node)!;
    subjects.set(identity, [...(subjects.get(identity) ?? []), node]);
    targets.set(node.id, { identity, node });
  }
  // A link names a node by its identity, and a knot that the plan adds by its name.
  const named = new Map(knots.filter(({ identity }) => !identity).map((knot) => [knot.name, planIdentity(knot)]));

  const drawn = new Map([...targets].map(([id, { node }]) => [id, node]));
  const descriptions = new Map<number, string>();
  const removed = new Map<string, RemovedRelation>();
  const unused = new Set(graph.unused);
  const reached: number[] = [];
  for (const knot of knots.filter(({ status }) => status !== "remove")) {
    const links = new Map(
      knot.links.map(({ rel, to }) => {
        const identity = named.get(to) ?? to;
        return [linkKey(rel, identity), { rel, target: { identity, node: subjects.get(identity)?.[0] } }];
      }),
    );
    const before = coded[knot.identity ?? ""];
    const had = before && new Set(before.map(({ rel, to }) => linkKey(rel, to)));
    const held = new Set<string>();
    const kept = (subjects.get(planIdentity(knot)) ?? []).map((node) =>
      keepRelations(
        node,
        (id) => targets.get(id),
        (relation, identity, name, to) => {
          const key = linkKey(relation, identity);
          held.add(key);
          // A knot that the plan adds takes nothing away: what its code has besides the plan is the code's.
          const stays = knot.status === "new" || links.has(key) || (had !== undefined && !had.has(key));
          if (!stays) {
            removed.set(JSON.stringify([node.id, key]), { from: node.id, relation, name, to });
          }
          return stays;
        },
      ),
    );
    // What one of the nodes of the subject has already is no change of the others.
    const fresh = [...links].filter(([key]) => !held.has(key) && !had?.has(key)).map(([, link]) => link);
    for (const node of kept) {
      descriptions.set(node.id, knot.description);
      drawn.set(
        node.id,
        withContract(
          fresh.reduce((all, { rel, target }) => withRelation(all, rel, target), node),
          knot.contract,
        ),
      );
      if (!unused.has(node.id)) {
        reached.push(...fresh.flatMap(({ target }) => target.node?.id ?? []));
      }
    }
  }
  // What nothing wired, and the plan wires, is wired with all that it leads to.
  for (const id of reached) {
    if (unused.delete(id)) {
      reached.push(...nodeRelations(drawn.get(id)!).map((edge) => edge.id));
    }
  }

  const proposed: Graph = {
    ...graph,
    definitions: [...graph.definitions, ...added].map(({ id }) => drawn.get(id)!),
    ...(graph.unused ? { unused: graph.unused.filter((id) => unused.has(id)) } : {}),
    ...(graph.unresolved ? { unresolved: graph.unresolved.filter((id) => unused.has(id)) } : {}),
  };
  const declared = app && drawn.get(app.id)!;
  const listed =
    declared?.sections?.find(({ name }) => name === "inputs")?.entries.flatMap(({ id }) => id ?? []) ??
    graph.inputs ??
    [];
  if (graph.inputs) {
    // The inputs are the ports that what is listed leads to, and the ones that the plan adds, whether or not it lists them.
    const before = portsOf(graph.declaredInputs ?? graph.inputs, (id) => targets.get(id)?.node);
    const after = portsOf(listed, (id) => drawn.get(id));
    proposed.inputs = [
      ...new Set([
        ...graph.inputs.filter((id) => !before.has(id) || after.has(id)),
        ...[...after].filter((id) => !before.has(id)),
        ...added.filter(({ kind }) => inputKinds.has(kind)).map(({ id }) => id),
      ]),
    ];
  }
  if (declared) {
    // What the application declares is where the graph has it: its inputs are the ports, and its composition is apart from it.
    const composed = new Set(graph.composition?.map(({ name }) => name));
    const [own, composition] = [false, true].map((apart) =>
      declared.sections!.filter(({ name }) => composed.has(name) === apart),
    );
    const ports = (proposed.inputs ?? listed).map((id) => ({ name: shownName(drawn.get(id)!), id }));
    Object.assign(proposed, {
      ...(graph.declaredInputs ? { declaredInputs: listed } : {}),
      ...(graph.composition ? { composition } : {}),
      app: {
        ...declared,
        sections: own!.map((section) => (section.name === "inputs" ? { ...section, entries: ports } : section)),
      },
    });
  }
  return { graph: proposed, descriptions, removed: [...removed.values()] };
}
