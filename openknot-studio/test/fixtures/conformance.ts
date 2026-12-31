import type { Selection } from "../../src/application-graph.ts";
import type { Conformance } from "../../src/architecture.ts";
import type { Inspection } from "../../src/blueprint-diff.ts";
import { changedCharacters, uncoveredLines } from "../../src/code-coverage.ts";
import { diffInChild, inspectSelection } from "../../src/plan-analysis.ts";
import type { Decision, PlanContext } from "../../src/plan.ts";
import { decide, planContext } from "../../src/plan.ts";
import { snapshot, withChanges } from "../../src/snapshots.ts";
import { withStaticTargets } from "../../src/static-graph.ts";
import { texts } from "../../src/texts/index.ts";
import { containerSelections, targetSelection } from "./containers.ts";
import { decisionsOf, policyKnot } from "./plan.ts";
import type { PlannedKnot } from "./plan.ts";
import { temporaryWorkspace, workspaceTemplates } from "./workspace.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

/** What a patch does that no knot says: the changes of the graph, and then the lines outside the knots, each where it is. */
export const strays = (
  { unexpected, outside }: Pick<Conformance, "unexpected" | "outside"> = { unexpected: [], outside: [] },
) => [
  ...unexpected.map(({ text }) => text),
  ...outside.flatMap(({ path, lines }) =>
    (lines.length ? lines.map((line) => [line]) : [[]]).map((each) =>
      texts.architecture.outside({ path, lines: each }),
    ),
  ),
];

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
  const { extra, app, appFile, selects } = JSON.parse(key) as {
    extra: Record<string, string>;
    app: string;
    appFile: string;
    selects: Selects;
  };
  await writeFile(join(root, ".gitignore"), "node_modules\n");
  for (const [path, text] of Object.entries({ [appFile]: app, ...extra })) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git(root, "init", "--quiet");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Base");
  return selects === "target" ? targetSelection(root) : (await containerSelections(root)).selection;
});

/** What a checkout is tested with: the container of its launch, or, when it has no launch, its Flow or Behavior. */
type Selects = "container" | "target";

export async function checkout(
  t: TestContext,
  extra: Record<string, string> = {},
  app = base,
  appFile = "app.ts",
  selects: Selects = "container",
) {
  const { root, made: selection } = await repositories(t, JSON.stringify({ extra, app, appFile, selects }));
  return { root, selection };
}

/** The patch of what is done to a checkout, new files included; the checkout is as it was after. */
export async function patchFrom(root: string, work: () => Promise<void> | void) {
  await work();
  git(root, "add", "--all");
  const patch = git(root, "diff", "--cached", "--find-renames", "--binary", "HEAD");
  git(root, "reset", "--quiet", "--hard", "HEAD");
  return patch;
}

/** The patch that rewrites the file `file`, which holds `text`, as `edit` says, and adds the files of `extra`. */
export const patchOf = (
  root: string,
  edit: (text: string) => string,
  text = base,
  file = "app.ts",
  extra: Record<string, string> = {},
) =>
  patchFrom(root, async () => {
    for (const [path, content] of Object.entries({ [file]: edit(text), ...extra })) {
      await mkdir(join(root, dirname(path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
  });

/** How a workspace that a patch is made in agrees with a plan of the knots, or of what is decided on its graph; the workspace is as it was after. */
export async function judge(
  root: string,
  selection: Selection,
  patch: string,
  planned: readonly PlannedKnot[] | ((context: PlanContext) => Decision[]) = [policyKnot],
) {
  const { graph, references } = await inspectSelection(root, selection);
  const context = planContext(graph, references);
  const plan = decide(context, [], typeof planned === "function" ? planned(context) : decisionsOf(context, planned));
  assert.ok("architecture" in plan, JSON.stringify(plan));
  const kept = await mkdtemp(join(tmpdir(), "studio-kept-"));
  const apply = (...args: string[]) =>
    execFileSync("git", ["-C", root, "apply", ...args, "-"], { input: patch, stdio: "pipe" });
  try {
    const before = await snapshot(root, kept);
    apply();
    return await withChanges(root, before, async ({ base, preview, files, patch }) => {
      const { judged, ...told } = await diffInChild(
        {
          base,
          preview,
          project: root,
          selection,
          files,
          architecture: { knots: plan.architecture },
          patch,
          wiring: false,
        },
        new AbortController().signal,
      );
      assert.ok(judged, "the knots mean on the snapshot what they mean in the workspace");
      return { ...told, files, conformance: judged };
    });
  } finally {
    apply("-R");
    await rm(kept, { recursive: true, force: true });
  }
}

/** What the patch does that no knot says is told. */
export async function strayed(
  t: TestContext,
  edit: (text: string) => string,
  unexpected: string[],
  knots: PlannedKnot[] = [policyKnot],
  extra: Record<string, string> = {},
) {
  const { root, selection } = await checkout(t, extra);
  const report = await judge(root, selection, await patchOf(root, edit), knots);
  assert.deepEqual(strays(report.conformance), unexpected);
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

/** The lines of a patch that no knot covers, when a file is `before` and then `after`, and the knot is the declaration `const knot`. */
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
  const knotSpan = (text: string) => {
    const start = text.indexOf("const knot");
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
          const knot = knotSpan(text);
          if (path === file && offset >= knot.startOffset && offset < knot.endOffset) {
            return [{ key: "knot", standing: "knot" as const, span: knot }];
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
        knots: (side: "base" | "preview") => [knotSpan(side === "base" ? before : after)],
        inspection,
      };
      for (const side of ["base", "preview"] as const) {
        const { root, inspect } = inspection(side);
        assert.ok(inspect.sourceFile(join(root, file)), `the ${side} side reads ${file}`);
      }
      uncovered = uncoveredLines(
        changedCharacters({ runs: [], pairs: [{ base: file, preview: file }] }, inspection),
        world,
      ).length;
    },
    extra,
  );
  return uncovered;
}
