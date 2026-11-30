import { applicationGraph } from "../../src/application-graph.ts";
import { DryRun } from "../../src/dry-run.ts";
import { workspaceTemplates } from "./workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

export const source = `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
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

export const lines = source.split("\n");

/** The patch that replaces a line of the app, with the three lines around it that a patch holds. */
export const replaceLine = (number: number, text: string) =>
  `diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -${number - 2},7 +${number - 2},7 @@\n` +
  `${lines
    .slice(number - 3, number + 4)
    .map((line, at) => (at === 2 ? `-${line}\n+${text}` : ` ${line}`))
    .join("\n")}\n`;

/** The guard that allows everything now refuses everything: a change of a guard, which is approved by its ID. */
export const changePolicy = replaceLine(3, "const policy = guard()({ run() { return false; } });");

export const addFile = (path: string, text: string) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${text}\n`;

export const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    encoding: "utf8",
    stdio: "pipe",
  });

/** The checkout of the app, made once for the file, in a workspace where the OpenKnot packages resolve to this checkout. */
export const checkouts = workspaceTemplates("studio-dry-run-", async (root) => {
  await writeFile(join(root, ".gitignore"), "node_modules\nignored.txt\n");
  await writeFile(join(root, "app.ts"), source);
  git(root, "init", "--quiet");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Base");
  const selected = (await applicationGraph(root)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  return { applicationId: selected.selectedApplicationId };
});

/** A copy of the checkout of the app, which is the test's own. */
export async function checkout(t: TestContext) {
  const { root, made: selection } = await checkouts(t, "app");
  return { root, selection, dryRun: new DryRun(root) };
}

/** What the checkout keeps that a dry run must not touch: its index and its objects. */
export async function kept(root: string) {
  const files = async (folder: string): Promise<string[]> =>
    (await readdir(folder, { withFileTypes: true })).flatMap((entry) =>
      entry.isDirectory() ? [] : [join(folder, entry.name)],
    );
  const objects = join(root, ".git/objects");
  const loose = (await readdir(objects, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && /^[0-9a-f]{2}$/.test(entry.name),
  );
  return {
    index: createHash("sha256")
      .update(await readFile(join(root, ".git/index")))
      .digest("hex"),
    modified: (await stat(join(root, ".git/index"))).mtimeMs,
    objects: (await Promise.all(loose.map((entry) => files(join(objects, entry.name))))).flat().sort(),
  };
}

/** The card of the change that most patches here make: the guard `policy` is modified. */
export const policyCard = {
  action: "modify",
  kind: "guard",
  name: "policy",
  description: "Changes the policy.",
  target: { kind: "guard", name: "policy" },
} as const;

/** An approved architecture of the cards of a selection; the ID of it. */
export async function approvedArchitecture(
  dryRun: DryRun,
  selection: { applicationId: string },
  cards: readonly unknown[],
) {
  const proposed = await dryRun.proposeArchitecture(selection, "", cards as never);
  assert.ok("report" in proposed, JSON.stringify(proposed));
  await dryRun.approveArchitecture(proposed.report.id!);
  return proposed.report.id!;
}

/** The dry run of a patch for an architecture that was approved for it, which is the policy by default. */
export async function proposeFor(
  dryRun: DryRun,
  selection: { applicationId: string },
  patch: string,
  summary: string,
  cards: readonly unknown[] = [policyCard],
) {
  return dryRun.propose(selection, patch, summary, await approvedArchitecture(dryRun, selection, cards));
}

/** The patch that rewrites the app of a checkout as `edit` says, and adds the files of `extra`; the checkout is as it was after. */
export async function patchOf(root: string, edit: (text: string) => string, extra: Record<string, string> = {}) {
  await writeFile(join(root, "app.ts"), edit(source));
  for (const [path, text] of Object.entries(extra)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), text);
    git(root, "add", "--intent-to-add", path);
  }
  const patch = git(root, "diff");
  git(root, "reset", "--quiet");
  for (const path of Object.keys(extra)) {
    await rm(join(root, path));
  }
  git(root, "checkout", "--quiet", "app.ts");
  return patch;
}

export const rename =
  "const rename = command()({ run() { return 2; } });\nconst renameEndpoint = expose({ handler: rename });\n";

export const wire = (text: string, input = "renameEndpoint") =>
  text.replace("inputs: [endpoint, receiver]", `inputs: [endpoint, receiver, ${input}]`);

export const cards = [
  { action: "add", kind: "command", name: "rename", description: "Renames a role." },
  {
    action: "add",
    kind: "expose",
    name: "renameEndpoint",
    description: "Serves the rename.",
    links: [{ to: "rename", relation: "handler" }],
  },
  {
    action: "modify",
    kind: "app",
    name: "App",
    description: "Takes the endpoint.",
    target: { kind: "app", name: "App" },
    links: [{ to: "renameEndpoint", relation: "inputs" }],
  },
] as const;

/** The cards of a change, approved, and the dry run of a patch for them. */
export const implement = async (
  dryRun: DryRun,
  selection: { applicationId: string },
  patch: string,
  list: readonly unknown[] = cards,
) => proposeFor(dryRun, selection, patch, "Implement", list);

export const ends = (text: string) => ({
  crlf: (text.match(/\r\n/g) ?? []).length,
  lf: (text.match(/(?<!\r)\n/g) ?? []).length,
});
