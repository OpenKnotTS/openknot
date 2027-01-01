import type { Graph, GraphNode } from "../src/graph.ts";
import { internalDeclarationIdentity } from "../src/identity.ts";
import { layerOf, layersOf } from "../src/layers.ts";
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

  test("a composition that the plan adds is of the layer of what it groups, which is there or is new", () => {
    const members = (to: string) => ({ links: [{ rel: "members", to }] });
    const context = planContext(flow);
    const [endpoint] = [...context.byIdentity].find(([, { kind }]) => kind === "expose")!;
    assert.deepEqual(statesOf(flow, [knot("composition", "roles", members(endpoint))]), {
      behavior: ["none"],
      flow: ["done"],
      plugs: ["none"],
      container: ["none"],
    });
    const reading = [knot("composition", "outer", members("inner")), knot("composition", "inner", members("readRole"))];
    const plan = [...reading, knot("reader", "readRole", { contract: typed })];
    assert.deepEqual(
      plan.map((one) => layerOf(context, one, plan)),
      ["behavior", "behavior", "behavior"],
    );
  });

  test("a composition that exists is of the layer of what it composes, and an internal declaration of the first that reads it", () => {
    const operations = node(4, "composition", "roleOperations", { composition: "operation" });
    const routes = node(5, "composition", "roleRoutes", { composition: "expose" });
    const plug = node(6, "plug", "rolePlug");
    const graph: Graph = { ...wired, definitions: [...wired.definitions, operations, routes, plug] };
    const declaration = (name: string, readers: number[]) => ({
      identity: internalDeclarationIdentity("app.ts", ["[]", name]),
      name,
      spans: [],
      readers,
      lexicalNames: [name],
      usedOutsideNodes: false,
      typeOnly: true,
    });
    const settings = declaration("PlugSettings", [plug.id]);
    const shared = declaration("RoleName", [plug.id, 1]);
    const unread = declaration("Nothing", []);
    const context = planContext(graph, { reserved: [], declarations: [settings, shared, unread] });
    const layerOfExisting = (kind: string, identity: string) =>
      layerOf(context, knot(kind, "", { status: "modify", identity }));
    assert.deepEqual(
      [operations, routes].map((one) => layerOfExisting("composition", context.identityOf(one))),
      ["behavior", "flow"],
    );
    assert.deepEqual(
      [settings, shared, unread].map(({ identity }) => layerOfExisting("declaration", identity)),
      ["plugs", "flow", undefined],
    );
  });

  test("a composition that is written in a plug, as the ports that it has, is of the Plugs with it", () => {
    const at = (offset: number, endOffset: number) => ({ file: `${root}/app.ts`, line: 1, uri: "", offset, endOffset });
    const plug = node(6, "plug", "readers", { location: at(10, 90) });
    const inside = node(7, "composition", "port", { composition: "reader", location: at(20, 40) });
    const beside = node(8, "composition", "readers", { composition: "reader", location: at(100, 140) });
    const context = planContext({ ...wired, definitions: [...wired.definitions, plug, inside, beside] });
    assert.deepEqual(
      [inside, beside].map((one) =>
        layerOf(context, knot("composition", "", { status: "modify", identity: context.identityOf(one) })),
      ),
      ["plugs", "behavior"],
    );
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
  });

  test("what the Flow does not use lacks its use, in the Flow", () => {
    assert.deepEqual(statesOf(wired, [served[0]!]).flow, [
      "open",
      texts.layers.unused("operation", "closeRoleOperation"),
    ]);
  });

  test("a new port wants what serves it, and the application its input and its plug", () => {
    const states = statesOf(wired, served);
    assert.deepEqual([states.behavior, states.flow], [["done"], ["done"]]);
    assert.deepEqual(states.plugs, ["open", texts.layers.unserved(["closeEndpoint"])]);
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
  });

  test("an input port is served by what requires it in the Plugs, which the application provides", () => {
    for (const port of ["expose", "listener", "scheduler"]) {
      const input = knot(port, "input", { contract: { message: "Id" } });
      const router = knot("unit", "router", { links: [{ rel: "requirements", to: "input" }] });
      const states = statesOf(wired, [input, router]);
      assert.deepEqual(states.plugs, ["done"], port);
      assert.deepEqual(states.container, [
        "open",
        texts.layers.unlisted(["input"]),
        texts.layers.unprovided(["router"]),
      ]);
    }
    const inside = knot("guard", "caller", { links: [{ rel: "requirements", to: "closeEndpoint" }] });
    assert.deepEqual(statesOf(wired, [...served, inside]).plugs!.slice(1), [texts.layers.unserved(["closeEndpoint"])]);
  });

  test("a port that the Flow calls is only used by what requires it, and wants its plug", () => {
    for (const port of ["reader", "writer", "publisher", "topic", "broadcast", "unit-of-work"]) {
      const user = knot("unit", "user", { links: [{ rel: "requirements", to: "output" }] });
      const { plugs } = statesOf(wired, [knot(port, "output"), user]);
      assert.deepEqual(plugs!.slice(1), [texts.layers.unserved(["output"])], port);
    }
  });

  test("a router that another one merges is provided with it", () => {
    const plan = (provided: string) => [
      ...served,
      knot("unit", "roleRouter", { links: [{ rel: "requirements", to: "closeEndpoint" }] }),
      knot("unit", "appRouter", { links: [{ rel: "requirements", to: "roleRouter" }] }),
      knot("app", "App", {
        status: "modify",
        identity: planContext(wired).identityOf(wired.app!),
        links: [
          { rel: "inputs", to: "closeEndpoint" },
          { rel: "providers", to: provided },
        ],
      }),
    ];
    assert.deepEqual(statesOf(wired, plan("appRouter")).container, ["done"]);
    assert.deepEqual(statesOf(wired, plan("renameEndpoint")).container, [
      "open",
      texts.layers.unprovided(["roleRouter"]),
    ]);
  });

  test("a router that exists serves the port that it gets, and leaves open the one that it loses", () => {
    const router = node(4, "unit", "router", {
      references: [2],
      sections: [{ name: "requirements", entries: [{ name: "renameEndpoint", id: 2 }] }],
    });
    const graph: Graph = { ...wired, definitions: [...wired.definitions, router] };
    const { identityOf } = planContext(graph);
    const rename = identityOf(graph.definitions[1]!);
    const routing = (...to: string[]) =>
      knot("unit", "router", {
        status: "modify",
        identity: identityOf(router),
        links: to.map((port) => ({ rel: "requirements", to: port })),
      });
    assert.deepEqual(statesOf(graph, [...served, routing(rename, "closeEndpoint")]).plugs, ["done"]);
    assert.deepEqual(statesOf(graph, [...served, routing("closeEndpoint")]).plugs, [
      "open",
      texts.layers.unserved(["renameEndpoint"]),
    ]);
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
