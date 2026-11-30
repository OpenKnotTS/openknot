import { applicationGraph } from "../src/application-graph.ts";
import { DryRun, snapshots } from "../src/dry-run.ts";
import {
  source,
  lines,
  replaceLine,
  changePolicy,
  addFile,
  git,
  checkout,
  kept,
  policyCard,
  proposeFor,
} from "./fixtures/dry-run.ts";
import { connectStudioIn, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { access, lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const policyLine = lines[2]!;

test("a dry run reports the graph and the files that a patch changes, and the guard changes to approve", async (t) => {
  const { dryRun, selection } = await checkout(t);

  const report = await proposeFor(dryRun, selection, changePolicy, "Refuse everything");

  assert.equal(report.status, "ready");
  assert.deepEqual(report.files, [{ status: "M", path: "app.ts" }]);
  assert.match(report.patch ?? "", /^diff --git a\/app\.ts b\/app\.ts\n/);
  assert.deepEqual(
    report.guards?.map(({ id, label, description }) => [id, label, description]),
    [["guard-1", "policy", "Guard definition changed"]],
  );
  assert.ok(
    report.changes?.some(({ label, details }) => label === "policy" && details.includes("guard implementation")),
  );
  assert.ok(report.flows?.some(({ label }) => label === "endpoint"));
  assert.equal(report.summary, "Refuse everything");
  // The proposal waits for its target, and another one for the same target replaces it.
  assert.equal(dryRun.status(selection).id, report.id);
  assert.deepEqual(dryRun.status({ applicationId: "static:app:other.ts:app:1" }), { status: "none" });
  const second = await proposeFor(dryRun, selection, changePolicy, "Again");
  assert.notEqual(second.id, report.id);
  assert.equal(dryRun.status(selection).id, second.id);
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /No such proposal/);
});

test("a patch that changes nothing, adds a file that Git ignores or leaves conflict markers is refused", async (t) => {
  const { dryRun, selection } = await checkout(t);

  await assert.rejects(proposeFor(dryRun, selection, replaceLine(3, policyLine), ""), /The patch changes nothing/);
  await assert.rejects(
    proposeFor(dryRun, selection, addFile("ignored.txt", "x"), ""),
    /adds a file that Git ignores: ignored\.txt/,
  );
  await assert.rejects(
    proposeFor(dryRun, selection, addFile("notes.txt", "<<<<<<< ours"), ""),
    /conflict markers in notes\.txt/,
  );
  await assert.rejects(
    proposeFor(dryRun, selection, "diff --git a/none b/none\n--- a/none\n+++ b/none\n@@ -1 +1 @@\n-a\n+b\n", ""),
    /git apply/,
  );
  // What was refused stores nothing: the architecture of the last attempt is all that there is.
  assert.equal(dryRun.status(selection).phase, "architecture");
});

test("a dry run needs the root of a Git checkout", async (t) => {
  const { root } = await checkout(t);
  await mkdir(join(root, "inner"));
  await writeFile(join(root, "inner/a.ts"), "export {};\n");
  git(root, "add", ".");
  const plain = await temporaryWorkspace(t, "studio-dry-run-plain-");

  for (const [folder, pattern] of [
    [join(root, "inner"), /not the root of one/],
    [plain, /not in one/],
  ] as const) {
    // The folder has its own app, and its architecture is approved: only the checkout is missing.
    await writeFile(join(folder, "app.ts"), source);
    const { structuredContent } = await applicationGraph(folder);
    assert.ok("selectedApplicationId" in structuredContent && structuredContent.selectedApplicationId);
    const own = new DryRun(folder);
    await assert.rejects(
      proposeFor(own, { applicationId: structuredContent.selectedApplicationId }, changePolicy, ""),
      pattern,
    );
  }
  await assert.rejects(new DryRun(plain).apply("a", []), /not in one|No such proposal/);
});

test("a proposal is applied only with the approval of each of its guard changes", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const report = await proposeFor(dryRun, selection, changePolicy, "");

  for (const approved of [[], ["guard-1", "guard-2"], ["guard-2"], ["guard-1", "guard-1"]]) {
    await assert.rejects(
      dryRun.apply(report.id!, approved),
      /Approve each guard change of the proposal, and only those: guard-1/,
    );
  }
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("a proposal is not applied when the workspace changed since its dry run", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const report = await proposeFor(dryRun, selection, changePolicy, "");
  const edited = `${source}// edited by the user\n`;
  await writeFile(join(root, "app.ts"), edited);

  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /The base changed/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), edited);
  // Nor when a file is added, or the checkout moves to another commit.
  await writeFile(join(root, "app.ts"), source);
  await writeFile(join(root, "added.txt"), "added\n");
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /The base changed/);
  await rm(join(root, "added.txt"));
  git(root, "commit", "--allow-empty", "--quiet", "-m", "Moved");
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /The base changed/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

test("an approved proposal is applied to the working tree, which then holds the tree that the dry run made", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "local.txt"), "a local edit\n");
  const head = git(root, "rev-parse", "HEAD");
  const report = await proposeFor(dryRun, selection, changePolicy, "");
  const before = await kept(root);

  const applied = await dryRun.apply(report.id!, ["guard-1"]);

  assert.deepEqual(applied, { status: "applied", id: report.id, files: ["app.ts"] });
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source.replace("return true", "return false"));
  assert.equal(await readFile(join(root, "local.txt"), "utf8"), "a local edit\n");
  // Nothing is committed, and the index is as it was: the change waits in the working tree.
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.deepEqual(await kept(root), before);
  assert.equal(git(root, "status", "--porcelain=v1"), " M app.ts\n?? local.txt\n");
  assert.deepEqual(dryRun.status(selection), { status: "none" });
  await assert.rejects(dryRun.apply(report.id!, ["guard-1"]), /No such proposal/);
});

test("the settings of the user and of the project change neither the patch nor what is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "crlf.txt"), "a\r\nb\r\nc\r\nd\r\n");
  git(root, "add", "crlf.txt");
  git(root, "commit", "--quiet", "-m", "Lines that end as on Windows");
  for (const [name, value] of [
    ["diff.noprefix", "true"],
    ["diff.mnemonicPrefix", "true"],
    ["color.ui", "always"],
    ["color.diff", "always"],
    ["apply.whitespace", "fix"],
    ["core.quotePath", "false"],
    ["core.abbrev", "4"],
    ["diff.renames", "false"],
  ]) {
    git(root, "config", name!, value!);
  }
  // The guard, which the policy card covers, holds spaces and a letter that is not ASCII.
  const comment = "/* kept as written   é */";
  const written = policyLine.replace("return true; }", `return true; ${comment} }`);
  const trailing = replaceLine(3, written);
  await writeFile(join(root, "app.ts"), source);
  const before = await kept(root);

  const report = await proposeFor(dryRun, selection, trailing, "");

  assert.ok(!(report.patch ?? "").includes("\u001b"));
  assert.match(report.patch ?? "", /^diff --git a\/app\.ts b\/app\.ts\nindex [0-9a-f]{40}\.\.[0-9a-f]{40} 100644\n/);
  assert.ok(report.patch?.includes(`+${written}\n`));
  assert.deepEqual(await kept(root), before);
  await dryRun.apply(report.id!, ["guard-1"].slice(0, report.guards?.length));
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source.replace(policyLine, written));

  // A file whose lines end with CR LF is patched as it is, not as Git would convert it: its patch keeps them.
  const crlf = await proposeFor(
    dryRun,
    selection,
    "diff --git a/crlf.txt b/crlf.txt\n--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,4 +1,4 @@\n a\r\n-b\r\n+B\r\n c\r\n d\r\n",
    "",
  );
  assert.ok(crlf.patch?.includes("-b\r\n+B\r\n"));
  // What is applied is what was dry-run, down to the line ends: here the line of a node ends with CR LF.
  const ending = `${written.replace("return true", "return false")}\r`;
  const current = (await readFile(join(root, "app.ts"), "utf8")).split("\n");
  const withReturn = `diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1,7 +1,7 @@\n${current
    .slice(0, 7)
    .map((line, at) => (at === 2 ? `-${line}\n+${ending}` : ` ${line}`))
    .join("\n")}\n`;
  const lineEnd = await proposeFor(dryRun, selection, withReturn, "");
  await dryRun.apply(lineEnd.id!, ["guard-1"].slice(0, lineEnd.guards?.length));
  assert.equal((await readFile(join(root, "app.ts"), "utf8")).split("\n")[2], ending);
});

test("a filter driver of the user's settings or of the attributes of the checkout does not run, and blobs are raw", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  const home = await temporaryWorkspace(t, "studio-home-");
  const ran = join(home, "ran");
  // A filter that large-file tools install: it changes what is cleaned into the tree, and what is smudged into a file.
  await writeFile(
    join(home, ".gitconfig"),
    `[filter "probe"]\n\tclean = sh -c 'touch ${ran}; sed s/payload/POINTER/'\n\tsmudge = sh -c 'touch ${ran}; sed s/POINTER/payload/'\n\trequired = true\n`,
  );
  await writeFile(join(root, ".gitattributes"), "*.dat filter=probe -text\n");
  await writeFile(join(root, "data.dat"), "payload\n");
  git(root, "add", "--", ".gitattributes", "data.dat");
  git(root, "commit", "--quiet", "-m", "A file with a filter");
  const raw = git(root, "hash-object", "--no-filters", "data.dat").trim();
  const environment = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");

  // A snapshot holds the blob as it is, in its tree and in its files.
  await snapshots(root, async ({ base, preview, tree }) => {
    for (const side of [base, preview]) {
      assert.equal(await readFile(join(side, "data.dat"), "utf8"), "payload\n");
      assert.equal(git(side, "rev-parse", ":data.dat").trim(), raw);
    }
    assert.equal(git(root, "rev-parse", `${tree}:data.dat`).trim(), raw);
  });
  const report = await proposeFor(dryRun, selection, changePolicy, "");
  assert.equal(report.status, "ready");
  await dryRun.apply(report.id!, ["guard-1"]);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source.replace("return true", "return false"));
  assert.equal(await readFile(join(root, "data.dat"), "utf8"), "payload\n");
  assert.equal(git(root, "hash-object", "--no-filters", "data.dat").trim(), raw);
  // No driver ran in any of it.
  await assert.rejects(access(ran), /ENOENT/);

  // A file that a driver filters is judged on its blob, which is no code: a patch of it is not applied.
  const touched = await proposeFor(
    dryRun,
    selection,
    "diff --git a/data.dat b/data.dat\n--- a/data.dat\n+++ b/data.dat\n@@ -1 +1 @@\n-payload\n+changed\n",
    "",
  );
  assert.ok(touched.conformance?.unexpected.some((line) => line.startsWith("data.dat")));
  await assert.rejects(dryRun.apply(touched.id!, []), /does not conform|approve/i);
  await assert.rejects(access(ran), /ENOENT/);
});

test("a dry run leaves the index and the objects of the checkout as they were", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "untracked.txt"), "not added\n");
  git(root, "add", "app.ts");
  const before = await kept(root);

  await proposeFor(dryRun, selection, changePolicy, "");

  assert.deepEqual(await kept(root), before);
  assert.equal(git(root, "status", "--porcelain=v1"), "?? untracked.txt\n");
});

test("a snapshot holds the tree of the workspace, and what an analysis reads that Git does not keep, and goes away", async (t) => {
  const { root } = await checkout(t);
  const outside = await temporaryWorkspace(t, "studio-dry-run-outside-");
  await mkdir(join(root, "pkg/dist"), { recursive: true });
  await writeFile(join(root, "pkg/package.json"), JSON.stringify({ name: "own", exports: { ".": "./dist/index.js" } }));
  await writeFile(join(root, "pkg/dist/index.js"), "export {};\n");
  await writeFile(join(root, ".gitignore"), "node_modules\nignored.txt\ndist\n");
  await mkdir(join(root, "node_modules/@scope"), { recursive: true });
  await symlink("../pkg", join(root, "node_modules/own"));
  await symlink(outside, join(root, "node_modules/@scope/outside"));
  await writeFile(join(root, "untracked.ts"), "export {};\n");
  git(root, "add", "pkg/package.json");

  let scratch = "";
  await snapshots(root, async ({ base, preview, head, tree }) => {
    scratch = base;
    assert.equal(head, git(root, "rev-parse", "HEAD").trim());
    for (const side of [base, preview]) {
      assert.equal(await readFile(join(side, "app.ts"), "utf8"), source);
      assert.equal(await readFile(join(side, "untracked.ts"), "utf8"), "export {};\n");
      assert.equal(git(side, "write-tree").trim(), tree);
      // The packages that the workspace holds are read from the snapshot, the others where they are installed.
      assert.equal(await realpath(join(side, "node_modules/own")), join(await realpath(side), "pkg"));
      assert.equal(await realpath(join(side, "node_modules/@scope/outside")), await realpath(outside));
      assert.equal(await readlink(join(side, "pkg/dist")), join(await realpath(root), "pkg/dist"));
    }
  });
  await assert.rejects(lstat(scratch), /ENOENT/);
});

/** The cards of the policy, proposed and approved through the tools; the ID of the architecture. */
async function toolArchitecture(client: Awaited<ReturnType<typeof connectStudioIn>>["client"], selection: object) {
  const proposed = await client.callTool({
    name: "blueprint_propose_architecture",
    arguments: { ...selection, summary: "", cards: [policyCard] },
  });
  const { id } = proposed.structuredContent as { id: string };
  await client.callTool({ name: "blueprint_approve_architecture", arguments: { id } });
  return id;
}

test("the tools dry-run a patch of the workspace of the server, and apply it with its approvals", async (t) => {
  const { root, selection } = await checkout(t);
  const { client, errors } = await connectStudioIn(root);
  t.after(() => client.close());

  const none = await client.callTool({ name: "blueprint_status", arguments: selection });
  assert.deepEqual(none.structuredContent, { status: "none" });
  const architecture = await toolArchitecture(client, selection);
  const proposed = await client.callTool({
    name: "blueprint_propose",
    arguments: { ...selection, patch: changePolicy, summary: "Refuse everything", architecture },
  });
  const report = proposed.structuredContent as { id: string; status: string; guards: { id: string }[] };
  assert.equal(report.status, "ready");
  assert.deepEqual(
    report.guards.map(({ id }) => id),
    ["guard-1"],
  );
  const status = await client.callTool({ name: "blueprint_status", arguments: selection });
  assert.equal((status.structuredContent as { id: string }).id, report.id);

  const refused = await client.callTool({ name: "blueprint_apply", arguments: { id: report.id, approvedGuards: [] } });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /Approve each guard change/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
  const applied = await client.callTool({
    name: "blueprint_apply",
    arguments: { id: report.id, approvedGuards: ["guard-1"] },
  });
  assert.deepEqual(applied.structuredContent, { status: "applied", id: report.id, files: ["app.ts"] });
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source.replace("return true", "return false"));
  assert.deepEqual(errors, []);
});

test("a tool that cannot dry-run says why", async (t) => {
  const plain = await temporaryWorkspace(t, "studio-dry-run-server-");
  const { client } = await connectStudioIn(plain);
  t.after(() => client.close());

  await writeFile(join(plain, "app.ts"), source);
  const { structuredContent } = await applicationGraph(plain);
  assert.ok("selectedApplicationId" in structuredContent && structuredContent.selectedApplicationId);
  const selection = { applicationId: structuredContent.selectedApplicationId };
  const architecture = await toolArchitecture(client, selection);
  const refused = await client.callTool({
    name: "blueprint_propose",
    arguments: { ...selection, patch: changePolicy, summary: "", architecture },
  });

  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /needs a Git checkout/);
});
