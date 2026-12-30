import type { Graph, GraphNode } from "../src/graph.ts";
import { layersOf, openLayer } from "../src/layers.ts";
import type { Question } from "../src/layers.ts";
import type { PlanKnot } from "../src/plan-knot.ts";
import { planContext } from "../src/plan.ts";
import { texts } from "../src/texts/index.ts";
import assert from "node:assert/strict";
import { suite, test } from "node:test";

const root = "/workspace";
const node = (id: number, kind: string, name: string, fields: Partial<GraphNode> = {}): GraphNode => ({
  id,
  kind,
  names: [name],
  binding: "unknown",
  lifetime: "unknown",
  decorations: [],
  references: [],
  dependencies: [],
  location: { file: `${root}/app.ts`, line: id, uri: "", declaration: JSON.stringify(["[]", name]) },
  ...fields,
});
const flow: Graph = {
  root,
  problems: [],
  definitions: [node(1, "command", "renameRole"), node(2, "expose", "renameEndpoint")],
};
const wired: Graph = { ...flow, app: node(3, "app", "App") };

const knot = (kind: string, name: string, changes: Partial<PlanKnot> = {}): PlanKnot => ({
  status: "new",
  kind,
  name,
  description: "Is needed.",
  links: [],
  ...changes,
});
/** What each layer says of itself: its state, and what it lacks. */
const statesOf = (graph: Graph, plan: PlanKnot[], questions?: Question[]) =>
  Object.fromEntries(
    layersOf(planContext(graph), plan, questions).map(({ layer, state, missing }) => [layer, [state, ...missing]]),
  );

/** A command that a new exposure serves, whole in the Behavior and the Flow. */
const typed = { input: "Id", output: "Role" };
const served = [
  knot("operation", "closeRoleOperation", { contract: typed }),
  knot("command", "closeRole", { contract: typed, links: [{ rel: "requirements", to: "closeRoleOperation" }] }),
  knot("expose", "closeEndpoint", { links: [{ rel: "handler", to: "closeRole" }] }),
];

suite("The layers of a plan", () => {
  test("a plan with nothing in it lacks nothing", () => {
    assert.deepEqual(statesOf(wired, []), { behavior: ["none"], flow: ["none"], plugs: ["none"], container: ["none"] });
  });

  test("a layer is open for the contract that a new knot does not say, and a later one waits for it", () => {
    const [operation, ...rest] = served;
    const { contract: _, ...bare } = operation!;
    const layers = layersOf(planContext(flow), [bare, ...rest]);
    assert.deepEqual(layers[0], {
      layer: "behavior",
      state: "open",
      missing: [texts.layers.contract("operation", "closeRoleOperation", ["input", "output"])],
    });
    assert.deepEqual(
      layers.slice(1).map(({ state }) => state),
      ["done", "waiting", "waiting"],
    );
    assert.equal(openLayer(layers), "behavior");
  });

  test("what the Flow does not use lacks its use, in the Flow", () => {
    assert.deepEqual(statesOf(wired, [served[0]!]).flow, [
      "open",
      texts.layers.unused("operation", "closeRoleOperation"),
    ]);
  });

  test("a new port wants a plug, and the application its input and its plug", () => {
    const states = statesOf(wired, served);
    assert.deepEqual([states.behavior, states.flow], [["done"], ["done"]]);
    assert.deepEqual(states.plugs, ["open", texts.layers.unplugged(["closeEndpoint"])]);
    assert.deepEqual(states.container, ["waiting", texts.layers.unlisted(["closeEndpoint"])]);

    const plugged = [...served, knot("plug", "closePlug", { links: [{ rel: "port", to: "closeEndpoint" }] })];
    assert.deepEqual(statesOf(wired, plugged).plugs, ["done"]);
    assert.deepEqual(statesOf(wired, plugged).container, [
      "open",
      texts.layers.unlisted(["closeEndpoint"]),
      texts.layers.unprovided(["closePlug"]),
    ]);

    const app = planContext(wired).identityOf(wired.app!);
    const whole = [
      ...plugged,
      knot("app", "App", {
        status: "modify",
        identity: app,
        links: [
          { rel: "inputs", to: "closeEndpoint" },
          { rel: "providers", to: "closePlug" },
        ],
      }),
    ];
    assert.deepEqual(statesOf(wired, whole), {
      behavior: ["done"],
      flow: ["done"],
      plugs: ["done"],
      container: ["done"],
    });
    assert.equal(openLayer(layersOf(planContext(wired), whole)), undefined);
  });

  test("a member of a composition that the application lists is listed", () => {
    const app = planContext(wired).identityOf(wired.app!);
    const plan = [
      ...served,
      knot("plug", "closePlug", { links: [{ rel: "port", to: "closeEndpoint" }] }),
      knot("composition", "roleEndpoints", { links: [{ rel: "members", to: "closeEndpoint" }] }),
      knot("app", "App", {
        status: "modify",
        identity: app,
        links: [
          { rel: "inputs", to: "roleEndpoints" },
          { rel: "providers", to: "closePlug" },
        ],
      }),
    ];
    assert.deepEqual(statesOf(wired, plan).container, ["done"]);
  });

  test("the graph of a Flow has no application to wire the ports in: a container is to be chosen", () => {
    assert.deepEqual(statesOf(flow, served).container, ["waiting", texts.layers.noContainer]);
  });

  test("a decision that waits for the user holds its layer up", () => {
    const question = "Who may close a role?";
    const states = statesOf(wired, served, [{ layer: "flow", question }]);
    assert.deepEqual(states.flow, ["open", question]);
    assert.equal(states.plugs![0], "waiting");
  });
});
