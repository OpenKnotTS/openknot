import { openParts } from "./contracts.ts";
import { inputPortKinds, inputKinds, outputPortKinds } from "./graph.ts";
import type { GraphNode } from "./graph.ts";
import type { PlanKnot } from "./plan-knot.ts";
import type { PlanContext } from "./plan.ts";
import { texts } from "./texts/index.ts";
import { planLayerOf, planLayers } from "./ui/categories.ts";
import type { Layer } from "./ui/categories.ts";
import { z } from "zod";

export const layerSchema = z.enum(planLayers);
/** A decision that waits for the user, and the layer that it holds up. */
export const questionSchema = z.strictObject({ layer: layerSchema, question: z.string().trim().min(1) });
export type Question = z.infer<typeof questionSchema>;

/**
 * Where each layer of a plan is, in the order that they are built: `none` when the plan has nothing in it, `done` when nothing lacks,
 * `open` when something does, and `waiting` when something does and a layer before it is open: what is decided there may change it.
 */
export const layerStatusSchema = z.strictObject({
  layer: layerSchema,
  state: z.enum(["none", "done", "open", "waiting"]),
  missing: z.array(z.string()),
});
export type LayerStatus = z.infer<typeof layerStatusSchema>;

/**
 * What is written where a node is: the plug that a composition is a part of, since it is how that has its ports, or else the node itself.
 */
function writtenWith({ graph }: PlanContext, node: GraphNode): GraphNode {
  const at = node.location;
  const plug = graph.definitions.find(
    ({ kind, location }) =>
      node.kind === "composition" &&
      kind === "plug" &&
      location?.file === at?.file &&
      (location?.offset ?? Infinity) <= (at?.offset ?? -1) &&
      (at?.endOffset ?? Infinity) <= (location?.endOffset ?? -1),
  );
  return plug ?? node;
}

/**
 * The layer that a knot of the plan is of, wherever it is asked for: that of its node, or of its kind when the plan adds it. A composition
 * that is written in a plug is of the Plugs, one that the plan adds of the layer of what it groups, which `plan` may add too, and an internal declaration of the first layer that has
 * a node that reads it. One that no node reads is of none, so no layer waits for it.
 */
export function layerOf(
  context: PlanContext,
  knot: Pick<PlanKnot, "identity" | "kind"> & Partial<Pick<PlanKnot, "links">>,
  plan: readonly PlanKnot[] = [],
): Layer | undefined {
  const { identity, kind, links = [] } = knot;
  if (identity !== undefined && kind === "declaration") {
    const readers = new Set(context.readersOf(identity).map(planLayerOf));
    return planLayers.find((layer) => readers.has(layer));
  }
  const node = identity === undefined ? undefined : context.byIdentity.get(identity);
  const member = node ? undefined : links.find(({ rel }) => rel === "members")?.to;
  if (member === undefined) {
    return planLayerOf(node ? writtenWith(context, node) : knot);
  }
  const others = plan.filter((other) => other !== knot);
  const grouped = others.find(({ identity, name }) => (identity ?? name) === member);
  return layerOf(context, grouped ?? { identity: member, kind: "" }, others);
}

/** The kinds that do their work only where something in the Flow uses them. */
const usedInFlow = new Set([
  "operation",
  "reader",
  "command",
  "query",
  "guard",
  "writer",
  "publisher",
  "unit-of-work",
  "flow-hook",
]);
const ports = new Set([...inputPortKinds, ...outputPortKinds]);

/**
 * Whether a link puts a port to work. A plug binds a port of either direction. An input port also resolves to an invoker, so that
 * whatever of the Plugs requires it calls it, as a router does. An output port that is required is only used: a plug implements it.
 */
const serves = (rel: string, from: string | undefined, port: string | undefined) =>
  rel === "port" ||
  (rel === "requirements" &&
    from !== undefined &&
    planLayerOf({ kind: from }) === "plugs" &&
    port !== undefined &&
    inputPortKinds.has(port));

/** What each layer of a plan lacks, by the graph that the plan makes, and the decisions that are still the user's. */
export function layersOf(
  context: PlanContext,
  plan: readonly PlanKnot[],
  questions: readonly Question[] = [],
): LayerStatus[] {
  const missing = new Map<Layer, string[]>(planLayers.map((layer) => [layer, []]));
  const lack = (layer: Layer, what: string) => missing.get(layer)!.push(what);
  for (const { layer, question } of questions) {
    lack(layer, question);
  }

  // Every node of the graph that the plan makes: its links by what they go to, which is an identity, or the name of a new knot.
  const subject = ({ identity, name }: Pick<PlanKnot, "identity" | "name">) => identity ?? name;
  const planned = new Map(plan.map((knot) => [subject(knot), knot]));
  const kindOf = (id: string) => planned.get(id)?.kind ?? context.byIdentity.get(id)?.kind;
  const nameOf = (id: string) =>
    context.byIdentity.has(id) ? context.namesOf(id).join(", ") : (planned.get(id)?.name ?? id);
  const links = new Map<string, PlanKnot["links"]>(context.codeLinks);
  for (const knot of plan) {
    links.set(subject(knot), knot.status === "remove" ? [] : knot.links);
  }
  const incoming = new Map<string, { from: string; rel: string }[]>();
  for (const [from, own] of links) {
    for (const { rel, to } of own) {
      incoming.set(to, [...(incoming.get(to) ?? []), { from, rel }]);
    }
  }
  /** Whether a link of the kind leads to a knot, by itself or through what leads to it: the composition that it is a member of. */
  const reached = (
    id: string,
    wanted: (rel: string, kind: string | undefined) => boolean,
    through: readonly string[] = ["members"],
    seen = new Set<string>(),
  ): boolean =>
    !seen.has(id) &&
    !!seen.add(id) &&
    (incoming.get(id) ?? []).some(
      ({ from, rel }) => wanted(rel, kindOf(from)) || (through.includes(rel) && reached(from, wanted, through, seen)),
    );
  const uses = (rel: string, kind: string | undefined) => rel !== "port" && rel !== "members" && kind !== "decoration";

  for (const knot of plan) {
    const own = layerOf(context, knot, plan);
    if (knot.status !== "new" || own === undefined) {
      continue;
    }
    const open = openParts(knot, knot.contract);
    if (open.length) {
      lack(own, texts.layers.contract(knot.kind, knot.name, open));
    }
    if (usedInFlow.has(knot.kind) && !reached(knot.name, uses)) {
      lack("flow", texts.layers.unused(knot.kind, knot.name));
    }
  }

  // A port has to be served when the plan adds it, or takes away or turns elsewhere what served it.
  const removed = new Set(plan.flatMap((knot) => (knot.status === "remove" ? [subject(knot)] : [])));
  const servedBefore = plan
    .filter(({ status }) => status !== "new")
    .flatMap(({ identity, kind }) =>
      (context.codeLinks.get(identity ?? "") ?? []).flatMap(({ rel, to }) =>
        serves(rel, kind, kindOf(to)) ? [to] : [],
      ),
    );
  const needing = new Set([
    ...plan.filter(({ status, kind }) => status === "new" && ports.has(kind)).map(({ name }) => name),
    ...servedBefore.filter((id) => !removed.has(id)),
  ]);
  const unserved = [...needing].filter((id) => !reached(id, (rel, kind) => serves(rel, kind, kindOf(id))));
  const { app } = context.raw;
  if (unserved.length) {
    lack("plugs", texts.layers.unserved(unserved.map(nameOf)));
  }

  const added = (wanted: (knot: PlanKnot) => boolean) =>
    plan.filter((knot) => knot.status === "new" && wanted(knot)).map(({ name }) => name);
  const inputs = added(({ kind }) => inputKinds.has(kind));
  const serving = added(({ kind, links: own }) => own.some(({ rel, to }) => serves(rel, kind, kindOf(to))));
  if (app) {
    const unlisted = inputs.filter((name) => !reached(name, (rel, kind) => rel === "inputs" && kind === "app"));
    if (unlisted.length) {
      lack("container", texts.layers.unlisted(unlisted));
    }
    // Wire takes what a provider requires with it: a router that another one merges is there without being listed.
    const unprovided = serving.filter(
      (name) => !reached(name, (rel, kind) => rel === "providers" && kind === "app", ["requirements"]),
    );
    if (unprovided.length) {
      lack("container", texts.layers.unprovided(unprovided));
    }
  } else if (needing.size || serving.length) {
    lack("container", texts.layers.noContainer);
  }

  let open = false;
  return planLayers.map((layer) => {
    const lacks = missing.get(layer)!;
    const state = lacks.length
      ? open
        ? ("waiting" as const)
        : ("open" as const)
      : plan.some((knot) => layerOf(context, knot, plan) === layer)
        ? ("done" as const)
        : ("none" as const);
    open ||= lacks.length > 0;
    return { layer, state, missing: lacks };
  });
}
