import { valueKinds } from "../../graph.ts";
import { texts } from "../../texts/index.ts";
import type { Unwired, Vector } from "./types.ts";

/** The icon of a knot, by the kind of its node. */
export const icons: Record<string, string> = {
  expose: "expose",
  listener: "listener",
  scheduler: "clock",
  topic: "expose",
  broadcast: "listener",
  command: "flow",
  query: "flow",
  guard: "shield",
  hook: "clock",
  "flow-hook": "clock",
  publisher: "plug",
  reader: "plug",
  writer: "plug",
  "unit-of-work": "layers",
  operation: "cube",
  event: "flow",
  group: "layers",
  composition: "layers",
  model: "cube",
  error: "shield",
  plug: "plug",
  decoration: "layers",
  resource: "plug",
  unit: "cube",
  config: "plug",
  capability: "layers",
};
/** The file that a node of a proposed architecture is in, which is no file of the workspace. */
export const proposedFile = "(proposed)";
/** The section of the knots of a view that a node that nothing wires is in. */
export const unwiredSection = (kind: string): Unwired => (valueKinds.has(kind) ? "unused" : "notWired");
/** The group knots of Behavior: the operations that have no model, and the errors that no operation raises. */
export const noModelId = "group:no-model";
export const noOperationId = "group:no-operation";

export const kindName = (kind: string) => texts.blueprint.kinds[kind] ?? kind.replace(/^./, (c) => c.toUpperCase());
export const identify = (id: number) => `n${id}`;
export const vector = (x: number, y: number, z: number): Vector => ({ x, y, z });
