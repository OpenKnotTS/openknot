import { compositionGroups, nodeRelations } from "../../graph.ts";
import type { CompositionBranch, Graph, GraphNode, GraphRelation } from "../../graph.ts";
import { texts } from "../../texts/index.ts";
import { categories, categoryKinds, categoryOf, hasPicker, modeOf } from "../categories.ts";
import type { Category } from "../categories.ts";
import type { Behavior } from "./behavior.ts";
import type { Compositions } from "./compositions.ts";
import type { Relations } from "./relations.ts";
import { identify, kindName, noModelId, noOperationId, unwiredSection } from "./shared.ts";
import type { BlueprintData, Definitions, LensRef } from "./types.ts";

/** Category views and the kinds available in each picker. */
export function layersOf(
  graph: Graph,
  definitions: Definitions,
  behavior: Behavior,
  relations: Relations,
  { membersOf, outermostOf, standInsOf }: Compositions,
  unused: ReadonlySet<number>,
) {
  const { operationsOf, extraEvents, extraErrors, extraModels, modelId, modelsOf, unraisedErrors, incoming } = behavior;
  const { aroundOf, aroundLayer, errorAround, eventAround } = relations;
  /** The knot of a node, with the knots around it that its primitive says: what it runs, each with what that runs, and references. */
  const nodeKnot = (node: GraphNode): LensRef => ({ id: identify(node.id), children: aroundOf(node) });
  const eventKnot = (id: string): LensRef => ({ id, children: eventAround(id) });
  const errorKnot = (id: string): LensRef => ({ id, children: errorAround(id) });
  // The other categories show the knots from another side, as layers behind the Application.
  const incomingRelations = new Map<number, GraphRelation[]>(
    [...incoming].map(([id, edges]) => [
      id,
      edges.map(({ id: from, relation, implementation }) => ({
        id: from,
        relation: implementation ? texts.graph.implementedBy : texts.graph.usedBy(relation),
        ...(implementation ? { implementation: true as const } : { usedBy: true as const }),
      })),
    ]),
  );
  // What nothing in the target wires is in a section of its own, after the knots of a view, and is not among them.
  const wired = (node: GraphNode) => !unused.has(node.id);
  /** A composition as a group knot, which holds the knots of its members, the compositions among them as groups too. */
  const groupOf = (node: GraphNode, knot: (node: GraphNode) => LensRef): LensRef => ({
    id: identify(node.id),
    children: [],
    members: membersOf(node).map((member) => (member.kind === "composition" ? groupOf(member, knot) : knot(member))),
  });
  /** The roots, with each composition of these kinds in place of the first of its members, and the others after. */
  const withCompositions = (
    refs: LensRef[],
    kinds: ReadonlySet<string>,
    knot: (node: GraphNode) => LensRef,
  ): LensRef[] => {
    const groups = new Map(outermostOf(kinds, true).map((node) => [node, groupOf(node, knot)]));
    const standIns = standInsOf(kinds);
    const placed = refs.map((ref) => {
      const composition = standIns.get(ref.id);
      return composition ? groups.get(composition)! : ref;
    });
    return [...new Set([...placed, ...groups.values()])];
  };
  /**
   * The knots of the nodes of these kinds that nothing wires, in the section that the kind of each says: the unused ones, and then
   * what is not wired, with the compositions that are not wired as groups of the members that they hold.
   */
  const apart = (kinds: ReadonlySet<string>, knot: (node: GraphNode) => LensRef): LensRef[] => {
    const groups = outermostOf(kinds, false).map((node) => groupOf(node, knot));
    const held = (ref: LensRef): string[] => [ref.id, ...(ref.members ?? []).flatMap(held)];
    const inGroups = new Set(groups.flatMap(held));
    const loose = graph.definitions.filter(
      (node) => kinds.has(node.kind) && !wired(node) && !inGroups.has(identify(node.id)),
    );
    return (["unused", "notWired"] as const).flatMap((unwired) => [
      ...loose.filter(({ kind }) => unwiredSection(kind) === unwired).map((node) => ({ ...knot(node), unwired })),
      ...(unwired === "notWired" ? groups.map((group) => ({ ...group, unwired })) : []),
    ]);
  };
  /** A knot that another root already shows below it is not a root of its own. */
  const topLevel = (refs: LensRef[]): LensRef[] => {
    const covered = new Set<string>();
    const within = (ref: LensRef): string[] => [ref.id, ...ref.children.flatMap(within)];
    return refs.filter((ref) => !covered.has(ref.id) && within(ref).every((id) => !!covered.add(id)));
  };
  /**
   * A query or a reader that a knot requires is told by the list of requirements of that knot, and is no knot below it: the
   * relation stays in the graph, and the view of the primitive, which the row of the list opens, has the knot. The operations, the
   * writers and the publishers that it requires are knots below it, and so is what it is given by any other relation, such as the
   * handler of an exposure. The requirements that a plan proposes are sections of the node, as the declared ones are, and go this way too.
   */
  const listedOnly = ({ node, relation }: CompositionBranch) =>
    relation === "requirements" && (node.kind === "query" || node.kind === "reader");
  const lensOf = (branch: CompositionBranch): LensRef => ({
    id: identify(branch.node.id),
    ...(branch.relation ? { relation: branch.relation } : {}),
    children: branch.cycle ? [] : branch.children.filter((child) => !listedOnly(child)).map(lensOf),
  });
  function lensChildren(app: GraphNode): LensRef[] {
    const entries = [...(app.sections ?? []), ...(graph.composition ?? [])].flatMap(({ name, entries: rows }) =>
      rows.flatMap(({ id }) => (id === undefined || !definitions.has(id) ? [] : [{ id, relation: name }])),
    );
    return compositionGroups(graph, { roots: [...new Set(entries.map(({ id }) => id))] })
      .flatMap(({ branches }) => branches)
      .map((branch) => ({
        ...lensOf(branch),
        relation: entries.find(({ id }) => id === branch.node.id)?.relation ?? "",
      }));
  }
  /** The knots of the nodes of the kinds of Flow, each with the knots around it that its primitive says (see relations.ts). */
  const flowRoots = (kind?: string): LensRef[] => {
    const kinds = new Set(kind ? [kind] : categoryKinds("flow"));
    const refs = graph.definitions.filter((node) => kinds.has(node.kind) && wired(node)).map(nodeKnot);
    return [...withCompositions(refs, kinds, nodeKnot), ...apart(kinds, nodeKnot)];
  };
  /** The knots of the nodes of the kinds of Infrastructure, each with what it declares and what implements it. */
  const treeRoots = (kind?: string): LensRef[] => {
    const kinds = new Set(kind ? [kind] : categoryKinds("infrastructure"));
    const nodes = graph.definitions.filter((node) => kinds.has(node.kind) && wired(node));
    if (kind && aroundLayer(kind)) {
      return [...nodes.map(nodeKnot), ...apart(kinds, nodeKnot)];
    }
    const own = (id: number) => categoryOf(definitions.get(id)?.kind ?? "") === "infrastructure";
    const edges = (node: GraphNode) => [
      ...nodeRelations(node),
      ...(incomingRelations.get(node.id) ?? []).filter(({ id, implementation }) => implementation || own(id)),
    ];
    const refs = compositionGroups(graph, { edges, roots: nodes.map(({ id }) => id) }).flatMap(({ branches }) =>
      branches.map(lensOf),
    );
    const tree = ({ id }: GraphNode) =>
      compositionGroups(graph, { edges, roots: [id] }).flatMap(({ branches }) => branches.map(lensOf))[0]!;
    return [...(kind ? refs : topLevel(refs)), ...apart(kinds, tree)];
  };
  /** Models own only their members. Grouping is a separate projection of the operation picker. */
  const behaviorRoots = (kind?: string): LensRef[] => {
    const nodes = (k: string) => graph.definitions.filter((node) => node.kind === k && wired(node));
    const ids = (k: string) => nodes(k).map(({ id }) => identify(id));
    const operation = (node: GraphNode): LensRef => ({
      ...nodeKnot(node),
      relation: texts.blueprint.relations.operation,
    });
    const models = [...nodes("model").map(nodeKnot), ...extraModels.map((id) => ({ id, children: [] }))];
    const grouped = () => {
      const byModel = new Map<string, LensRef[]>();
      for (const node of operationsOf.filter(wired)) {
        const ids = new Set(modelsOf(node).map(modelId));
        if (!ids.size) {
          ids.add(noModelId);
        }
        for (const id of ids) {
          const children = byModel.get(id) ?? [];
          children.push(id === noModelId ? operation(node) : { ...operation(node), section: "usages" });
          byModel.set(id, children);
        }
      }
      return [...models.map(({ id }) => id), noModelId].flatMap((id) =>
        byModel.has(id) ? [{ id, children: byModel.get(id)! }] : [],
      );
    };
    // An error that no operation raises is not loose among the models: it is under the group of those that have none.
    const noOperation = unraisedErrors.length ? [{ id: noOperationId, children: unraisedErrors.map(errorKnot) }] : [];
    const composed = (refs: LensRef[], kinds: readonly string[]) =>
      withCompositions(refs, new Set(kinds), (node) => (node.kind === "operation" ? operation(node) : nodeKnot(node)));
    /** Unwired knots stay accessible in both operation layouts. */
    const loose = (kinds: readonly string[]) =>
      apart(new Set(kinds), (node) => (node.kind === "error" ? errorKnot(identify(node.id)) : nodeKnot(node)));
    switch (kind) {
      case undefined:
        return [
          ...composed(
            [
              ...models,
              ...nodes("operation").map(operation),
              ...nodes("reader").map(nodeKnot),
              ...nodes("capability").map(nodeKnot),
              ...noOperation,
            ],
            categoryKinds("behavior"),
          ),
          ...loose(categoryKinds("behavior")),
        ];
      case "model":
        return [...models, ...loose([kind])];
      case "operation":
        return [...composed(nodes(kind).map(operation), [kind]), ...loose([kind])];
      case "operation:grouped":
        return [...grouped(), ...loose(["operation"])];
      case "event":
        return extraEvents.map(eventKnot);
      case "error":
        return [...[...ids("error"), ...extraErrors].map(errorKnot), ...loose([kind])];
      default:
        return [...composed(nodes(kind).map(nodeKnot), [kind]), ...loose([kind])];
    }
  };
  /** What each category has knots of, which its picker lists in the order of its kinds. */
  const present = (category: Category) => {
    const found = new Set(graph.definitions.map(({ kind }) => kind));
    if (extraEvents.length) {
      found.add("event");
    }
    if (extraErrors.length) {
      found.add("error");
    }
    return categoryKinds(category).filter((kind) => found.has(kind));
  };
  /** The knots that a pick shows: those of a kind, or every knot of the category. */
  const rootsOf = (category: Exclude<Category, "application">, kind?: string): LensRef[] => {
    if (category === "container") {
      return graph.app ? [{ id: identify(graph.app.id), children: lensChildren(graph.app) }] : [];
    }
    return category === "behavior" ? behaviorRoots(kind) : category === "flow" ? flowRoots(kind) : treeRoots(kind);
  };
  const pickers = Object.fromEntries(
    categories.map((category) => [category, [] as { pick: string; label: string }[]]),
  ) as BlueprintData["pickers"];
  const graphLayouts: BlueprintData["graphLayouts"] = {};
  for (const category of categories.filter(
    (name): name is Exclude<Category, "application"> => name !== "application",
  )) {
    const { title } = texts.blueprint.categories[category];
    const picks = hasPicker(category) ? present(category) : [];
    pickers[category] = picks.map((pick) => ({ pick, label: kindName(pick) }));
    for (const pick of [undefined, ...picks]) {
      const refs = rootsOf(category, pick);
      const name = pick === undefined ? undefined : kindName(pick);
      graphLayouts[modeOf(category, pick)] = {
        category,
        ...(pick ? { pick } : {}),
        title: name ? texts.blueprint.kindLayer(title, name) : title,
        summary: refs.length ? "" : texts.blueprint.emptyLayer,
        roots: refs,
      };
      if (pick === "operation") {
        graphLayouts[modeOf(category, "operation:grouped")] = {
          ...graphLayouts[modeOf(category, pick)]!,
          roots: behaviorRoots("operation:grouped"),
        };
      }
    }
  }
  return { pickers, graphLayouts };
}
