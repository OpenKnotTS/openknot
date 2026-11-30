import { applicationGraph } from "../src/application-graph.ts";
import { blueprintDiff } from "../src/blueprint-diff.ts";
import { nodeName, nodesByIdentity } from "../src/graph.ts";
import type { Graph } from "../src/graph.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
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
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const report = await blueprintDiff(before, after, before, selected.selectedApplicationId, [
    { status: "M", path: "app.ts" },
  ]);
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

test("a change of the baseline marks the card that its declaration is in the graph that is shown, whatever was added above it", async (t) => {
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
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const report = await blueprintDiff(before, after, before, selected.selectedApplicationId, [
    { status: "M", path: "app.ts" },
  ]);
  // The graph that is shown after the change is applied and refreshed: its IDs count the nodes in another order.
  const refreshed = (await applicationGraph(after, selected.selectedApplicationId)).structuredContent;
  assert.ok("descriptionGraph" in refreshed);
  const shown = nodesByIdentity(refreshed.descriptionGraph as Graph);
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
    // The App launch itself was edited, so no declaration of the shown graph is it: it marks no card.
    [
      ["App", undefined],
      ["policy", "policy"],
    ],
  );
});

test("Blueprint retains impacted flows for files with only implementation edits and ignores a guard that the graph does not use", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(join(after, "app.ts"), source.replace("return 1", "return 2"));
  await writeFile(
    join(after, "new-guard.ts"),
    'import { guard as check } from "@openknot-ts/flow";\nconst newPolicy = check()({ run() {} });\n',
  );
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const report = await blueprintDiff(before, after, before, selected.selectedApplicationId, [
    { status: "M", path: "app.ts" },
    { status: "A", path: "new-guard.ts" },
  ]);
  assert.deepEqual(report.changes, []);
  assert.ok(report.flows.some(({ label }) => label === "endpoint"));
  assert.deepEqual(report.conflicts, []);
  assert.deepEqual(report.guards, []);
});

test("a renamed target keeps graph identity and a removed input retains its baseline link", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  await writeFile(join(before, "app.ts"), source);
  await writeFile(join(after, "moved.ts"), source.replace("inputs: [endpoint, receiver]", "inputs: [receiver]"));
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const report = await blueprintDiff(before, after, before, selected.selectedApplicationId, [
    { status: "R", from: "app.ts", path: "moved.ts" },
  ]);
  assert.ok(report.changes.some(({ kind, status }) => kind === "app" && status === "modified"));
  const removed = report.changes.find(({ label, status }) => label === "endpoint" && status === "deleted");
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
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  assert.equal(selected.descriptionGraph?.problems.length, 1);
  const compare = async (changed: string) => {
    const after = await temporaryWorkspace(t, "blueprint-preview-");
    await writeFile(join(after, "app.ts"), changed);
    return (
      await blueprintDiff(before, after, before, selected.selectedApplicationId!, [{ status: "M", path: "app.ts" }])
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
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const report = await blueprintDiff(before, after, before, selected.selectedApplicationId, [
    { status: "M", path: "app.ts" },
  ]);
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
    const applications = (await applicationGraph(before)).structuredContent.applications;
    const selected = applications.find(({ kind, file }) => kind === "app" && file === "a.ts")!;
    const selectedB = applications.find(({ kind, file }) => kind === "app" && file === "b.ts")!;
    assert.ok(selected && selectedB, name);
    const changed = [{ status: "M", path: "shared.ts" }];
    if (name === "remove the attachment") {
      changed.push({ status: "M", path: "b.ts" });
    }
    const report = await blueprintDiff(before, after, before, selected.id, changed);
    assert.deepEqual(report.changes, [], name);
    const control = await blueprintDiff(before, after, before, selectedB.id, changed);
    assert.equal(report.guards.length, 1, name);
    assert.deepEqual(report.guards, control.guards, name);
    assert.match(report.guards[0]!.description, name === "edit the guard" ? /definition/ : /attachment/);
  }
});

test("a guard that leaves or enters the graph is not a definition change", async (t) => {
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
  const selected = (await applicationGraph(before)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const report = await blueprintDiff(before, after, before, selected.selectedApplicationId, [
    { status: "M", path: "app.ts" },
  ]);
  assert.ok(report.changes.some(({ label, status }) => label === "access" && status === "deleted"));
  assert.deepEqual(
    report.guards.map(({ label, description, before }) => [label, description, before?.line]),
    [
      ["readExposure · access", "Guard attachment changed", 8],
      ["writeExposure · access", "Guard attachment changed", 12],
    ],
  );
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
    const selected = (await applicationGraph(before)).structuredContent.applications.find(
      ({ file }) => file === "main.ts",
    )!;
    const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: config }]);
    assert.ok(report.changes.some(({ kind, after }) => kind === "guard" && after?.path === "lib/open.ts"));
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
  const selected = (await applicationGraph(before)).structuredContent.applications.find(({ kind }) => kind === "app")!;
  const paths = [{ status: "R", from: "app.ts", path: "moved.ts" }];
  const unchanged = await blueprintDiff(before, after, before, selected.id, paths);
  assert.deepEqual(unchanged.guards, []);

  await writeFile(join(after, "moved.ts"), source.replace("return true", "return false"));
  const edited = await blueprintDiff(before, after, before, selected.id, paths);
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
  const targets = (await applicationGraph(before)).structuredContent.applications;
  assert.ok(targets.some(({ kind }) => kind === "app"));
  for (const { id } of targets) {
    const report = await blueprintDiff(before, after, before, id, [
      { status: "R", from: "main.ts", path: "server.ts" },
    ]);
    // A moved file is the only difference: nothing is deleted or added, and no guard needs approval.
    for (const { status, details } of report.changes) {
      assert.deepEqual([status, details], ["modified", ["file"]], id);
    }
    assert.deepEqual(report.guards, [], id);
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
  const existing =
    "runApplication(defineApplication({ inputs: [expose({ handler, guards: { access: guard()({ run() { return true; } }) } })] }));\n";
  await writeFile(join(before, "main.ts"), header + existing);
  const selected = (await applicationGraph(before)).structuredContent.applications.find(({ kind }) => kind === "app")!;
  const paths = [{ status: "M", path: "main.ts" }];
  const compare = async (guards: string) => {
    await writeFile(
      join(after, "main.ts"),
      header + `runApplication(defineApplication({ inputs: [expose({ handler${guards} })] }));\n` + existing,
    );
    return blueprintDiff(before, after, before, selected.id, paths);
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

test("renaming the binding of a launch pairs it with itself and raises no guard approval", async (t) => {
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
  const selected = (await applicationGraph(before)).structuredContent.applications.find(({ kind }) => kind === "app")!;
  const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: "app.ts" }]);
  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.guards, []);
  assert.ok(!report.pending.some((entry) => entry.includes("could not be resolved")));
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
  const targets = (await applicationGraph(before)).structuredContent.applications;
  assert.ok(targets.some(({ id }) => id.startsWith("static:flow:")));
  for (const { id } of targets) {
    const report = await blueprintDiff(before, after, before, id, [{ status: "M", path: "main.ts" }]);
    assert.deepEqual(report.changes, [], id);
    assert.deepEqual(report.guards, [], id);
  }
});

test("a launch edited under its own binding is not paired with another launch by text", async (t) => {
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
  const admin = (await applicationGraph(before)).structuredContent.applications.find(({ id }) =>
    id.startsWith("static:app:app.ts:admin:"),
  )!;
  const report = await blueprintDiff(before, after, before, admin.id, [{ status: "M", path: "app.ts" }]);
  assert.ok(!report.pending.some((entry) => entry.includes("could not be resolved")));
  assert.ok(report.changes.some(({ status }) => status === "deleted"));
  assert.deepEqual(
    report.guards.map(({ label, description }) => [label, description]),
    [["expose #1 · access", "Guard attachment changed"]],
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
  const targets = (await applicationGraph(before)).structuredContent.applications;
  assert.equal(targets.filter(({ id }) => id.startsWith("static:app:")).length, 2);
  assert.ok(targets.some(({ id }) => id.startsWith("static:flow:")));
  for (const { id } of targets) {
    const report = await blueprintDiff(before, after, before, id, [{ status: "M", path: "main.ts" }]);
    assert.deepEqual(report.changes, [], id);
    assert.deepEqual(report.guards, [], id);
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
  const apps = (await applicationGraph(root)).structuredContent.applications.filter(({ id }) =>
    id.startsWith("static:app:"),
  );
  assert.equal(apps.length, 2);
  const instances = [];
  for (const { id } of apps) {
    const graph = (await applicationGraph(root, id)).structuredContent;
    assert.ok("descriptionGraph" in graph && graph.descriptionGraph);
    const handler = graph.descriptionGraph.definitions.find(({ names }) => names.includes("handler"));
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
  const targets = (await applicationGraph(old)).structuredContent.applications;
  assert.ok(targets.length > 1);
  for (const { id } of targets) {
    const report = await blueprintDiff(old, fresh, old, id, [{ status: "M", path: "main.ts" }]);
    assert.deepEqual(report.changes, [], id);
    assert.deepEqual(report.guards, [], id);
    assert.ok(!report.pending.some((entry) => entry.includes("could not be resolved")), id);
  }
}

const withGuard = (comment: string) => `${flowHeader}${comment}const a = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
`;

for (const [scenario, launch] of [
  ["an if block", `if (process.env.START !== "0") { ${inlineApp} }`],
  ["a class method", `class Server { start() { ${inlineApp} } }\nnew Server().start();`],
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

test("a dry run compares the launch that was selected, not the one that took its ID", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  // The selection was made before a launch was added above, which moved admin from the second ID to the third.
  const selected = (
    await applicationGraph(
      await writeSource(t, `${adminLaunches}runApplication(usersApp);\nrunApplication(adminApp);\n`),
    )
  ).structuredContent.applications.find(({ name }) => name === "adminApp")!;
  const launches = `${adminLaunches}runApplication(auditApp);\nrunApplication(usersApp);\nrunApplication(adminApp);\n`;
  await writeFile(join(before, "main.ts"), launches);
  await writeFile(join(after, "main.ts"), launches.replace("return false", "return true"));
  const paths = [{ status: "M", path: "main.ts" }];
  const literal = await blueprintDiff(before, after, before, selected.id, paths);
  assert.deepEqual(literal.changes, [], "the ID alone names users, which does not use the guard");
  const report = await blueprintDiff(before, after, before, selected.id, paths, selected.launch);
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
  const revised = await blueprintDiff(before, after, before, selected.id, paths, selected.launch);
  assert.deepEqual(
    revised.changes.map(({ label }) => label),
    ["adminOnly"],
  );
});

test("a launch that is gone from the baseline is not compared as another one", async (t) => {
  const before = await temporaryWorkspace(t, "blueprint-base-");
  const after = await temporaryWorkspace(t, "blueprint-preview-");
  const selected = (
    await applicationGraph(await writeSource(t, `${adminLaunches}runApplication(adminApp);\n`))
  ).structuredContent.applications.find(({ name }) => name === "adminApp")!;
  const launches = `${adminLaunches}runApplication(auditApp);\nrunApplication(usersApp);\n`;
  await writeFile(join(before, "main.ts"), launches);
  await writeFile(join(after, "main.ts"), launches);
  await assert.rejects(
    blueprintDiff(before, after, before, selected.id, [{ status: "M", path: "main.ts" }], selected.launch),
    /does not exist in the captured baseline/,
  );
});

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
  const selected = (await applicationGraph(before)).structuredContent.applications.find(({ kind }) => kind === "app")!;
  const report = await blueprintDiff(before, after, before, selected.id, [{ status: "M", path: "main.ts" }]);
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
  const same = await blueprintDiff(before, reordered, before, selected.id, [{ status: "M", path: "main.ts" }]);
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
  const targets = (await applicationGraph(before!)).structuredContent.applications;
  const paths = [{ status: "M", path: "main.ts" }];
  for (const { id } of targets) {
    const same = await blueprintDiff(before!, reordered!, before!, id, paths);
    assert.deepEqual(same.changes, [], id);
    assert.deepEqual(same.guards, [], id);
  }
  const app = targets.find(({ kind }) => kind === "app")!;
  const real = await blueprintDiff(before!, swapped!, before!, app.id, paths);
  assert.equal(real.guards.length, 2);
});
