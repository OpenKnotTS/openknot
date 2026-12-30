import { withApplicationGraphs } from "../src/application-graph.ts";
import { blueprintDiff } from "../src/blueprint-diff.ts";
import { nodeName, nodesByIdentity } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { planContext } from "../src/plan.ts";
import { texts } from "../src/texts/index.ts";
import { launchesOf, selectionsOf, firstContainer, applicationGraph } from "./fixtures/containers.ts";
import { bareWorkspace, files } from "./fixtures/discovery.ts";
import { packageManifest, packageUsing, staticTargets, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

const source = `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { command, expose, guard, listener, publisher } from "@openknot-ts/flow";
const policy = guard()({ run() { return true; } });
const outgoing = publisher<string>();
const handler = command()({ requirements: { outgoing }, run() { return 1; } });
const endpoint = expose({ guards: { access: policy }, handler });
const receiver = listener({ handler });
const transport = plug({ port: receiver, bind: () => ({}) });
const output = plug({ port: outgoing, bind: () => ({}) });
runApplication(defineApplication({ inputs: [endpoint, receiver], modules: [providePlugs([transport, output])] }));
`;

test("Blueprint compares the exact two source snapshots and reports introduced duplicate bindings and guard changes", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(
    join(after, "app.ts"),
    source
      .replace("return true", "return false")
      .replace(
        "runApplication(",
        "const second = plug({ port: outgoing, bind: () => ({}) });\nconst anotherInput = plug({ port: receiver, bind: () => ({}) });\nrunApplication(",
      )
      .replace("[transport, output]", "[transport, output, second, anotherInput]"),
  );
  const selected = await firstContainer(before);
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  assert.ok(report.changes.some(({ label, status }) => label === "second" && status === "added"));
  assert.ok(
    report.changes.some(({ label, details }) => label === "policy" && details.includes("guard implementation")),
  );
  assert.ok(report.flows.some(({ label }) => label === "endpoint"));
  assert.ok(report.flows.some(({ label }) => label === "receiver"));
  assert.equal(report.conflicts.length, 1);
  assert.match(report.conflicts[0]?.label ?? "", /Multiple selected plugs bind outgoing/);
  assert.ok(report.pending.some((entry) => entry.includes("Runtime")));
  const guard = report.guards.find(({ label }) => label === "policy");
  assert.equal(guard?.before?.line, 3);
  assert.equal(guard?.after?.line, 3);
  assert.match(guard?.after?.uri ?? "", /app\.ts#L3$/);
  assert.ok(guard?.before?.identity);
});

test("a change of the baseline marks the knot that its declaration is in the graph that is shown, whatever was added above it", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(
    join(after, "app.ts"),
    source
      .replace("guard, listener, publisher }", "guard, listener, publisher, query }")
      .replace(
        "const policy = guard()({ run() { return true; } });",
        "const ping = query()({ run() { return 1; } });\nconst health = expose({ handler: ping });\nconst policy = guard()({ run() { return false; } });",
      )
      .replace("inputs: [endpoint, receiver]", "inputs: [health, endpoint, receiver]"),
  );
  const selected = await firstContainer(before);
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  // The graph that is shown after the change is applied and refreshed: its IDs count the nodes in another order.
  const refreshed = (await applicationGraph(after, selected.applicationId)).structuredContent;
  assert.ok("descriptionGraph" in refreshed);
  // The launch was edited, which is no part of the name of its container: the refreshed Flow lists it as it did.
  const graph = await withApplicationGraphs(after, [], (targets) =>
    targets
      .find(({ id }) => id === selected.applicationId)!
      .containers()
      .find(({ id }) => id === selected.container)!
      .describe(),
  );
  const shown = nodesByIdentity(graph);
  const marked = (identity: string | undefined) => {
    const node = identity === undefined ? undefined : shown.get(identity);
    return node && nodeName(node);
  };
  assert.deepEqual(
    report.guards.map(({ label, before: place }) => [label, marked(place?.identity)]),
    [["policy", "policy"]],
  );
  assert.deepEqual(
    report.changes
      .filter(({ before: place }) => place)
      .map(({ label, before: place }) => [label, marked(place?.identity)]),
    // The App launch itself was edited, which is no part of its name: the shown graph has it, and it marks its knot.
    [
      ["app.ts · (module)", "app.ts · (module)"],
      ["policy", "policy"],
    ],
  );
});

test("the diff names every node that it observes by the identity that the Plan gives it in the same graph", async (t) => {
  const root = await temporaryWorkspace(t, "blueprint-identity-");
  await writeFile(join(root, "app.ts"), source);
  const selected = await firstContainer(root);
  const { judged } = await blueprintDiff(
    root,
    root,
    root,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
    (observed) => observed.nodes.flatMap(({ after }) => (after?.identity === undefined ? [] : [after.identity])),
  );
  const shown = (await applicationGraph(root, selected.applicationId)).structuredContent;
  assert.ok("descriptionGraph" in shown);
  const selectedGraph = await withApplicationGraphs(root, [], (targets) =>
    targets
      .find(({ id }) => id === selected.applicationId)!
      .containers()
      .find(({ id }) => id === selected.container)!
      .describe(),
  );
  const { byIdentity } = planContext(selectedGraph);
  assert.ok(judged.length > 0);
  assert.deepEqual(
    judged.filter((identity) => !byIdentity.has(identity)),
    [],
  );
});

test("Blueprint retains impacted flows for files with only implementation edits and reports a guard that nothing uses as a new node", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(join(after, "app.ts"), source.replace("return 1", "return 2"));
  await writeFile(
    join(after, "new-guard.ts"),
    'import { guard as check } from "@openknot-ts/flow";\nconst newPolicy = check()({ run() {} });\n',
  );
  const selected = await firstContainer(before);
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [
      { status: "M", path: "app.ts" },
      { status: "A", path: "new-guard.ts" },
    ],
    selected.container,
  );
  assert.deepEqual(
    report.changes.map(({ label, kind, status }) => [label, kind, status]),
    [["newPolicy", "guard", "added"]],
  );
  assert.ok(report.flows.some(({ label }) => label === "endpoint"));
  assert.deepEqual(report.conflicts, []);
  assert.deepEqual(report.guards, []);
});

test("a renamed target keeps graph identity and a removed input retains its baseline link", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(join(after, "moved.ts"), source.replace("inputs: [endpoint, receiver]", "inputs: [receiver]"));
  const selected = await firstContainer(before);
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "R", from: "app.ts", path: "moved.ts" }],
    selected.container,
  );
  assert.ok(report.changes.some(({ kind, status }) => kind === "app" && status === "modified"));
  // The exposure is no input of the moved App, and is still declared in the moved file: the node is the same one, in its new file.
  const removed = report.changes.find(({ label }) => label === "endpoint");
  assert.equal(removed?.status, "modified");
  assert.equal(removed?.before?.path, "app.ts");
  assert.equal(removed?.before?.line, 6);
  assert.ok(
    report.changes.some(
      ({ label, status, after }) => label === "receiver" && status === "modified" && after?.path === "moved.ts",
    ),
  );
});

test("a problem that only moved to another line is not reported as new, while a new one is", async (t) => {
  const unresolved = [
    'import { defineApplication, runApplication } from "@openknot-ts/wire";',
    'import { command, expose, reader } from "@openknot-ts/flow";',
    "const lookup = reader<(id: string) => Promise<string | null>>();",
    "const handler = command()({ requirements: { lookup }, run() { return 1; } });",
    "const endpoint = expose({ handler });",
    "runApplication(defineApplication({ inputs: [endpoint] }));",
    "",
  ].join("\n");
  const before = await temporaryWorkspace(t, "blueprint-base-");
  await writeFile(join(before, "app.ts"), unresolved);
  const selected = await firstContainer(before);
  assert.equal(selected.graph?.problems.length, 1);
  const compare = async (changed: string) => {
    const after = await temporaryWorkspace(t, "blueprint-preview-");
    await writeFile(join(after, "app.ts"), changed);
    return (
      await blueprintDiff(
        before,
        after,
        before,
        selected.applicationId,
        [{ status: "M", path: "app.ts" }],
        selected.container,
      )
    ).pending;
  };
  const generic = "Runtime behavior, data-dependent behavior, and project tests still need verification.";
  assert.deepEqual(await compare("// moved down\n" + unresolved), [generic]);
  const added = await compare(
    unresolved
      .replace("const endpoint", "const other = reader<() => string>();\nconst endpoint")
      .replace("{ lookup }", "{ lookup, other }"),
  );
  assert.equal(added.length, 2);
  assert.match(added[1]!, /app\.ts:5 \(reader<\(\) => string>\(\)\)/);
});

test("removing a guard that is not the last of identical attachments is one change at its own line", async (t) => {
  const exposures = [
    'import { defineApplication, runApplication } from "@openknot-ts/wire";',
    'import { command, expose, guard } from "@openknot-ts/flow";',
    "const access = guard()({ run() { return true; } });",
    "const handler = command()({ run() { return 1; } });",
    "export const readExposure = expose({",
    "  handler,",
    "  guards: { access },",
    "});",
    "",
    "export const writeExposure = expose({",
    "  handler,",
    "  guards: { access },",
    "});",
    "runApplication(defineApplication({ inputs: [readExposure, writeExposure] }));",
    "",
  ].join("\n");
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), exposures);
  await writeFile(
    join(after, "app.ts"),
    exposures.replace("  handler,\n  guards: { access },\n});\n\n", "  handler,\n});\n\n"),
  );
  const selected = await firstContainer(before);
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  assert.deepEqual(
    report.guards.map(({ id, label, description, before, after }) => [
      id,
      label,
      description,
      before?.line,
      after?.line,
    ]),
    [["guard-1", "readExposure · access", "Guard attachment changed", 7, undefined]],
  );
  assert.ok(report.guards[0]?.before?.identity);
  assert.match(report.guards[0]?.before?.uri ?? "", /app\.ts#L7$/);
});

const guarded = (guards: string, body = "success()") => `import { success } from "@openknot-ts/behavior";
import { command, expose, guard } from "@openknot-ts/flow";
export const adminOnly = guard()({ run() { return ${body}; } });
const handler = command()({ run() { return success(1); } });
export const deleteEverything = expose({
  handler,${guards}
});
`;
const container = (from: string, input: string) =>
  `import { defineApplication, runApplication } from "@openknot-ts/wire";\nimport { ${input} } from "${from}";\nrunApplication(defineApplication({ inputs: [${input}] }));\n`;

test("guard changes cover every target that depends on a changed file, once each", async (t) => {
  const files = {
    "a.ts": `import { success } from "@openknot-ts/behavior";
import { command, expose, guard } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
const access = guard()({ run() { return success(); } });
const handler = command()({ run() { return success(1); } });
const readExposure = expose({ handler, guards: { access } });
runApplication(defineApplication({ inputs: [readExposure] }));
`,
    "shared.ts": guarded("\n  guards: { adminOnly },"),
    "b.ts": container("./shared.ts", "deleteEverything"),
    "c.ts": container("./shared.ts", "deleteEverything"),
  };
  const patched = {
    "remove the attachment": guarded(""),
    "edit the guard": guarded("\n  guards: { adminOnly },", "success(2)"),
  };
  for (const [name, edited] of Object.entries(patched)) {
    const before = await temporaryWorkspace(t, "blueprint-base-");
    const after = await temporaryWorkspace(t, "blueprint-preview-");
    for (const [file, text] of Object.entries(files)) {
      await writeFile(join(before, file), text);
      const withoutInput = name === "remove the attachment" && file === "b.ts";
      await writeFile(
        join(after, file),
        file === "shared.ts" ? edited : withoutInput ? text.replace("[deleteEverything]", "[]") : text,
      );
    }
    const applications = await launchesOf(before);
    const selected = applications.find(({ file }) => file === "a.ts")!;
    const selectedB = applications.find(({ file }) => file === "b.ts")!;
    assert.ok(selected && selectedB, name);
    const changed = [{ status: "M", path: "shared.ts" }];
    if (name === "remove the attachment") {
      changed.push({ status: "M", path: "b.ts" });
    }
    const report = await blueprintDiff(before, after, before, selected.applicationId, changed, selected.container);
    assert.deepEqual(
      report.changes.map(({ label }) => label),
      [name === "edit the guard" ? "adminOnly" : "deleteEverything"],
      name,
    );
    const control = await blueprintDiff(before, after, before, selectedB.applicationId, changed, selectedB.container);
    assert.equal(report.guards.length, 1, name);
    assert.deepEqual(report.guards, control.guards, name);
    assert.match(report.guards[0]!.description, name === "edit the guard" ? /definition/ : /attachment/);
  }
});

test("a guard that loses its last use stays in the graph and is not a definition change", async (t) => {
  const exposures = [
    'import { defineApplication, runApplication } from "@openknot-ts/wire";',
    'import { command, expose, guard } from "@openknot-ts/flow";',
    "",
    "const access = guard()({ run() { return true; } });",
    "const handler = command()({ run() { return 1; } });",
    "export const readExposure = expose({",
    "  handler,",
    "  guards: { access },",
    "});",
    "export const writeExposure = expose({",
    "  handler,",
    "  guards: { access },",
    "});",
    "runApplication(defineApplication({ inputs: [readExposure, writeExposure] }));",
    "",
  ].join("\n");
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), exposures);
  await writeFile(join(after, "app.ts"), exposures.replaceAll("  handler,\n  guards: { access },\n", "  handler,\n"));
  const selected = await firstContainer(before);
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  // The guard stays in the graph, and what changes of it is that nothing wires it any more: it is no change of its definition.
  assert.deepEqual(
    report.changes.filter(({ label }) => label === "access").map(({ status, details }) => [status, details]),
    [["modified", [texts.diff.unwired]]],
  );
  assert.deepEqual(
    report.guards.map(({ label, description, before }) => [label, description, before?.line]),
    [
      ["readExposure · access", "Guard attachment changed", 8],
      ["writeExposure · access", "Guard attachment changed", 12],
    ],
  );
});

test("what an installed package declares is the same node in the two snapshots, which are linked to the installation of the workspace", async (t) => {
  const installed = await temporaryWorkspace(t, "blueprint-installed-");
  const store = "node_modules/.pnpm/policies@1.0.0/node_modules/policies";
  await files(installed, {
    [`${store}/package.json`]: JSON.stringify({ name: "policies", version: "1.0.0", exports: "./index.ts" }),
    [`${store}/index.ts`]: `import { guard } from "@openknot-ts/flow";
export const packaged = guard()({ run() { return true; } });
export const made = () => guard()({ run() { return true; } });
`,
  });
  const [before, after] = await Promise.all(
    ["blueprint-base-", "blueprint-preview-"].map(async (name) => {
      const root = await temporaryWorkspace(t, name);
      await symlink(join(installed, store), join(root, "node_modules/policies"));
      await writeFile(
        join(root, "app.ts"),
        source
          .replace("const policy", 'import { made, packaged } from "policies";\nconst policy')
          .replace("access: policy", "access: policy, packaged, made: made()"),
      );
      return root;
    }),
  );
  const selected = await firstContainer(before!);
  assert.ok(selected.graph!.definitions.some(({ location }) => location?.file.startsWith(installed)));
  const report = await blueprintDiff(
    before!,
    after!,
    installed,
    selected.applicationId,
    [{ status: "M", path: "pnpm-lock.yaml" }],
    selected.container,
  );
  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.guards, []);
});

for (const config of ["tsconfig.json", "settings/aliases.json", "lib/package.json"]) {
  test(`a change to ${config} reports guard attachments in selected and other targets`, async (t) => {
    const before = await temporaryWorkspace(t, "blueprint-base-");
    const after = await temporaryWorkspace(t, "blueprint-preview-");
    const specifier = config === "lib/package.json" ? "policies/access" : "@policies/access";
    const endpoint = `import { command, expose } from "@openknot-ts/flow";
import { adminOnly } from "${specifier}";
const handler = command()({ run() { return 1; } });
export const endpoint = expose({ handler, guards: { access: adminOnly } });
`;
    const guard =
      'import { guard } from "@openknot-ts/flow";\nexport const adminOnly = guard()({ run() { return false; } });\n';
    for (const [root, policy] of [
      [before, "strict"],
      [after, "open"],
    ] as const) {
      const tsconfig = join(root, "tsconfig.json");
      const options = JSON.parse(await readFile(tsconfig, "utf8"));
      for (const folder of ["lib", "settings"]) {
        await mkdir(join(root, folder));
      }
      if (config === "lib/package.json") {
        await symlink(join(root, "lib"), join(root, "node_modules/policies"));
        // The workspace uses the package, as its manifest says: what the package declares is the workspace's.
        await writeFile(join(root, "package.json"), packageUsing("workspace", "policies"));
        await writeFile(
          join(root, config),
          JSON.stringify({
            name: "policies",
            exports: { "./access": `./${policy}.ts` },
          }),
        );
      } else {
        const paths = { "@policies/*": [`./lib/${policy}.ts`] };
        if (config === "tsconfig.json") {
          options.compilerOptions.paths = paths;
        } else {
          options.extends = [options.extends, "./settings/aliases.json"];
          await writeFile(
            join(root, config),
            JSON.stringify({
              compilerOptions: {
                paths: { "@policies/*": [`../lib/${policy}.ts`] },
              },
            }),
          );
        }
        await writeFile(tsconfig, JSON.stringify(options));
      }
      await writeFile(join(root, "lib/strict.ts"), guard);
      await writeFile(join(root, "lib/open.ts"), guard);
      await writeFile(join(root, "main.ts"), container("./one.ts", "endpoint"));
      await writeFile(join(root, "other.ts"), container("./two.ts", "endpoint"));
      await writeFile(join(root, "shared.ts"), container("./one.ts", "endpoint"));
      await writeFile(join(root, "one.ts"), endpoint);
      await writeFile(join(root, "two.ts"), endpoint);
    }
    const selected = (await launchesOf(before)).find(({ file }) => file === "main.ts")!;
    const report = await blueprintDiff(
      before,
      after,
      before,
      selected.applicationId,
      [{ status: "M", path: config }],
      selected.container,
    );
    // Both guards are declared before and after: the configuration only changes which one the exposures take, which is which one
    // the target wires.
    assert.deepEqual(
      report.changes
        .filter(({ kind }) => kind === "guard")
        .map(({ status, details, before, after }) => [status, details, (before ?? after)?.path]),
      [
        ["modified", [texts.diff.unwired], "lib/strict.ts"],
        ["modified", [texts.diff.wired], "lib/open.ts"],
      ],
    );
    assert.deepEqual(
      report.guards.map(({ label, description, before, after }) => [
        label,
        description,
        before?.path,
        before?.line,
        after?.path,
        after?.line,
      ]),
      [
        ["endpoint · access", "Guard attachment changed", "one.ts", 4, "one.ts", 4],
        ["endpoint · access", "Guard attachment changed", "two.ts", 4, "two.ts", 4],
      ],
    );
  });
}

test("renaming a guarded App preserves its guard and attachment, and a real edit retains both source links", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(join(after, "moved.ts"), source);
  const selected = (await launchesOf(before))[0]!;
  const paths = [{ status: "R", from: "app.ts", path: "moved.ts" }];
  const unchanged = await blueprintDiff(before, after, before, selected.applicationId, paths, selected.container);
  assert.deepEqual(unchanged.guards, []);

  await writeFile(join(after, "moved.ts"), source.replace("return true", "return false"));
  const edited = await blueprintDiff(before, after, before, selected.applicationId, paths, selected.container);
  assert.deepEqual(
    edited.guards.map(({ label, before, after }) => [label, before?.path, before?.line, after?.path, after?.line]),
    [["policy", "app.ts", 3, "moved.ts", 3]],
  );
});

test("renaming a file that calls a factory keeps every node and guard attachment", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const content = `${flowHeader}const adminCmd = command()({ run() { return 1; } });
const usersCmd = command()({ run() { return 2; } });
const secured = (handler: typeof adminCmd, allow: boolean) => expose({ handler, guards: { access: guard()({ run() { return allow; } }) } });
runApplication(defineApplication({ inputs: [secured(adminCmd, false), secured(usersCmd, true)] }));
`;
  await writeFile(join(before, "main.ts"), content);
  await writeFile(join(after, "server.ts"), content);
  const targets = await selectionsOf(before);
  assert.ok(targets.some(({ container }) => container !== undefined));
  for (const { applicationId, container } of targets) {
    const report = await blueprintDiff(
      before,
      after,
      before,
      applicationId,
      [{ status: "R", from: "main.ts", path: "server.ts" }],
      container,
    );
    // A moved file is the only difference: nothing is deleted or added, and no guard needs approval. A container that no
    // application names is named by its file, so it is the one knot that says that it was renamed too.
    for (const { status, kind, details } of report.changes) {
      assert.deepEqual([status, details], ["modified", kind === "app" ? ["name", "file"] : ["file"]], applicationId);
    }
    assert.deepEqual(report.guards, [], applicationId);
  }
});

test("a launch inserted above the selected one preserves its inline guard and detects a genuinely new attachment", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const header = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const handler = command()({ run() { return 1; } });
const access = guard()({ run() { return false; } });
`;
  // Each launch is named by its application, so what is added above it leaves the container as it was.
  const existing = `const existing = defineApplication({ inputs: [expose({ handler, guards: { access: guard()({ run() { return true; } }) } })] });
runApplication(existing);\n`;
  await writeFile(join(before, "main.ts"), header + existing);
  const selected = (await launchesOf(before)).find(({ name }) => name === "existing · (module)")!;
  const paths = [{ status: "M", path: "main.ts" }];
  const compare = async (guards: string) => {
    await writeFile(
      join(after, "main.ts"),
      header +
        `const inserted = defineApplication({ inputs: [expose({ handler${guards} })] });\nrunApplication(inserted);\n` +
        existing,
    );
    return blueprintDiff(before, after, before, selected.applicationId, paths, selected.container);
  };
  const noGuard = await compare("");
  assert.deepEqual(noGuard.changes, []);
  assert.deepEqual(noGuard.guards, []);
  const guarded = await compare(", guards: { access }");
  assert.deepEqual(guarded.changes, []);
  assert.deepEqual(
    guarded.guards.map(({ description, before, after }) => [description, before?.line, after?.line]),
    [["Guard attachment changed", undefined, 5]],
  );
});

test("renaming the binding of a launch makes another container: the baseline one has no counterpart in the preview", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const app = (name: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler, guards: { access } });
export const ${name} = runApplication(defineApplication({ inputs: [endpoint] }));
`;
  await writeFile(join(before, "app.ts"), app("server"));
  await writeFile(join(after, "app.ts"), app("app"));
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  assert.ok(report.pending.includes(texts.diff.noProposedTarget));
  assert.ok(report.changes.every(({ status }) => status === "deleted"));
});

test("renaming the function around an inline expose raises no guard approval on any target", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const main = (name: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const a = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
function ${name}() { runApplication(defineApplication({ inputs: [expose({ handler, guards: { a } })] })); }
${name}();
`;
  await writeFile(join(before, "main.ts"), main("first"));
  await writeFile(join(after, "main.ts"), main("boot"));
  const targets = await selectionsOf(before);
  assert.ok(targets.some(({ applicationId }) => applicationId.startsWith("static:package:")));
  for (const { applicationId, container } of targets) {
    const report = await blueprintDiff(
      before,
      after,
      before,
      applicationId,
      [{ status: "M", path: "main.ts" }],
      container,
    );
    assert.deepEqual(report.changes, [], container ?? applicationId);
    assert.deepEqual(report.guards, [], container ?? applicationId);
  }
});

test("a launch that starts another application under its own binding is not paired with another launch", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const header = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const usersApp = defineApplication({ inputs: [expose({ handler })] });
const adminApp = defineApplication({ inputs: [expose({ handler, guards: { access } })] });
`;
  await writeFile(
    join(before, "app.ts"),
    `${header}export const users = runApplication(usersApp);\nexport const admin = runApplication(adminApp);\n`,
  );
  await writeFile(join(after, "app.ts"), `${header}export const admin = runApplication(usersApp);\n`);
  const admin = (await launchesOf(before)).find(({ launch }) => launch?.anchor === "admin")!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    admin.applicationId,
    [{ status: "M", path: "app.ts" }],
    admin.container,
  );
  assert.ok(report.pending.includes(texts.diff.noProposedTarget));
  assert.ok(report.changes.some(({ status }) => status === "deleted"));
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [[`${texts.graph.unnamed("expose")} · access`, "Guard attachment changed"]],
  );
});

const twin = (comment: string) => `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
${comment}const a = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
function users() { runApplication(defineApplication({ inputs: [expose({ handler, guards: { a } })] })); }
function admins() { runApplication(defineApplication({ inputs: [expose({ handler, guards: { a } })] })); }
users();
admins();
`;

test("a comment above a guard raises no approval for identical inline launches in different functions", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "main.ts"), twin(""));
  await writeFile(join(after, "main.ts"), twin("// only a comment\n"));
  const targets = await selectionsOf(before);
  assert.equal(targets.filter(({ container }) => container !== undefined).length, 2);
  assert.ok(targets.some(({ applicationId }) => applicationId.startsWith("static:package:")));
  for (const { applicationId, container } of targets) {
    const report = await blueprintDiff(
      before,
      after,
      before,
      applicationId,
      [{ status: "M", path: "main.ts" }],
      container,
    );
    assert.deepEqual(report.changes, [], container ?? applicationId);
    assert.deepEqual(report.guards, [], container ?? applicationId);
  }
});

test("a factory called from identical inline launches in different functions keeps a stable instance", async (t) => {
  const root = await temporaryWorkspace(t, "blueprint-base-");
  await writeFile(
    join(root, "main.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
function make() { const handler = command()({ run() { return 1; } }); return handler; }
function users() { runApplication(defineApplication({ inputs: [expose({ handler: make() })] })); }
function admins() { runApplication(defineApplication({ inputs: [expose({ handler: make() })] })); }
users();
admins();
`,
  );
  // What the nodes of a function make is the launch's own: no Flow lists it, so the launches are read where they are discovered.
  const apps = (await staticTargets(root)).filter(({ application }) => application.kind === "app");
  assert.equal(apps.length, 2);
  const instances = [];
  for (const { graph } of apps) {
    const handler = graph.definitions.find(({ names }) => names.includes("handler"));
    assert.equal(typeof handler?.instance, "string");
    instances.push(handler!.instance);
  }
  assert.notEqual(instances[0], instances[1]);
});

const flowHeader = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
`;
const inlineApp = "runApplication(defineApplication({ inputs: [expose({ handler, guards: { a } })] }));";

/** Every target of `before` compares with `after` as unchanged, with no guard needing approval. */
async function assertUnchanged(t: TestContext, before: string, after: string) {
  const [old, fresh] = await Promise.all([
    temporaryWorkspace(t, "blueprint-base-"),
    temporaryWorkspace(t, "blueprint-preview-"),
  ]);
  await writeFile(join(old, "main.ts"), before);
  await writeFile(join(fresh, "main.ts"), after);
  const targets = await selectionsOf(old);
  assert.ok(targets.length > 1);
  for (const { applicationId, container } of targets) {
    const report = await blueprintDiff(old, fresh, old, applicationId, [{ status: "M", path: "main.ts" }], container);
    assert.deepEqual(report.changes, [], container ?? applicationId);
    assert.deepEqual(report.guards, [], container ?? applicationId);
    assert.ok(!report.pending.some((entry) => entry.includes("could not be resolved")), container ?? applicationId);
  }
}

const withGuard = (comment: string) => `${flowHeader}${comment}const a = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
`;

for (const [scenario, launch] of [
  ["an if block", `if (process.env.START !== "0") { ${inlineApp} }`],
  ["an unnamed function", `(() => { ${inlineApp} })();`],
] as const) {
  test(`a comment above a guard raises no approval for a launch in ${scenario}`, async (t) => {
    await assertUnchanged(t, withGuard("") + launch, withGuard("// only a comment\n") + launch);
  });
}

test("renaming the function around a declaration raises no approval", async (t) => {
  const source = (name: string) =>
    `${withGuard("")}function ${name}() { const e = expose({ handler, guards: { a } }); runApplication(defineApplication({ inputs: [e] })); }\n${name}();\n`;
  await assertUnchanged(t, source("boot"), source("start"));
});

test("a comment above the guard raises no approval for identical launches under different declarations", async (t) => {
  const launches = `export const users = ${inlineApp}\nexport const admins = ${inlineApp}\n`;
  await assertUnchanged(t, withGuard("") + launches, withGuard("// only a comment\n") + launches);
});

test("a comment above the guard raises no approval for identical exposures in one scope", async (t) => {
  const twins = (comment: string) =>
    `${withGuard(comment)}runApplication(defineApplication({ inputs: [expose({ handler, guards: { a } }), expose({ handler, guards: { a } })] }));\n`;
  await assertUnchanged(t, twins(""), twins("// only a comment\n"));
});

test("renaming one of two functions with identical launches raises no approval", async (t) => {
  const functions = (first: string) =>
    `${withGuard("")}function ${first}() { ${inlineApp} }\nfunction admins() { ${inlineApp} }\n${first}();\nadmins();\n`;
  await assertUnchanged(t, functions("users"), functions("people"));
});

const adminLaunches = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
const usersCmd = command()({ run() { return 1; } });
const adminCmd = command()({ run() { return 2; } });
const adminOnly = guard()({ run() { return false; } });
const usersApp = defineApplication({ inputs: [expose({ handler: usersCmd })] });
const adminApp = defineApplication({ inputs: [expose({ handler: adminCmd, guards: { adminOnly } })] });
const auditApp = defineApplication({ inputs: [] });
`;

test("the comparison pairs the container that was selected with its launch in the preview, whatever was added above it", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "main.ts"), `${adminLaunches}runApplication(usersApp);\nrunApplication(adminApp);\n`);
  const selected = (await launchesOf(before)).find(({ name }) => name === "adminApp · (module)")!;
  // The patch adds a launch above admin, which moves it from the second ID to the third, and changes the guard.
  const launches = `${adminLaunches}runApplication(auditApp);\nrunApplication(usersApp);\nrunApplication(adminApp);\n`;
  await writeFile(join(after, "main.ts"), launches.replace("return false", "return true"));
  const paths = [{ status: "M", path: "main.ts" }];
  // Both launches are of one package, which declares the guard: it is a node of each, and the edit is a change of each. What tells
  // them apart is what each wires: the admin command is wired by the container that is selected.
  const report = await blueprintDiff(before, after, before, selected.applicationId, paths, selected.container);
  assert.deepEqual(
    report.flows.map(({ label }) => label),
    ["unnamed expose", "adminCmd"],
  );
  assert.deepEqual(
    report.changes.map(({ label, details }) => [label, details.includes("guard implementation")]),
    [["adminOnly", true]],
  );
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["adminOnly", "Guard definition changed"]],
  );
  // A revision compares a new snapshot with the same selection and finds the same launch.
  await writeFile(join(after, "main.ts"), launches.replace("return false", "return 3 > 2"));
  const revised = await blueprintDiff(before, after, before, selected.applicationId, paths, selected.container);
  assert.deepEqual(
    revised.changes.map(({ label }) => label),
    ["adminOnly"],
  );
});

test("a container that the baseline does not list is refused", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const selected = (
    await launchesOf(
      await writeSource(
        t,
        `${adminLaunches}runApplication(auditApp);\nrunApplication(usersApp);\nrunApplication(adminApp);\n`,
      ),
    )
  ).find(({ name }) => name === "adminApp · (module)")!;
  const launches = `${adminLaunches}runApplication(auditApp);\nrunApplication(usersApp);\n`;
  await writeFile(join(before, "main.ts"), launches);
  await writeFile(join(after, "main.ts"), launches);
  const paths = [{ status: "M", path: "main.ts" }];
  await assert.rejects(
    blueprintDiff(before, after, before, selected.applicationId, paths, selected.container),
    new RegExp(texts.server.unknownContainer.replaceAll(".", "\\.")),
  );
});

test("a selection names a Flow or a Behavior: a launch is no target of it, and a Behavior has no container", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  for (const root of [before, after]) {
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "lib/package.json"), packageManifest({ name: "lib" }));
    await writeFile(
      join(root, "lib/model.ts"),
      'import { model } from "@openknot-ts/behavior";\nexport const Loose = model()({});\n',
    );
    await writeFile(join(root, "app.ts"), source);
  }
  const paths = [{ status: "M", path: "app.ts" }];
  const launch = (await launchesOf(before))[0]!;
  await assert.rejects(
    blueprintDiff(before, after, before, launch.container!, paths),
    /does not exist in the captured baseline/,
  );
  const unknown = new RegExp(texts.server.unknownContainer.replaceAll(".", "\\."));
  const behavior = "static:package:lib/package.json:module";
  await assert.rejects(blueprintDiff(before, after, before, behavior, paths, launch.container), unknown);
  await assert.rejects(
    blueprintDiff(before, after, before, launch.applicationId, paths, "static:app:app.ts:nowhere:1"),
    unknown,
  );
  // A target that the baseline lacks is told as that, whether or not a container is named with it.
  await assert.rejects(
    blueprintDiff(before, after, before, "static:package:gone/package.json:module", paths, launch.container),
    /does not exist in the captured baseline/,
  );
});

test("two identical launches under one anchor are both paired whichever of them a Plan edits", async (t) => {
  const header = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const first = expose({ handler: command()({ run() { return 1; } }) });
const second = expose({ handler: command()({ run() { return 2; } }) });
`;
  const launches = (edited?: number) =>
    [0, 1]
      .map((at) => `runApplication(defineApplication({ inputs: [${at === edited ? "first, second" : "first"}] }));\n`)
      .join("");
  const before = await temporaryWorkspace(t, "blueprint-base-");
  await writeFile(join(before, "main.ts"), `${header}${launches()}`);
  const twins = await launchesOf(before);
  assert.equal(twins.length, 2);
  assert.notEqual(twins[0]!.container, twins[1]!.container);
  const paths = [{ status: "M", path: "main.ts" }];
  for (const edited of [0, 1]) {
    const after = await temporaryWorkspace(t, "blueprint-preview-");
    await writeFile(join(after, "main.ts"), `${header}${launches(edited)}`);
    const reports = await Promise.all(
      twins.map((twin) => blueprintDiff(before, after, before, twin.applicationId, paths, twin.container)),
    );
    // The launch that was not edited is as it was, and the one that was takes the node that the Plan wires into it.
    reports.forEach((report, at) => {
      assert.deepEqual(
        report.changes.some(({ label }) => label === "second"),
        at === edited,
        `launch ${at}, edited ${edited}`,
      );
      assert.ok(!report.pending.includes(texts.diff.noProposedTarget), `launch ${at}, edited ${edited}`);
      assert.deepEqual(report.guards, []);
    });
  }
});

test("a package target that is gone from the baseline is not compared as another one", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  for (const root of [before, after]) {
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "lib/package.json"), packageManifest({ name: "lib" }));
    await writeFile(
      join(root, "lib/ports.ts"),
      'import { expose } from "@openknot-ts/flow"; export const endpoint = expose({});',
    );
  }
  // A saved selection of a package that the baseline does not have is told by an existing message, and nothing else.
  await assert.rejects(
    blueprintDiff(before, after, before, "static:package:gone/package.json:module", [
      { status: "M", path: "lib/ports.ts" },
    ]),
    new RegExp(texts.diff.noBaselineTarget),
  );
});

test("a package that gains its first Flow root is the same target in the proposed snapshot, and its change is the new node", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const behavior = 'import { operation } from "@openknot-ts/behavior"; export const ping = operation({});\n';
  const flow = 'import { query } from "@openknot-ts/flow"; export const read = query()({ run() { return 1; } });\n';
  for (const [root, text] of [
    [before, behavior],
    [after, behavior + flow],
  ] as const) {
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "lib/package.json"), packageManifest({ name: "lib" }));
    await writeFile(join(root, "lib/ports.ts"), text);
  }
  const listed = (await applicationGraph(before)).structuredContent.applications;
  const selected = listed.find(({ file }) => file === "lib/package.json")!;
  assert.equal(selected.kind, "behavior");
  const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: "lib/ports.ts" }]);
  assert.deepEqual(
    report.changes.map(({ label, status }) => [label, status]),
    // A Flow has the Unit of Work that it runs in, which a Behavior has no use for.
    [
      ["read", "added"],
      ["defaultUnitOfWork", "added"],
    ],
  );
  assert.ok(!report.pending.includes(texts.diff.noProposedTarget));
  // The target is the same one for what it is made of afterwards, whichever kind that makes it.
  const proposed = (await applicationGraph(after, selected.id)).structuredContent;
  assert.ok("selectedApplicationId" in proposed);
  assert.equal(proposed.selectedApplicationId, selected.id);
  assert.equal(proposed.applications.find(({ id }) => id === selected.id)?.kind, "flow");
});

const guardedPackage = (guards: string) => `import { command, expose, guard } from "@openknot-ts/flow";
export const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
export const endpoint = expose({ handler${guards} });
`;

test("a change to a file that nothing imports is a change to the target that is its package", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  for (const [root, guards] of [
    [before, ", guards: { access }"],
    [after, ""],
  ] as const) {
    await mkdir(join(root, "lib"));
    await mkdir(join(root, "other"));
    await writeFile(join(root, "lib/package.json"), packageManifest({ name: "lib" }));
    await writeFile(join(root, "lib/guarded.ts"), guardedPackage(guards));
    await writeFile(join(root, "other/package.json"), packageManifest({ name: "other" }));
    await writeFile(
      join(root, "other/main.ts"),
      'import { expose } from "@openknot-ts/flow"; export const another = expose({});',
    );
  }
  const report = await blueprintDiff(before, after, before, "static:package:other/package.json:module", [
    { status: "M", path: "lib/guarded.ts" },
  ]);
  // The package of the file is a target that the file changes, though nothing imports the file and the target shown is another.
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["endpoint · access", "Guard attachment changed"]],
  );
});

test("a change to a file of a package that has no manifest is a change to the target that is its folder", async (t) => {
  const before = await bareWorkspace(t, "blueprint-base-");
  const after = await bareWorkspace(t, "blueprint-preview-");
  for (const [root, guards] of [
    [before, ", guards: { access }"],
    [after, ""],
  ] as const) {
    await mkdir(join(root, "other"));
    await writeFile(join(root, "guarded.ts"), guardedPackage(guards));
    await writeFile(join(root, "other/package.json"), packageManifest({ name: "other" }));
    await writeFile(
      join(root, "other/main.ts"),
      'import { expose } from "@openknot-ts/flow"; export const another = expose({});',
    );
  }
  const report = await blueprintDiff(before, after, before, "static:package:other/package.json:module", [
    { status: "M", path: "guarded.ts" },
  ]);
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["endpoint · access", "Guard attachment changed"]],
  );
});

test("a file that a patch adds to a folder that has no manifest makes the target that is the folder", async (t) => {
  const before = await bareWorkspace(t, "blueprint-base-");
  const after = await bareWorkspace(t, "blueprint-preview-");
  for (const root of [before, after]) {
    await mkdir(join(root, "other"));
    await writeFile(join(root, "other/package.json"), packageManifest({ name: "other" }));
    await writeFile(
      join(root, "other/main.ts"),
      'import { expose } from "@openknot-ts/flow"; export const another = expose({});',
    );
  }
  await writeFile(join(after, "guarded.ts"), guardedPackage(", guards: { access }"));
  const report = await blueprintDiff(before, after, before, "static:package:other/package.json:module", [
    { status: "A", path: "guarded.ts" },
  ]);
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["endpoint · access", "Guard attachment changed"]],
  );
});

/** A workspace with a package that guards an exposure, a package that is no part of it, and a composition of the exposure. */
async function guardedWorkspace(t: TestContext, { composition, guards }: { composition: boolean; guards: boolean }) {
  const root = await temporaryWorkspace(t, "blueprint-guarded-");
  await mkdir(join(root, "lib"));
  await mkdir(join(root, "other"));
  await mkdir(join(root, "app"));
  await writeFile(join(root, "lib/package.json"), packageManifest({ name: "lib" }));
  await writeFile(join(root, "lib/guarded.ts"), guardedPackage(guards ? ", guards: { access }" : ""));
  await writeFile(join(root, "other/package.json"), packageManifest({ name: "other" }));
  await writeFile(
    join(root, "other/main.ts"),
    'import { expose } from "@openknot-ts/flow"; export const another = expose({});',
  );
  await writeFile(join(root, "app/package.json"), packageUsing("app", "lib"));
  if (composition) {
    await writeFile(
      join(root, "app/c.ts"),
      'import { provideFlow } from "@openknot-ts/flow/wire"; import { endpoint } from "../lib/guarded.ts"; export const composed = provideFlow([endpoint]);',
    );
  }
  return root;
}

for (const [change, from, to] of [
  ["added", false, true],
  ["removed", true, false],
] as const) {
  for (const selected of ["lib", "other", "app"]) {
    test(`a guard that is attached as it was is no change when a composition of it is ${change} and the ${selected} target is shown`, async (t) => {
      const before = await guardedWorkspace(t, { composition: from, guards: true });
      const after = await guardedWorkspace(t, { composition: to, guards: true });
      const id =
        selected === "app" ? "static:flow:app/c.ts:composed:1" : `static:package:${selected}/package.json:module`;
      // The target that is shown is the one that the snapshot of the baseline has.
      const shown = selected === "app" && !from ? "static:package:lib/package.json:module" : id;
      const report = await blueprintDiff(before, after, before, shown, [{ status: to ? "A" : "D", path: "app/c.ts" }]);
      assert.deepEqual(report.guards, []);
    });
  }
}

test("a guard that a patch really changes is reported once, while a composition of it is added", async (t) => {
  const before = await guardedWorkspace(t, { composition: false, guards: true });
  const after = await guardedWorkspace(t, { composition: true, guards: false });
  const report = await blueprintDiff(before, after, before, "static:package:other/package.json:module", [
    { status: "A", path: "app/c.ts" },
    { status: "M", path: "lib/guarded.ts" },
  ]);
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["endpoint · access", "Guard attachment changed"]],
  );
});

/** A package with two exposures and a composition that provides the ones that are listed: it holds both whichever it provides. */
async function composedWorkspace(t: TestContext, provided: string[]) {
  const root = await temporaryWorkspace(t, "blueprint-composed-");
  await writeFile(
    join(root, "main.ts"),
    [
      'import { expose } from "@openknot-ts/flow";',
      'import { provideFlow } from "@openknot-ts/flow/wire";',
      "export const first = expose({});",
      "export const second = expose({});",
      `export const composed = provideFlow([${provided.join(", ")}]);`,
      "",
    ].join("\n"),
  );
  return root;
}

for (const [provided, dropped, change] of [
  [["first", "second"], ["first"], texts.diff.unwired],
  [["first"], ["first", "second"], texts.diff.wired],
] as const) {
  test(`a node that a composition no longer provides is a change of the node, and one that it now provides is too (${change})`, async (t) => {
    const before = await composedWorkspace(t, [...provided]);
    const after = await composedWorkspace(t, [...dropped]);
    const target = (await applicationGraph(before)).structuredContent.applications.find(({ id }) =>
      id.startsWith("static:flow:main.ts:composed"),
    )!;
    const report = await blueprintDiff(before, after, before, target.id, [{ status: "M", path: "main.ts" }]);
    // Both nodes are declared on both sides: what changes is whether the composition wires the one that is not provided.
    assert.deepEqual(
      report.changes.map(({ label, status, details }) => [label, status, details]),
      [["second", "modified", [change]]],
    );
  });
}

async function writeSource(t: TestContext, source: string) {
  const root = await temporaryWorkspace(t, "blueprint-selected-");
  await writeFile(join(root, "main.ts"), source);
  return root;
}

test("a guard that a factory argument changes needs approval at every call that passes it", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const source = (admin: boolean, users: boolean) => `${flowHeader}
const adminCmd = command()({ run() { return 1; } });
const usersCmd = command()({ run() { return 2; } });
const secured = (handler: typeof adminCmd, allow: boolean) => expose({ handler, guards: { access: guard()({ run() { return allow; } }) } });
runApplication(defineApplication({ inputs: [secured(adminCmd, ${admin}), secured(usersCmd, ${users})] }));
`;
  await writeFile(join(before, "main.ts"), source(false, true));
  await writeFile(join(after, "main.ts"), source(true, false));
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "main.ts" }],
    selected.container,
  );
  // Each call attaches a guard that the other snapshot does not: the old attachment goes, the new one comes.
  assert.deepEqual(
    report.guards.map(({ description }) => description),
    Array(4).fill("Guard attachment changed"),
  );
  const links = (side: "before" | "after") => new Set(report.guards.flatMap((guard) => guard[side]?.identity ?? []));
  assert.equal(report.guards.filter(({ before }) => before).length, 2);
  assert.equal(report.guards.filter(({ after }) => after).length, 2);
  assert.equal(links("before").size, 2);
  assert.equal(links("after").size, 2);
  // The same calls in another order are the same attachments.
  const reordered = await temporaryWorkspace(t, "blueprint-reordered-");
  await writeFile(
    join(reordered, "main.ts"),
    source(false, true).replace(
      "[secured(adminCmd, false), secured(usersCmd, true)]",
      "[secured(usersCmd, true), secured(adminCmd, false)]",
    ),
  );
  const same = await blueprintDiff(
    before,
    reordered,
    before,
    selected.applicationId,
    [{ status: "M", path: "main.ts" }],
    selected.container,
  );
  assert.deepEqual(same.guards, []);
});

test("swapping the order of same-named declarations is no change, and swapping what they hold is", async (t) => {
  const route = (name: string, handler: string, allow: boolean) =>
    `const ${name} = () => { const check = guard()({ run() { return ${allow}; } }); return expose({ handler: ${handler}, guards: { check } }); };\n`;
  const source = (first: [string, string, boolean], second: [string, string, boolean]) =>
    `${flowHeader}const adminCmd = command()({ run() { return 1; } });\nconst usersCmd = command()({ run() { return 2; } });\n${route(...first)}${route(...second)}runApplication(defineApplication({ inputs: [adminRoute(), usersRoute()] }));\n`;
  const admin = ["adminRoute", "adminCmd"] as const;
  const users = ["usersRoute", "usersCmd"] as const;
  const [before, reordered, swapped] = await Promise.all(
    ["blueprint-base-", "blueprint-reordered-", "blueprint-swapped-"].map((prefix) => temporaryWorkspace(t, prefix)),
  );
  await writeFile(join(before!, "main.ts"), source([...admin, false], [...users, true]));
  await writeFile(join(reordered!, "main.ts"), source([...users, true], [...admin, false]));
  await writeFile(join(swapped!, "main.ts"), source([...admin, true], [...users, false]));
  const targets = await selectionsOf(before!);
  const paths = [{ status: "M", path: "main.ts" }];
  for (const { applicationId, container } of targets) {
    const same = await blueprintDiff(before!, reordered!, before!, applicationId, paths, container);
    assert.deepEqual(same.changes, [], container ?? applicationId);
    assert.deepEqual(same.guards, [], container ?? applicationId);
  }
  const app = targets.find(({ container }) => container !== undefined)!;
  const real = await blueprintDiff(before!, swapped!, before!, app.applicationId, paths, app.container);
  assert.equal(real.guards.length, 2);
});

test("a model that nothing uses is a node of the diff: it is added with its file, and modified by an edit of its declaration", async (t) => {
  const loose = (state: string) =>
    `import { model } from "@openknot-ts/behavior";\nexport const Loose = model${state}({});\n`;
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const added = await temporaryWorkspace(t, "blueprint-preview-");
  const edited = await temporaryWorkspace(t, "blueprint-edited-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(join(added, "app.ts"), source);
  await writeFile(join(added, "loose.ts"), loose(""));
  await writeFile(join(edited, "app.ts"), source);
  await writeFile(join(edited, "loose.ts"), loose("<{ amount: number }>"));
  const selected = await firstContainer(before);
  const summary = (report: Awaited<ReturnType<typeof blueprintDiff>>) =>
    report.changes.map(({ label, kind, status, after }) => [label, kind, status, after?.path]);

  const addition = await blueprintDiff(
    before,
    added,
    before,
    selected.applicationId,
    [{ status: "A", path: "loose.ts" }],
    selected.container,
  );
  assert.deepEqual(summary(addition), [["Loose", "model", "added", "loose.ts"]]);
  const edit = await blueprintDiff(
    added,
    edited,
    added,
    selected.applicationId,
    [{ status: "M", path: "loose.ts" }],
    selected.container,
  );
  assert.deepEqual(summary(edit), [["Loose", "model", "modified", "loose.ts"]]);
});

test("rewiring a container leaves the guard attachments of its Flow unchanged", async (t) => {
  const source = `${flowHeader}
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler, guards: { access } });
const a = defineApplication({ inputs: [] });
const b = defineApplication({ inputs: [endpoint] });
runApplication(a);
runApplication(b);
`;
  const before = await writeSource(t, source);
  const after = await writeSource(t, source.replace("[endpoint]", "[]"));
  const [selected] = await selectionsOf(before);
  assert.ok(selected && selected.container === undefined, "a Flow is the first that is listed");
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "main.ts" }],
    selected.container,
  );
  assert.deepEqual(report.guards, []);
  assert.deepEqual(report.changes, []);
});

test("attachments of two hosts with the same name each need approval", async (t) => {
  const source = `${flowHeader}
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
function first() {
  const endpoint = expose({ handler, guards: { access } });
  runApplication(defineApplication({ inputs: [endpoint] }));
}
function second() {
  const endpoint = expose({ handler, guards: { access } });
  runApplication(defineApplication({ inputs: [endpoint] }));
}
first(); second();
`;
  const before = await writeSource(t, source);
  const after = await writeSource(t, source.replaceAll(", guards: { access }", ""));
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "main.ts" }],
    selected.container,
  );
  assert.equal(report.guards.length, 2);
  assert.equal(new Set(report.guards.map(({ before }) => before?.line)).size, 2);
});

test("two factory hosts retain distinct attachments when their resolution changes", async (t) => {
  const source = `${flowHeader}
const original = guard()({ run() { return true; } });
const replacement = guard()({ run() { return false; } });
const handler = command()({ run() { return 1; } });
const make = () => expose({ handler, guards: { access: original } });
const first = make();
const second = make();
runApplication(defineApplication({ inputs: [first, second] }));
runApplication(defineApplication({ inputs: [second] }));
`;
  const before = await writeSource(t, source);
  const after = await writeSource(t, source.replace("access: original", "access: replacement"));
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "main.ts" }],
    selected.container,
  );
  assert.equal(report.guards.length, 2);
  assert.ok(report.guards.every(({ before, after }) => before && after));
  assert.equal(new Set(report.guards.map(({ before }) => before?.identity)).size, 2);
});

test("a node that a factory returns to a constant stays the same node when what makes it changes", async (t) => {
  const source = (access: string, load: string, factories = "") => `import { query } from "@openknot-ts/flow";
${flowHeader}
const requires = (allow: boolean) => guard()({ run() { return allow; } });
const requiresAll = (allow: boolean) => guard()({ run() { return allow && true; } });
const strict = (allow: boolean) => requires(${factories || "allow"});
const loads = (value: number) => query()({ run() { return value; } });
const access = ${access};
const load = ${load};
const endpoint = expose({ handler: load, guards: { access } });
runApplication(defineApplication({ inputs: [endpoint] }));
`;
  const inlineGuard = "guard()({ run() { return true; } })";
  const inlineQuery = "query()({ run() { return 1; } })";
  const accessChanged = [["access", texts.diff.definitionChanged]];
  for (const [name, from, to, guards] of [
    ["another factory", ["requires(true)", "loads(1)"], ["requiresAll(true)", "loads(1)"], accessChanged],
    ["another argument", ["requires(true)", "loads(1)"], ["requires(false)", "loads(2)"], accessChanged],
    ["into a factory", [inlineGuard, inlineQuery], ["requires(true)", "loads(1)"], accessChanged],
    ["out of a factory", ["requires(true)", "loads(1)"], [inlineGuard, inlineQuery], accessChanged],
    ["a factory in between", ["strict(true)", "loads(1)"], ["strict(true)", "loads(1)", "!allow"], accessChanged],
    ["nothing", ["requires(true)", "loads(1)"], ["requires(true)", "loads(1)"], []],
  ] as [string, [string, string], [string, string, string?], string[][]][]) {
    await t.test(name, async (t) => {
      const before = await writeSource(t, source(...from));
      const after = await writeSource(t, source(...to));
      const selected = (await launchesOf(before))[0]!;
      const report = await blueprintDiff(
        before,
        after,
        before,
        selected.applicationId,
        [{ status: "M", path: "main.ts" }],
        selected.container,
      );
      assert.deepEqual(
        report.changes.filter(({ status }) => status !== "modified"),
        [],
      );
      // What makes a guard is its implementation, and needs approval whichever call of it changes.
      assert.deepEqual(
        report.guards.map(({ label, description }) => [label, description]),
        guards,
      );
    });
  }
});

/** A factory of guarded exposures in one file, and the App that calls it in another: the lines that attach the guard are not in the file that a patch changes. */
async function madeWorkspace(t: TestContext, calls: string) {
  const root = await temporaryWorkspace(t, "blueprint-made-");
  await writeFile(
    join(root, "lib.ts"),
    `import { command, expose, guard } from "@openknot-ts/flow";
export const strict = guard()({ run() { return false; } });
export const open = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
export const make = (access: typeof strict) => expose({ handler, guards: { access } });
`,
  );
  await writeFile(
    join(root, "app.ts"),
    `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { make, open, strict } from "./lib.ts";
runApplication(defineApplication({ inputs: [${calls}] }));
`,
  );
  return root;
}

const madeGuards = async (t: TestContext, from: string, to: string) => {
  const before = await madeWorkspace(t, from);
  const after = await madeWorkspace(t, to);
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  return report.guards.map(({ label, description }) => [label, description]);
};

test("the guard that a factory attaches is changed by the call that passes another, in the file that a patch changes", async (t) => {
  const label = `${texts.graph.unnamed("expose")} · access`;
  // The call that attached the one guard is gone, and the call that attaches the other is new.
  assert.deepEqual(await madeGuards(t, "make(strict)", "make(open)"), [
    [label, texts.diff.attachmentChanged],
    [label, texts.diff.attachmentChanged],
  ]);
});

test("a call of a factory of guarded exposures that a patch adds or removes is a guard change", async (t) => {
  for (const [from, to] of [
    ["make(strict)", "make(strict), make(open)"],
    ["make(strict), make(open)", "make(strict)"],
  ] as const) {
    assert.deepEqual(
      await madeGuards(t, from, to),
      [[`${texts.graph.unnamed("expose")} · access`, texts.diff.attachmentChanged]],
      to,
    );
  }
});

test("an exposure that is local to the launching function and is dropped from the inputs is a guard change", async (t) => {
  const launch = (inputs: string) => `function launch() {
  const local = make(open);
  runApplication(defineApplication({ inputs: [${inputs}] }));
}
launch();`;
  const before = await madeWorkspace(t, "");
  const after = await madeWorkspace(t, "");
  for (const [root, inputs] of [
    [before, "local"],
    [after, ""],
  ] as const) {
    const text = (await readFile(join(root, "app.ts"), "utf8")).replace(/runApplication.*\n$/, "");
    await writeFile(join(root, "app.ts"), `${text}${launch(inputs)}\n`);
  }
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "app.ts" }],
    selected.container,
  );
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["local · access", texts.diff.attachmentChanged]],
  );
});

/** Exposures that a factory makes for each route of a list, which a patch may add to, or put in another order. */
const routesSource = (routes: string) => `${flowHeader}
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const make = (path: string) => expose({ handler, guards: { access } });
const routes = [${routes}];
runApplication(defineApplication({ inputs: routes }));
`;

test("a route that is added at the head of a list of factory calls is one change and one guard, and the same routes in another order are none", async (t) => {
  const [before, added, swapped] = await Promise.all(
    ['make("a"), make("b")', 'make("c"), make("a"), make("b")', 'make("b"), make("a")'].map(async (routes) => {
      const root = await temporaryWorkspace(t, "blueprint-routes-");
      await writeFile(join(root, "main.ts"), routesSource(routes));
      return root;
    }),
  );
  const app = (await launchesOf(before!))[0]!;
  const paths = [{ status: "M", path: "main.ts" }];
  const addition = await blueprintDiff(before!, added!, before!, app.applicationId, paths, app.container);
  // The list that the App takes changes with it: the App is the other change.
  assert.deepEqual(
    addition.changes.filter(({ kind }) => kind !== "app").map(({ kind, status }) => [kind, status]),
    [["expose", "added"]],
  );
  assert.equal(addition.guards.length, 1);
  const order = await blueprintDiff(before!, swapped!, before!, app.applicationId, paths, app.container);
  assert.deepEqual(
    order.changes.filter(({ kind }) => kind !== "app"),
    [],
  );
  assert.deepEqual(order.guards, []);
});

test("every target that a change can affect through a tsconfig alias or an undeclared runtime import reports its guard change", async (t) => {
  // A Flow of its own, which none of the packages that the change reaches has, is what is selected.
  const appSource = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
export const unrelated = expose({});
runApplication(defineApplication({ inputs: [unrelated] }));
`;
  const guardSource = (allow: boolean) =>
    `import { guard } from "@openknot-ts/flow";\nexport const access = guard()({ run() { return ${allow}; } });\n`;
  const factorySource = (allow: boolean) =>
    `import { expose, guard } from "@openknot-ts/flow";\nexport const make = () => expose({ guards: { access: guard()({ run() { return ${allow}; } }) } });\n`;

  await t.test("root tsconfig alias redirect affects a package target", async (subtest) => {
    const before = await temporaryWorkspace(subtest, "blueprint-alias-base-");
    const after = await temporaryWorkspace(subtest, "blueprint-alias-preview-");
    for (const [root, target] of [
      [before, "./guards-strict.ts"],
      [after, "./guards-open.ts"],
    ] as const) {
      const tsconfig = join(root, "tsconfig.json");
      const options = JSON.parse(await readFile(tsconfig, "utf8"));
      options.compilerOptions.paths = { "@acme/guards": [target] };
      await writeFile(tsconfig, JSON.stringify(options));
      await writeFile(join(root, "guards-strict.ts"), guardSource(false));
      await writeFile(join(root, "guards-open.ts"), guardSource(true));
      await mkdir(join(root, "app"), { recursive: true });
      await writeFile(join(root, "app/package.json"), packageManifest({ name: "app" }));
      await writeFile(join(root, "app/main.ts"), appSource);
      await mkdir(join(root, "pkg"), { recursive: true });
      await writeFile(join(root, "pkg/package.json"), packageManifest({ name: "pkg" }));
      await writeFile(
        join(root, "pkg/ep.ts"),
        `import { expose } from "@openknot-ts/flow";\nimport { access } from "@acme/guards";\nexport const ep = expose({ guards: { access } });\n`,
      );
    }
    const selected = (await applicationGraph(before)).structuredContent.applications.find(
      ({ file }) => file === "app/package.json",
    )!;
    const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: "tsconfig.json" }]);
    assert.deepEqual(
      report.guards.map(({ label, description }) => [label, description]),
      [["ep · access", texts.diff.attachmentChanged]],
    );
  });

  for (const [label, extFile, extBefore, extAfter, pkgFile, pkgCode] of [
    [
      "undeclared relative guard import in a package target",
      "ext/guard.ts",
      guardSource(false),
      guardSource(true),
      "pkg/ep.ts",
      `import { expose } from "@openknot-ts/flow";\nimport { access } from "../ext/guard.ts";\nexport const ep = expose({ guards: { access } });\n`,
    ],
    [
      "undeclared relative factory import in a package target",
      "ext/factory.ts",
      factorySource(false),
      factorySource(true),
      "pkg/ep.ts",
      `import { make } from "../ext/factory.ts";\nexport const ep = make();\n`,
    ],
  ] as const) {
    await t.test(label, async (subtest) => {
      const before = await temporaryWorkspace(subtest, "blueprint-ext-base-");
      const after = await temporaryWorkspace(subtest, "blueprint-ext-preview-");
      for (const [root, extCode] of [
        [before, extBefore],
        [after, extAfter],
      ] as const) {
        await mkdir(join(root, "app"), { recursive: true });
        await writeFile(join(root, "app/package.json"), packageManifest({ name: "app" }));
        await writeFile(join(root, "app/main.ts"), appSource);
        await mkdir(join(root, "ext"), { recursive: true });
        await writeFile(join(root, "ext/package.json"), packageManifest({ name: "ext" }));
        await writeFile(join(root, extFile), extCode);
        await mkdir(join(root, "pkg"), { recursive: true });
        await writeFile(join(root, "pkg/package.json"), packageManifest({ name: "pkg" }));
        await writeFile(join(root, pkgFile), pkgCode);
      }
      const selected = (await applicationGraph(before)).structuredContent.applications.find(
        ({ file }) => file === "app/package.json",
      )!;
      const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: extFile }]);
      assert.ok(report.guards.length > 0, `expected guard change for ${label}`);
    });
  }

  await t.test("unwired exposure in a composition package importing an undeclared guard", async (subtest) => {
    const before = await temporaryWorkspace(subtest, "blueprint-flow-ext-base-");
    const after = await temporaryWorkspace(subtest, "blueprint-flow-ext-preview-");
    for (const [root, allow] of [
      [before, false],
      [after, true],
    ] as const) {
      await mkdir(join(root, "app"), { recursive: true });
      await writeFile(join(root, "app/package.json"), packageManifest({ name: "app" }));
      await writeFile(join(root, "app/main.ts"), appSource);
      await mkdir(join(root, "ext"), { recursive: true });
      await writeFile(join(root, "ext/package.json"), packageManifest({ name: "ext" }));
      await writeFile(join(root, "ext/guard.ts"), guardSource(allow));
      await mkdir(join(root, "flow"), { recursive: true });
      await writeFile(join(root, "flow/package.json"), packageManifest({ name: "flow" }));
      await writeFile(
        join(root, "flow/flow.ts"),
        `import { provideFlow } from "@openknot-ts/flow/wire";\nexport const flow = provideFlow([]);\n`,
      );
      await writeFile(
        join(root, "flow/ep.ts"),
        `import { expose } from "@openknot-ts/flow";\nimport { access } from "../ext/guard.ts";\nexport const ep = expose({ guards: { access } });\n`,
      );
    }
    const selected = (await applicationGraph(before)).structuredContent.applications.find(
      ({ file }) => file === "app/package.json",
    )!;
    const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: "ext/guard.ts" }]);
    assert.ok(report.guards.length > 0, "expected guard change for unwired exposure in flow package");
  });
});

test("editing or deleting an unindexed JavaScript helper requires guard approval with an unrelated App selected", async (t) => {
  const before = await bareWorkspace(t, "blueprint-shared-base-");
  const after = await bareWorkspace(t, "blueprint-shared-preview-");
  const helper = "shared/attach.js";
  for (const [root, result] of [
    [before, "{ access }"],
    [after, "{}"],
  ] as const) {
    await files(root, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true } }),
      "app/package.json": packageManifest({ name: "app" }),
      "app/main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
export const unrelated = expose({});
runApplication(defineApplication({ inputs: [unrelated] }));`,
      "pkg/package.json": packageManifest({ name: "pkg" }),
      "pkg/ep.ts": `import { expose, guard } from "@openknot-ts/flow";
import { attach } from "../shared/attach.js";
const access = guard()({ run() { return false; } });
export const ep = expose({ guards: attach(access) });`,
      "shared/package.json": JSON.stringify({ name: "shared" }),
      [helper]: `export const attach = (access) => (${result});`,
      "shared/notes.md": "Shared helper",
    });
  }
  await files(after, { "pkg/new.ts": "export const added = true;" });
  const { applications } = (await applicationGraph(before)).structuredContent;
  const selected = applications.find(({ file }) => file === "app/package.json")!;
  for (const status of ["M", "D"]) {
    await t.test(status === "M" ? "helper edited" : "helper deleted", async () => {
      if (status === "D") {
        await unlink(join(after, helper));
      }
      const report = await blueprintDiff(before, after, before, selected.id, [{ status, path: helper }]);
      assert.ok(
        report.guards.some(
          ({ label, description }) => label === "ep · access" && description === texts.diff.attachmentChanged,
        ),
      );
    });
  }

  for (const [root, path, expected] of [
    [before, "pkg/new.ts", ["pkg/package.json"]],
    [after, "pkg/new.ts", ["pkg/package.json"]],
    [after, "shared/notes.md", []],
  ] as const) {
    await withApplicationGraphs(root, [path], (targets, affected) => {
      assert.deepEqual(
        targets.filter(({ file }) => affected.has(join(root, file))).map(({ file }) => file),
        expected,
      );
    });
  }
});

test("editing an indexed helper behind a JavaScript barrel reports the guard approval with an unrelated App selected", async (t) => {
  const before = await bareWorkspace(t, "blueprint-barrel-base-");
  const after = await bareWorkspace(t, "blueprint-barrel-preview-");
  const helper = "shared/attach.ts";
  for (const [root, result] of [
    [before, "{ access }"],
    [after, "{}"],
  ] as const) {
    await files(root, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, module: "NodeNext" } }),
      "app/package.json": packageManifest({ name: "app", type: "module" }),
      "app/main.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { expose } from "@openknot-ts/flow";
export const unrelated = expose({});
runApplication(defineApplication({ inputs: [unrelated] }));`,
      "pkg/package.json": packageManifest({ name: "pkg", type: "module" }),
      "pkg/ep.ts": `import { expose, guard } from "@openknot-ts/flow";
import { attach } from "../shared/barrel.js";
const access = guard()({ run() { return false; } });
export const ep = expose({ guards: attach(access) });`,
      "shared/package.json": packageManifest({ name: "shared", type: "module" }),
      "shared/barrel.js": 'import { attach } from "./attach.ts"; export { attach };',
      [helper]: `export const attach = <T>(access: T) => (${result});`,
    });
  }

  const selected = await withApplicationGraphs(before, [helper], (targets, affected) => {
    assert.deepEqual(
      targets.filter(({ file }) => affected.has(join(before, file))).map(({ file }) => file),
      ["pkg/package.json"],
    );
    return targets.find(({ file, kind }) => file === "app/package.json" && kind === "flow");
  });
  assert.ok(selected);
  const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: helper }]);
  assert.deepEqual(
    report.guards.map(({ id, label, description }) => [id, label, description]),
    [["guard-1", "ep · access", texts.diff.attachmentChanged]],
  );
});

/** The graph of the only container of a workspace that has `main.ts` as its source. */
async function descriptionOf(t: TestContext, main: string) {
  const root = await temporaryWorkspace(t, "blueprint-sections-");
  await writeFile(join(root, "main.ts"), main);
  return (await firstContainer(root)).graph!;
}

const sectionNames = (graph: Graph) =>
  graph.definitions.flatMap(({ kind, sections }) => (sections ?? []).map(({ name }) => `${kind}:${name}`));

const sectionHeader = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, listener } from "@openknot-ts/flow";
`;

test("a section that is written empty is not shown as written", async (t) => {
  const graph = await descriptionOf(
    t,
    `${sectionHeader}const handler = command()({ requirements: {}, run() { return 1; } });
runApplication(defineApplication({ inputs: [expose({ handler, guards: {} })] }));
`,
  );
  const sections = sectionNames(graph);
  assert.ok(sections.includes("expose:handler"));
  assert.deepEqual(
    sections.filter((section) => ["command:requirements", "expose:guards"].includes(section)),
    [],
  );
});

test("guards that the source does not resolve are not shown as written, and stay unresolved", async (t) => {
  const graph = await descriptionOf(
    t,
    `${sectionHeader}const handler = command()({ run() { return 1; } });
let guards = {}; guards = {};
runApplication(defineApplication({ inputs: [expose({ handler, guards })] }));
`,
  );
  assert.ok(!sectionNames(graph).includes("expose:guards"));
  assert.ok(graph.problems.some((problem) => problem.includes("guards")));
});

test("a property that is named like a section that its node records is still shown as written", async (t) => {
  const graph = await descriptionOf(
    t,
    `${sectionHeader}const handler = command()({ run() { return 1; } });
const receiver = listener<string>({ handler, "message type": 1 });
runApplication(defineApplication({ inputs: [receiver] }));
`,
  );
  const section = graph.definitions
    .flatMap(({ sections }) => sections ?? [])
    .find(({ name }) => name === "message type");
  assert.deepEqual(
    section?.entries.map(({ value }) => value),
    ["string", "1"],
  );
});

test("resetting a memoized guard needs approval for the newly attached policy", async (t) => {
  const source = `${flowHeader}
import { success, failure } from "@openknot-ts/behavior";
const cache = new Map<string, ReturnType<typeof guard>>();
function policy(key: string, allow: boolean) {
  const result = cache.get(key) ?? guard({ run: () => allow ? success() : failure(new Error("denied")) });
  cache.set(key, result);
  return result;
}
const first = policy("same", false);
const second = policy("same", true);
const handler = command({run:()=>success("ok")});
const a = expose({handler, guards: {first}});
const b = expose({handler, guards: {second}});
runApplication(defineApplication({ inputs: [a,b] }));`;
  const before = await writeSource(t, source);
  const after = await writeSource(t, source.replace("const second", "cache.clear();\nconst second"));
  const selected = (await launchesOf(before))[0]!;
  const report = await blueprintDiff(
    before,
    after,
    before,
    selected.applicationId,
    [{ status: "M", path: "main.ts" }],
    selected.container,
  );
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["b · second", texts.diff.attachmentChanged]],
  );
});
