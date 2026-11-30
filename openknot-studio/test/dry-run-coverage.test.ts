import { applicationGraph } from "../src/application-graph.ts";
import { source, git, checkout, policyCard, proposeFor, patchOf, implement } from "./fixtures/dry-run.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

/** The guard of the app is flipped, which the policy card covers. */
const flipPolicy = (text: string) =>
  text.replace("return true; } });\nconst outgoing", "return false; } });\nconst outgoing");

/** The cards of an exposure that serves the handler that exists, and the app that takes it. */
const serveHandler = [
  {
    action: "add",
    kind: "expose",
    name: "ep",
    description: "d",
    links: [{ to: { kind: "command", name: "handler" }, relation: "handler" }],
  },
  {
    action: "modify",
    kind: "app",
    name: "App",
    description: "d",
    target: { kind: "app", name: "App" },
    links: [{ to: "ep", relation: "inputs" }],
  },
] as const;

const serveEdit = (text: string) =>
  text
    .replace("const receiver", "const ep = expose({ handler });\nconst receiver")
    .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]");

test("a comment in a node that a card links to does not cover a change of what that node does", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const patch = await patchOf(root, (text) =>
    serveEdit(text).replace("run() { return 1; } });", "run() {\n    // serves ep\n    return 2;\n  } });"),
  );

  const report = await implement(dryRun, selection, patch, serveHandler);

  assert.deepEqual(report.conformance?.unexpected, ["app.ts:5 (removed)", "app.ts:5-8"]);
  await assert.rejects(dryRun.apply(report.id!, []), /does not conform/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("only an import, an export or a require covers a line of the module level, and each name that it binds must be a node of a card or used by one", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const flow = 'publisher } from "@openknot-ts/flow";';
  const unexpected = async (edit: (text: string) => string, expected: string[], extra?: Record<string, string>) => {
    const report = await implement(dryRun, selection, await patchOf(root, (text) => edit(flipPolicy(text)), extra), [
      policyCard,
    ]);
    assert.deepEqual(report.conformance?.missing, []);
    assert.deepEqual(report.conformance?.unexpected, expected);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
  };

  // Another statement on the line of an import.
  await unexpected(
    (text) => text.replace(flow, `${flow} require("node:child_process").execSync("touch /tmp/owned");`),
    ["app.ts:2"],
  );
  // A require that has another declarator.
  await unexpected(
    (text) =>
      text.replace(
        "const outgoing",
        'const { guard: g2 } = require("@openknot-ts/flow"), effect = globalThis.fetch?.("https://example.invalid");\nconst outgoing',
      ),
    ["app.ts:4"],
  );
  // An export that is named as a property that the code of a card has, and does something besides.
  await unexpected(
    (text) =>
      text.replace(
        "const outgoing",
        'export function run() {\n  globalThis.fetch?.("https://example.invalid");\n}\nconst outgoing',
      ),
    ["app.ts:4-6"],
  );
  // A new file whose export is named as what a card's code uses, and what imports it under another name.
  await unexpected(
    (text) =>
      text.replace(
        "import { command, expose",
        'import { command as loaded } from "./side.ts";\nimport { command, expose',
      ),
    ["app.ts:2", "side.ts:1"],
    { "side.ts": 'export const command = globalThis.fetch?.("https://example.invalid");\n' },
  );
});

test("a change in the tail of a long node that a card links to is a change of that node", async (t) => {
  const { root, dryRun } = await checkout(t);
  const filler = Array.from({ length: 300 }, (_, at) => `    const value${at} = "${"x".repeat(30)}";`).join("\n");
  const long = source.replace(
    "const handler = command()({ requirements: { outgoing }, run() { return 1; } });",
    `export const handler = command()({ requirements: { outgoing }, run() {\n${filler}\n    return 1;\n  } });`,
  );
  await writeFile(join(root, "app.ts"), long);
  git(root, "commit", "--quiet", "-am", "A long handler");
  const selected = (await applicationGraph(root)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const selection = { applicationId: selected.selectedApplicationId };
  const edit = async (replacement: string) => {
    await writeFile(join(root, "app.ts"), serveEdit(long).replace("    return 1;\n  } });", replacement));
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "app.ts");
    return patch;
  };

  const changed = await implement(dryRun, selection, await edit("    return 2;\n  } });"), serveHandler);
  assert.deepEqual(changed.conformance?.unexpected, ["app.ts:306 (removed)", "app.ts:306"]);
  const inserted = await implement(
    dryRun,
    selection,
    await edit('    globalThis.fetch?.("https://example.invalid");\n    return 1;\n  } });'),
    serveHandler,
  );
  assert.deepEqual(inserted.conformance?.unexpected, ["app.ts:306"]);
  await assert.rejects(dryRun.apply(inserted.id!, []), /does not conform/);
});

test("a file that only the Git directory of the checkout ignores is refused before the patch is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, ".git/info/exclude"), "local/\n");
  await mkdir(join(root, "local"));
  await writeFile(join(root, "local/re.ts"), 'export { policy } from "../app.ts";\n');
  await writeFile(join(root, "app.ts"), flipPolicy(source));
  git(root, "add", "--intent-to-add", "--force", "local/re.ts");
  const patch = git(root, "diff");
  git(root, "reset", "--quiet");
  await rm(join(root, "local"), { recursive: true });
  git(root, "checkout", "--quiet", "app.ts");

  await assert.rejects(proposeFor(dryRun, selection, patch, ""), /adds a file that Git ignores: local\/re\.ts/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("a link that does not exist is a change that no card covers, and nothing crashes on it", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "app.ts"), flipPolicy(source));
  await symlink("nowhere", join(root, "link"));
  git(root, "add", "--intent-to-add", "link");
  const patch = git(root, "diff");
  git(root, "reset", "--quiet");
  await rm(join(root, "link"));
  git(root, "checkout", "--quiet", "app.ts");

  const report = await proposeFor(dryRun, selection, patch, "");

  assert.deepEqual(report.conformance?.unexpected, ["link:1"]);
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /Unexpected: link:1/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("two spellings of one selection do not apply at once: the second finds the base changed", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const all = (await applicationGraph(root)).structuredContent;
  assert.ok("applications" in all);
  const other = { ...selection, launch: all.applications.find(({ id }) => id === selection.applicationId)?.launch };
  const handlerCard = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "d",
    target: { kind: "command", name: "handler" },
  };
  const first = await patchOf(root, flipPolicy);
  const second = await patchOf(root, (text) =>
    text.replace("run() { return 1; } });\nconst endpoint", "run() { return 3; } });\nconst endpoint"),
  );
  const a = await proposeFor(dryRun, selection, first, "");
  const b = await proposeFor(dryRun, other, second, "", [handlerCard]);

  const settled = await Promise.allSettled([dryRun.apply(a.id!, ["guard-1"]), dryRun.apply(b.id!, [])]);

  assert.deepEqual(
    settled.map(({ status }) => status),
    ["fulfilled", "rejected"],
  );
  assert.match(String((settled[1] as PromiseRejectedResult).reason), /The base changed/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), flipPolicy(source));
});
