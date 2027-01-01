import { describeApplication } from "../../openknot-wire/dist/index.js";
import { compositionGroups, graphNodes, nodeName } from "../src/graph.ts";
import type { GraphNode } from "../src/graph.ts";
import { nodeIdentity, parseIdentity } from "../src/identity.ts";
import { planContext } from "../src/plan.ts";
import { relationRule } from "../src/relations.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { targetsOf } from "./fixtures/containers.ts";
import { resolveIn } from "./fixtures/plan.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/** An example of this repository as Studio reads it: its targets, and the container that `file` launches. */
async function exampleOf(name: string, file: string) {
  const root = fileURLToPath(new URL(`../../example/${name}`, import.meta.url));
  const targets = await targetsOf(root);
  const container = targets.flatMap(({ containers }) => containers).find((one) => one.file === file);
  assert.ok(container, `${file} holds a container of a Flow of the ${name} example`);
  const graphs = targets.flatMap(({ graph, containers }) => [graph, ...containers.map((one) => one.graph)]);
  const drawn = { kind: "app", name: container.name, file, line: container.line };
  return { root, targets, container: { graph: container.graph, drawn }, graphs };
}

assert.ok(
  existsSync(new URL("../../example/modular/app/flow/dist/exposures.js.map", import.meta.url)),
  "build the modular example first: pnpm --filter @modular/container... build",
);
// Each is read once, for all the tests: they look at it, and change nothing.
const modular = await exampleOf("modular", "container/src/serve.ts");
const quickStart = await exampleOf("quick-start", "src/index.ts");
const examples = Object.entries({ modular, "quick-start": quickStart });

/** The line a node's location names must be the declaration the node is named after. */
async function declaredAt(node: GraphNode, name: string) {
  assert.ok(node.location, `${name} has a location`);
  const lines = (await readFile(node.location.file, "utf8")).split("\n");
  assert.match(lines[node.location.line - 1] ?? "", new RegExp(`\\b${name}\\b`));
  assert.equal(node.location.uri, `${pathToFileURL(node.location.file)}#L${node.location.line}`);
}

for (const [name, { graphs, container }] of examples) {
  test(`every relation that the analysis finds in the ${name} example is one that a plan may have`, () => {
    for (const graph of graphs) {
      const links = planContext(graph).linkIndex;
      assert.ok(links.length);
      assert.deepEqual(
        links.flatMap(({ node, relation, target }) =>
          relationRule(node.kind, relation, target.kind) ? [] : [`${node.kind} ${relation} ${target.kind}`],
        ),
        [],
      );
    }
  });

  test(`every identity that the graph gives a node of the ${name} example is read back by the codec`, () => {
    const forms = new Set<string>();
    for (const graph of graphs) {
      for (const [identity, node] of planContext(graph).byIdentity) {
        const parsed = parseIdentity(identity);
        assert.ok(parsed, `${node.kind} ${nodeName(node)} has an identity that is not read: ${identity}`);
        assert.equal(parsed.kind, node.kind, identity);
        if (parsed.name !== undefined && node.names.length) {
          assert.equal(parsed.name, nodeName(node), identity);
        }
        forms.add(parsed.form);
      }
    }
    assert.ok(forms.has("declared"), [...forms].join());
  });

  test(`the tRPC router of the ${name} example is in the input bay, bound to the exposures, and every knot is drawn`, () => {
    const { graph, drawn: application } = container;
    const data = blueprintData(graph, application);
    const router = graph.definitions.find((node) => node.location?.name === "trpcRouter")!;
    // The router binds the exposures that the application takes: the others that its packages declare are knots beside them.
    const exposures = graph.definitions.filter((node) => node.kind === "expose" && graph.inputs?.includes(node.id));

    assert.equal(data.infrastructure[`n${router.id}`]?.side, "input");
    assert.deepEqual(
      data.infrastructure[`n${router.id}`]?.bindings,
      exposures.map(({ id }) => `n${router.id}-n${id}`),
    );
    for (const { id } of exposures) {
      assert.equal(data.plugByPort[`n${id}`]?.root, `n${router.id}`);
    }
    // A knot is drawn in the architecture, below one of its roots, or in one of the layers.
    const drawn = new Set<string>();
    const inKnot = (id: string): void => {
      if (!drawn.has(id)) {
        drawn.add(id);
        data.N[id]!.children.forEach(inKnot);
      }
    };
    const inLayer = (ref: { id: string; children: (typeof ref)[]; members?: (typeof ref)[] }): void => {
      drawn.add(ref.id);
      [...ref.children, ...(ref.members ?? [])].forEach(inLayer);
    };
    [...data.rootLayout.columns.flat(), ...Object.keys(data.infrastructure)].forEach(inKnot);
    assert.ok(drawn.has(`n${router.id}`));
    Object.values(data.graphLayouts).forEach(({ roots }) => roots.forEach(inLayer));
    assert.deepEqual(
      graph.definitions.filter(({ id }) => !drawn.has(`n${id}`)).map(({ id }) => id),
      [],
    );
  });
}

test("modular nodes come from compiled workspace packages and resolve to their TypeScript declarations", async () => {
  const { root, container } = modular;
  const { definitions } = container.graph;
  const node = definitions.find((item) => item.names.includes("createRoleExposure"));
  assert.ok(node);
  assert.equal(node.location?.file, join(root, "app/flow/src/exposures.ts"));
  await declaredAt(node, "createRoleExposure");
  for (const name of ["unitOfWork", "readers", "writers"]) {
    const part = definitions.find((item) => item.location?.declaration === JSON.stringify(["[]", "storage", name]));
    assert.ok(part, `storage.${name} has its own location`);
    assert.equal(part.location?.file, join(root, "plugs/io/src/drizzle.ts"));
    await declaredAt(part, name);
  }
  const located = definitions.filter((item) => item.location);
  assert.ok(located.length > 0);
  for (const item of located) {
    assert.ok(!item.location!.file.endsWith(".js") && !item.location!.file.endsWith(".d.ts"), item.location!.file);
  }
});

test("the Modular startup App resolves workspace imports to source definitions", async () => {
  const { root, container } = modular;
  const named = (name: string) => container.graph.definitions.find((node) => node.names.includes(name));
  const exposure = named("createRoleExposure");
  assert.ok(exposure);
  assert.equal(exposure.kind, "expose");
  assert.equal(named("trpcRouter")?.dependencies.find((edge) => edge.name === "createRoleExposure")?.id, exposure.id);
  const { application } = await import("../../example/modular/container/src/application.ts");
  const runtime = await describeApplication(application);
  const running = (name: string) => runtime.definitions.find((node) => node.names.includes(name));
  const described = running("createRoleExposure");
  assert.equal(described?.kind, exposure.kind);
  assert.equal(described?.binding, "implementation");
  assert.equal(exposure.binding, "unknown");
  const database = named("database");
  assert.equal(database?.kind, running("database")?.kind);
  assert.equal(database?.location?.file, join(root, "plugs/io/src/database.ts"));
  const transaction = named("transaction");
  assert.equal(transaction?.dependencies.find((edge) => edge.name === "database")?.id, database?.id);
  assert.equal(
    running("transaction")?.dependencies.find((edge) => edge.name === "database")?.id,
    running("database")?.id,
  );
  assert.equal(transaction?.location?.file, join(root, "plugs/io/src/database.ts"));
});

test("the Quick Start startup App resolves local source definitions", async () => {
  const { root, container } = quickStart;
  const { graph } = container;
  const named = (name: string, kind?: string) =>
    graph.definitions.find((node) => node.names.includes(name) && (kind === undefined || node.kind === kind));
  const work = named("defaultUnitOfWork", "unit-of-work");
  const binding = named("unitOfWork", "plug");
  const handler = named("createRoleCommand", "command");
  assert.ok(work && binding && handler);
  assert.equal(handler.location?.file, join(root, "src/app/flow/commands.ts"));
  assert.equal(handler.location?.line, 9);
  assert.equal(handler.location?.declaration, JSON.stringify(["[]", "createRoleCommand"]));
  assert.equal(handler.dependencies.find((edge) => edge.name === "unitOfWork")?.id, work.id);
  assert.ok(binding.references.includes(work.id));
  assert.ok(binding.dependencies.find((edge) => edge.name === "transaction")?.id);
  assert.equal(work.binding, "unknown");
  const role = named("Role", "model");
  const log = named("Log", "model");
  const writer = named("saveRoleWriter", "writer");
  assert.ok(role && log && writer);
  assert.equal(writer.dependencies.find((edge) => edge.name === "model")?.id, role.id);
  const capability = named("versioning", "capability");
  assert.ok(capability);
  assert.ok(role.dependencies.some((edge) => edge.name === "capabilities" && edge.id === capability.id));
  const exposure = named("createRoleExposure");
  assert.ok(exposure);
  assert.equal(named("trpcRouter")?.dependencies.find((edge) => edge.name === "createRoleExposure")?.id, exposure.id);
  const { application } = await import("../../example/quick-start/src/container/application.ts");
  const runtime = await describeApplication(application);
  const described = runtime.definitions.find((node) => node.names.includes("createRoleExposure"));
  assert.equal(exposure.kind, described?.kind);
  assert.equal(described?.binding, "implementation");
  assert.equal(exposure.binding, "unknown");
  assert.equal(exposure.location?.file, join(root, "src/app/flow/exposures.ts"));
  await declaredAt(exposure, "createRoleExposure");
  const listener = named("roleChangedListener");
  const adapter = named("roleEvents");
  assert.ok(listener && adapter);
  assert.ok(adapter.references.includes(listener.id));
  assert.ok(
    compositionGroups(graph)
      .find((group) => group.kind === "listeners")
      ?.branches.find((branch) => branch.node.id === listener.id)
      ?.children.some((branch) => branch.node.id === adapter.id && branch.relation === "adapter"),
  );
});

test("the compositions of the Quick Start, `reader.compose` and `writer.compose`, are not the same knot", () => {
  const { graph, drawn } = quickStart.container;
  const compositions = graph.definitions.filter((item) => item.kind === "composition");
  const reader = compositions.find((item) => item.composition === "reader");
  const writer = compositions.find((item) => item.composition === "writer");
  assert.ok(reader && writer);
  const data = blueprintData(graph, drawn);
  assert.notEqual(data.N[`n${reader.id}`]?.identity, data.N[`n${writer.id}`]?.identity);
  // Every knot of the graph has an identity of its own, so that a comment is on one knot and is found on it again.
  const knots = Object.values(data.N).map((knot) => knot.identity);
  assert.equal(new Set(knots).size, knots.length, "an identity is shared");
});

test("in the Behavior of the Modular example Role and Log are one knot each, which a plan names by its identity, and no knot of the example is ambiguous", () => {
  const entry = { kind: "app", name: "application", file: "src/main.ts", line: 1 };
  assert.deepEqual(
    modular.graphs.flatMap((graph) =>
      Object.values(blueprintData(graph, entry).N).flatMap((knot) => (knot.ambiguous ? [knot.name] : [])),
    ),
    [],
  );

  const behavior = modular.targets.find(({ name }) => name === "behavior");
  assert.ok(behavior);
  const { graph } = behavior;
  for (const name of ["Role", "Log"]) {
    // The roots of a package share what they declare: a model that two operations use is one node, and one knot.
    const nodes = graphNodes(graph).filter(
      (node) => node.kind === "model" && (node.location?.name ?? node.names.join(", ")) === name,
    );
    assert.equal(nodes.length, 1, `${name} has one node`);
    const knots = Object.values(blueprintData(graph, entry).N).filter(
      (knot) => knot.type === "Model" && knot.name === name,
    );
    assert.equal(knots.length, 1, `${name} has one knot`);
    const identity = nodeIdentity(nodes[0]!, graph.root)!;
    const result = resolveIn(graph, [
      { action: "modify", kind: "model", name, description: "d", target: { identity } },
    ]);
    assert.ok("knots" in result, JSON.stringify(result));
    assert.equal(result.knots.length, 1);
    assert.equal(result.knots[0]?.target?.identity, identity);
  }
});
