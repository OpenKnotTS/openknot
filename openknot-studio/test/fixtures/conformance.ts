import { applicationGraph } from "../../src/application-graph.ts";
import type { Inspection } from "../../src/blueprint-diff.ts";
import { changedCharacters, uncoveredLines } from "../../src/code-coverage.ts";
import { DryRun } from "../../src/dry-run.ts";
import { withStaticTargets } from "../../src/static-graph.ts";
import { temporaryWorkspace, workspaceTemplates } from "./workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

export const base = `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { command, expose, listener, publisher } from "@openknot-ts/flow";
import { guard } from "@openknot-ts/flow";
const policy = guard()({ run() { return true; } });
const outgoing = publisher<string>();
const handler = command()({ requirements: { outgoing }, run() { return \`ok\`; } });
const endpoint = expose({ guards: { access: policy }, handler });
const receiver = listener({ handler });
const transport = plug({ port: receiver, bind: () => ({}) });
const output = plug({ port: outgoing, bind: () => ({}) });
runApplication(defineApplication({ inputs: [endpoint, receiver], modules: [providePlugs([transport, output])] }));
`;

export const flip = (text: string) => text.replace("return true;", "return false;");

export const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    encoding: "utf8",
    stdio: "pipe",
  });

/** The repositories of the tests, made once for each base that a test asks for, and the target that each has. */
export const repositories = workspaceTemplates("studio-conformance-", async (root, key) => {
  const { extra, app } = JSON.parse(key) as { extra: Record<string, string>; app: string };
  await writeFile(join(root, ".gitignore"), "node_modules\n");
  await writeFile(join(root, "app.ts"), app);
  for (const [path, text] of Object.entries(extra)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git(root, "init", "--quiet");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Base");
  const selected = (await applicationGraph(root)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  return { applicationId: selected.selectedApplicationId };
});

export async function checkout(t: TestContext, extra: Record<string, string> = {}, app = base) {
  const { root, made: selection } = await repositories(t, JSON.stringify({ extra, app }));
  return { root, selection, dryRun: new DryRun(root) };
}

/** The patch that rewrites the app as `edit` says; the checkout is as it was after. */
export async function patchOf(root: string, edit: (text: string) => string, app = base) {
  await writeFile(join(root, "app.ts"), edit(app));
  const patch = git(root, "diff");
  git(root, "checkout", "--quiet", "app.ts");
  return patch;
}

export const policyCard = {
  action: "modify",
  kind: "guard",
  name: "policy",
  description: "Changes the policy.",
  target: { kind: "guard", name: "policy" },
};

/** The dry run of a patch for the cards, approved. */
export async function judge(dryRun: DryRun, selection: { applicationId: string }, patch: string, cards: unknown[]) {
  const proposed = await dryRun.proposeArchitecture(selection, "", cards as never);
  assert.ok("report" in proposed, JSON.stringify(proposed));
  await dryRun.approveArchitecture(proposed.report.id!);
  return dryRun.propose(selection, patch, "", proposed.report.id!);
}

/** What the patch does that no card says: it is `unexpected`, and it is not applied. */
export async function refused(
  t: TestContext,
  edit: (text: string) => string,
  unexpected: string[],
  cards: unknown[] = [policyCard],
  extra: Record<string, string> = {},
) {
  const { root, selection, dryRun } = await checkout(t, extra);
  const report = await judge(dryRun, selection, await patchOf(root, edit), cards);
  assert.deepEqual(report.conformance?.unexpected, unexpected);
  await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), base);
  return report;
}

/** Two workspaces, as a patch has them: the files of the baseline and of the proposed snapshot, both with their syntax trees. */
export async function sides(
  t: TestContext,
  before: Record<string, string>,
  after: Record<string, string>,
  use: (inspection: (side: "base" | "preview") => Inspection) => void | Promise<void>,
  /** What both have, and the analysis does not read. */
  extra: Record<string, string> = {},
) {
  const roots = [await temporaryWorkspace(t, "studio-before-"), await temporaryWorkspace(t, "studio-after-")] as const;
  for (const [root, files] of [
    [roots[0], before],
    [roots[1], after],
  ] as const) {
    for (const [file, text] of Object.entries({ ...files, ...extra })) {
      await writeFile(join(root, file), text);
    }
  }
  await withStaticTargets(
    roots[0],
    Object.keys(before).map((file) => join(roots[0], file)),
    (_targets, _describe, _importers, base) =>
      withStaticTargets(
        roots[1],
        Object.keys(after).map((file) => join(roots[1], file)),
        (_targets2, _describe2, _importers2, preview) =>
          use((side) =>
            side === "base"
              ? { root: roots[0], workspace: [roots[0]], inspect: base }
              : { root: roots[1], workspace: [roots[1]], inspect: preview },
          ),
      ),
  );
}

/** The lines of a patch that no card covers, when a file is `before` and then `after`, and the card is the declaration `const card`. */
export async function uncoveredBy(
  t: TestContext,
  file: string,
  before: string,
  after: string,
  wired: (text: string, line: number) => { start: number; end: number; call: [number, number] } | undefined = () =>
    undefined,
  extra: Record<string, string> = {},
) {
  let uncovered = -1;
  const cardSpan = (text: string) => {
    const start = text.indexOf("const card");
    const line = text.slice(0, start).split("\n").length;
    return { path: file, start: line, end: line, startOffset: start, endOffset: text.indexOf("\n", start) };
  };
  await sides(
    t,
    { [file]: before },
    { [file]: after },
    (inspection) => {
      const world = {
        holders: (side: "base" | "preview", path: string, offset: number) => {
          const text = side === "base" ? before : after;
          const card = cardSpan(text);
          if (path === file && offset >= card.startOffset && offset < card.endOffset) {
            return [{ key: "card", standing: "card" as const, span: card }];
          }
          const line = text.slice(0, offset).split("\n").length;
          const found = path === file ? wired(text, line) : undefined;
          return found
            ? [
                {
                  key: `n${line}`,
                  standing: "wired" as const,
                  span: {
                    path: file,
                    start: line,
                    end: line,
                    startOffset: found.start,
                    endOffset: found.end,
                    definition: { offset: found.call[0], endOffset: found.call[1] },
                  },
                },
              ]
            : [];
        },
        cards: (side: "base" | "preview") => [cardSpan(side === "base" ? before : after)],
        inspection,
      };
      uncovered = uncoveredLines(
        changedCharacters({ runs: [], pairs: [{ base: file, preview: file }] }, inspection),
        world,
      ).length;
    },
    extra,
  );
  return uncovered;
}
