import { openParts } from "./contracts.ts";
import { inputPortKinds, inputKinds, nodeName, outputPortKinds } from "./graph.ts";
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

/** The layer that a knot of the plan is of. */
export const layerOf = ({ byIdentity }: PlanContext, { identity, kind }: Pick<PlanKnot, "identity" | "kind">) =>
  planLayerOf((identity === undefined ? undefined : byIdentity.get(identity)) ?? { kind });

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
  const nameOf = (id: string) => {
    const node = context.byIdentity.get(id);
    return planned.get(id)?.name ?? (node ? nodeName(node) : id);
  };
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
  /** Whether a link of the kind leads to a knot, by itself or as a member of a composition. */
  const reached = (id: string, wanted: (rel: string, kind: string | undefined) => boolean, seen = new Set<string>()) =>
    !seen.has(id) &&
    !!seen.add(id) &&
    (incoming.get(id) ?? []).some(
      ({ from, rel }): boolean => wanted(rel, kindOf(from)) || (rel === "members" && reached(from, wanted, seen)),
    );
  const uses = (rel: string, kind: string | undefined) => rel !== "port" && rel !== "members" && kind !== "decoration";

  for (const knot of plan) {
    const own = layerOf(context, knot);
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

  // A port needs a plug when the plan adds it, or takes away or turns elsewhere the plug that it had.
  const removed = new Set(plan.flatMap((knot) => (knot.status === "remove" ? [subject(knot)] : [])));
  const lostPort = plan
    .filter(({ kind, status }) => kind === "plug" && status !== "new")
    .flatMap(({ identity }) => context.codeLinks.get(identity ?? "") ?? [])
    .flatMap(({ rel, to }) => (rel === "port" ? [to] : []));
  const needing = new Set([
    ...plan.filter(({ status, kind }) => status === "new" && ports.has(kind)).map(({ name }) => name),
    ...lostPort.filter((id) => !removed.has(id) && ports.has(kindOf(id) ?? "")),
  ]);
  const unplugged = [...needing].filter((id) => !reached(id, (rel, kind) => rel === "port" && kind === "plug"));
  const { app } = context.raw;
  if (unplugged.length) {
    lack("plugs", texts.layers.unplugged(unplugged.map(nameOf)));
  }

  const added = (wanted: (kind: string) => boolean) =>
    plan.filter(({ status, kind }) => status === "new" && wanted(kind)).map(({ name }) => name);
  const inputs = added((kind) => inputKinds.has(kind));
  const plugs = added((kind) => kind === "plug");
  if (app) {
    const unlisted = inputs.filter((name) => !reached(name, (rel, kind) => rel === "inputs" && kind === "app"));
    if (unlisted.length) {
      lack("container", texts.layers.unlisted(unlisted));
    }
    const unprovided = plugs.filter((name) => !reached(name, (rel, kind) => rel === "providers" && kind === "app"));
    if (unprovided.length) {
      lack("container", texts.layers.unprovided(unprovided));
    }
  } else if (needing.size || plugs.length) {
    lack("container", texts.layers.noContainer);
  }

  let open = false;
  return planLayers.map((layer) => {
    const lacks = missing.get(layer)!;
    const state = lacks.length
      ? open
        ? ("waiting" as const)
        : ("open" as const)
      : plan.some((knot) => layerOf(context, knot) === layer)
        ? ("done" as const)
        : ("none" as const);
    open ||= lacks.length > 0;
    return { layer, state, missing: lacks };
  });
}

/** The first layer that something is missing in; none when the plan is whole. */
export const openLayer = (layers: readonly LayerStatus[]) => layers.find(({ state }) => state === "open")?.layer;
