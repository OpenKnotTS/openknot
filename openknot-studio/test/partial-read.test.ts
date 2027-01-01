import { changes } from "../src/analysis-inputs.ts";
import type { Stamp } from "../src/analysis-inputs.ts";
import type { Graph } from "../src/graph.ts";
import { Uncovered, withStaticTargets } from "../src/static-graph.ts";
import type { ReadBefore, Target } from "../src/static-graph.ts";
import { files, workspace } from "./fixtures/discovery.ts";
import { packageManifest, packageUsing } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

const flowHeader = 'import { command, expose } from "@openknot-ts/flow";\n';
const wireHeader = `import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
`;
/** A package with a Flow of one exposure and a launch of it, which uses the operation of `lib`. */
const application = (name: string) => ({
  [`${name}/package.json`]: packageUsing(name, "lib"),
  [`${name}/flow.ts`]: `${flowHeader}${wireHeader}import { action } from "../lib/src.ts";
export const endpoint = expose({ handler: command()({ requirements: { action }, run() {} }) });
export const flow = provideFlow([endpoint]);`,
  [`${name}/main.ts`]: `${wireHeader}import { flow } from "./flow.ts";
runApplication(defineApplication({ modules: [flow] }));`,
});

/** A workspace of two applications that share a package, and one package that has nothing of them. */
async function packages(t: TestContext) {
  const root = await workspace(t, "studio-partial-");
  await files(root, {
    "lib/package.json": packageManifest({ name: "lib" }),
    "lib/src.ts": 'import { operation } from "@openknot-ts/behavior";\nexport const action = operation({});',
    ...application("a"),
    ...application("b"),
    "alone/package.json": packageManifest({ name: "alone" }),
    "alone/src.ts": `${flowHeader}export const lonely = expose({});`,
  });
  return root;
}

/** The graph and the containers of a target that a read holds, or the targets that a read is asked for when it does not hold it. */
type Described = { graph: Graph; containers: string[] } | { uncovered: string[] };
type Read = { targets: Target[]; whole: boolean; stamps: Stamp[]; described: Map<string, Described> };

/** What a read tells of every target: of all the workspace, or of what changed since another with the targets that are wanted. */
const read = (root: string, before?: ReadBefore) =>
  withStaticTargets(
    root,
    undefined,
    (targets, describe, _importers, _inspect, containersOf, inputs, _running, scope): Read => ({
      targets: structuredClone(targets),
      whole: scope.whole,
      stamps: inputs.stamps(),
      described: new Map(
        targets.map((target): [string, Described] => {
          try {
            return [
              target.application.id,
              {
                graph: structuredClone(describe(target)),
                containers: containersOf(target).map(({ target: launch }) => launch.application.id),
              },
            ];
          } catch (error) {
            if (!(error instanceof Uncovered)) {
              throw error;
            }
            return [target.application.id, { uncovered: error.targets }];
          }
        }),
      ),
    }),
    before,
  );
const idsOf = ({ targets }: Read) => targets.map(({ application }) => application.id);
const held = ({ described }: Read) => [...described].flatMap(([id, found]) => ("graph" in found ? [id] : []));
const since = (before: Read, ...wanted: string[]): ReadBefore => ({
  targets: before.targets,
  changed: [...changes(before.stamps)],
  wanted: () => wanted,
});

test("a read of the packages that a target is described from tells of it what a read of the workspace does", async (t) => {
  const root = await packages(t);
  const all = await read(root);
  assert.equal(all.whole, true);
  assert.deepEqual(idsOf(all), [
    "static:flow:a/flow.ts:flow:1",
    "static:app:a/main.ts:(module)::1",
    "static:package:alone/package.json:module",
    "static:flow:b/flow.ts:flow:1",
    "static:app:b/main.ts:(module)::1",
    "static:package:lib/package.json:module",
  ]);
  for (const id of idsOf(all)) {
    const part = await read(root, since(all, id));
    assert.equal(part.whole, false, id);
    assert.deepEqual(part.targets, all.targets, id);
    assert.deepEqual(part.described.get(id), all.described.get(id), id);
  }
});

test("a read holds the targets of the packages that it was opened for, and the others ask for a read of their own", async (t) => {
  const root = await packages(t);
  const all = await read(root);
  const flow = "static:flow:a/flow.ts:flow:1";
  const part = await read(root, since(all, flow));
  // The package that both applications use is read, and is described by a read that has every package that uses it.
  assert.deepEqual(held(part), [flow, "static:app:a/main.ts:(module)::1"]);
  assert.deepEqual(part.described.get("static:package:lib/package.json:module"), {
    uncovered: ["static:package:lib/package.json:module"],
  });
  assert.deepEqual(held(await read(root, since(all))), []);
  assert.deepEqual(
    held(await read(root, since(all, "static:package:lib/package.json:module"))),
    idsOf(all).filter((id) => !id.includes("alone")),
  );
});

test("what changed is read again in the packages that can see it, and the rest is what it was read as", async (t) => {
  const root = await packages(t);
  const all = await read(root);
  await files(root, {
    "alone/src.ts": `${flowHeader}export const lonely = expose({});\nexport const other = expose({});`,
    "alone/more.ts": `${flowHeader}${wireHeader}import { lonely } from "./src.ts";\nexport const gathered = provideFlow([lonely]);`,
  });
  const part = await read(root, since(all));
  const fresh = await read(root);
  assert.equal(part.whole, false);
  assert.deepEqual(part.targets, fresh.targets);
  assert.ok(idsOf(part).includes("static:flow:alone/more.ts:gathered:1"));
  // The package that changed is the one that is read: nothing leads to it, and it leads nowhere.
  assert.deepEqual(held(part), ["static:flow:alone/more.ts:gathered:1"]);
  assert.deepEqual(
    part.described.get("static:flow:alone/more.ts:gathered:1"),
    fresh.described.get("static:flow:alone/more.ts:gathered:1"),
  );

  // A change of what both applications use is seen in both, and a file that is gone is a change of its package.
  await files(root, {
    "lib/src.ts":
      'import { operation } from "@openknot-ts/behavior";\nexport const action = operation({});\nexport const second = operation({});',
  });
  await rm(join(root, "alone/more.ts"));
  const next = await read(root, since(part));
  const again = await read(root);
  assert.deepEqual(next.targets, again.targets);
  assert.deepEqual(held(next), idsOf(again));
  assert.deepEqual(next.described, again.described);
});

test("a change that cannot be placed is a read of all the workspace", async (t) => {
  const root = await packages(t);
  const all = await read(root);
  await files(root, { "alone/package.json": packageManifest({ name: "alone", private: true }) });
  const next = await read(root, since(all, "static:flow:a/flow.ts:flow:1"));
  assert.equal(next.whole, true);
  assert.deepEqual(next.described, (await read(root)).described);
});

test("a launch that can hold no node of a Flow's own is not asked for, and one of another package that wires it is", async (t) => {
  const root = await packages(t);
  await files(root, {
    "starter/package.json": packageUsing("starter", "a"),
    "starter/main.ts": `${wireHeader}import { flow } from "../a/flow.ts";\nrunApplication(defineApplication({ modules: [flow] }));`,
  });
  const all = await read(root);
  const flow = "static:flow:a/flow.ts:flow:1";
  const part = await read(root, since(all, flow));
  const containers = ["static:app:a/main.ts:(module)::1", "static:app:starter/main.ts:(module)::1"];
  assert.deepEqual(all.described.get(flow), part.described.get(flow));
  assert.deepEqual((part.described.get(flow) as { containers: string[] }).containers, containers);
  // The launch of the other application has the operation that both use, which is no node of this Flow's own.
  assert.ok(!held(part).includes("static:app:b/main.ts:(module)::1"));
});

const errorHeader =
  'import { error, failure, operation, success, unchanged } from "@openknot-ts/behavior";\nimport type { TypedError } from "@openknot-ts/behavior";\n';
const describing = '() => ({ message: "" })';

test("an error is the only definition of its type in the packages of the target, whatever another package defines", async (t) => {
  const root = await workspace(t, "studio-partial-errors-");
  await files(root, {
    "a/package.json": packageManifest({ name: "a" }),
    "a/src.ts": `${errorHeader}export const lost = error("Lost", ${describing});
export interface LostError extends TypedError<"Lost"> {}
export interface AwayError extends TypedError<"Away"> {}
declare const away: AwayError;
export const finding = operation<number, number>()({
  run: (n) => n === 1 ? failure(lost() as unknown as LostError) : n === 2 ? failure(away) : success({ output: unchanged(n) }),
});`,
    "other/package.json": packageManifest({ name: "other" }),
    "other/src.ts": `${errorHeader}export const lost = error("Lost", ${describing});\nexport const away = error("Away", ${describing});`,
  });
  const all = await read(root);
  const id = "static:package:a/package.json:module";
  const { graph } = all.described.get(id) as { graph: Graph };
  const node = (name: string) => graph.definitions.find(({ names }) => names.includes(name))!;
  const [away, lost] = node("finding").raises ?? [];
  // The package has one definition of the type, which another package has too, and none of a type that only the other has.
  assert.deepEqual([lost?.type, lost?.id, lost?.source?.file], ["Lost", node("lost").id, join(root, "a/src.ts")]);
  assert.deepEqual(away, { type: "Away" });
  assert.deepEqual((await read(root, since(all, id))).described.get(id), all.described.get(id));
});
