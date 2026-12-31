import { compositionApis, hookPhases, inputKinds, inputPortKinds, outputPortKinds, undecorated } from "./graph.ts";

/** A relation that the primitives of OpenKnot declare: what a node of the kinds `from` says of a node of the kinds `to`. */
type RelationRule = {
  relation: string;
  from: readonly string[];
  to: readonly string[];
  /** The graph that a patch makes does not hold the relation between two nodes, so that conformance does not ask for it. */
  unobserved?: true;
  /** The code says it in the body of a function, which is written after the contracts are agreed. */
  inBody?: true;
};

const handlers = ["command", "query"];
/** What Wire resolves as a requirement. */
const injectable = [
  ...new Set([...inputKinds, ...outputPortKinds]),
  ...handlers,
  "guard",
  "flow-hook",
  "operation",
  "capability",
  "unit",
  "resource",
  "config",
  "hook",
  "plug",
];
/** What a composition groups, beside the compositions of the same API. */
const grouped = [...compositionApis.values()].flatMap((apis) => [...apis]);

/**
 * The relations that an application can declare, as the packages of OpenKnot type them and the analysis names them. They are of the
 * framework, and not of what one application has: a plan can add the first event, publisher or guard of an application.
 */
export const relationRules: readonly RelationRule[] = [
  { relation: "inputs", from: ["app"], to: [...inputKinds, "composition"] },
  { relation: "providers", from: ["app"], to: [...injectable, "decoration"], unobserved: true },
  { relation: "resourceOrder", from: ["app"], to: injectable, unobserved: true },
  { relation: "startupTasks", from: ["app"], to: ["hook"], unobserved: true },
  { relation: "shutdownTasks", from: ["app"], to: ["hook"], unobserved: true },
  { relation: "members", from: ["composition"], to: [...grouped, "composition"] },
  { relation: "guards", from: ["expose", "topic", "broadcast"], to: ["guard"] },
  { relation: "handler", from: ["expose"], to: [...handlers, "reader"] },
  { relation: "handler", from: ["listener", "scheduler"], to: handlers },
  { relation: "view", from: ["expose"], to: ["query"] },
  { relation: "unitOfWork", from: ["expose", ...handlers], to: ["unit-of-work"] },
  ...hookPhases.map((phase) => ({ relation: `hooks.${phase}`, from: ["unit-of-work"], to: ["flow-hook"] })),
  {
    relation: "requirements",
    from: [...inputPortKinds, ...handlers, "guard", "flow-hook", "unit", "resource", "hook", "plug", "decoration"],
    to: injectable,
  },
  // The logger, which is the one requirement of an operation that is no reader or operation, is a unit.
  { relation: "requirements", from: ["operation"], to: ["reader", "operation", "unit"] },
  { relation: "publishes", from: ["operation"], to: ["event"], unobserved: true, inBody: true },
  { relation: "publishes", from: ["publisher"], to: ["event"], unobserved: true },
  { relation: "listens", from: ["listener"], to: ["event"], unobserved: true },
  { relation: "raises", from: ["operation"], to: ["error"], unobserved: true, inBody: true },
  {
    relation: "errors",
    from: [...inputPortKinds, ...handlers, "guard", "flow-hook", "operation"],
    to: ["error"],
    inBody: true,
  },
  { relation: "models", from: ["operation"], to: ["model"], inBody: true },
  { relation: "returns", from: ["operation"], to: ["model"], unobserved: true },
  { relation: "model", from: ["writer"], to: ["model"] },
  { relation: "capabilities", from: ["model"], to: ["capability"] },
  { relation: "port", from: ["plug"], to: [...new Set([...inputPortKinds, ...outputPortKinds])] },
  { relation: "target", from: ["decoration"], to: injectable.filter((kind) => !undecorated.has(kind)) },
];

/** The rule by which a node of a kind has a relation with a node of another, none when OpenKnot has no such relation. */
export const relationRule = (from: string, relation: string, to: string) =>
  relationRules.find((rule) => rule.relation === relation && rule.from.includes(from) && rule.to.includes(to));

/** Whether only the body of a node of a kind says its links by a relation. */
export const saidInBody = (from: string, relation: string) =>
  relationRules.some((rule) => rule.inBody && rule.relation === relation && rule.from.includes(from));

/** The kinds of the nodes that a plan can have: those that OpenKnot links. */
export const knotKinds: ReadonlySet<string> = new Set(relationRules.flatMap(({ from, to }) => [...from, ...to]));
