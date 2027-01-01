import { packageReach } from "../src/package-reach.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const root = "/workspace";
const directories = ["app", "a", "b", "lib", "tools"].map((name) => `${root}/${name}`);
const [app, a, b, lib, tools] = directories as [string, string, string, string, string];
/** The package of a path: the folder of these that it is in, or the workspace. */
const packageOf = (path: string) => directories.find((directory) => path.startsWith(`${directory}/`)) ?? root;
const dependencies = new Map([
  [app, new Set([a])],
  [a, new Set<string>()],
  [b, new Set<string>()],
  [lib, new Set<string>()],
]);
const closure = (directory: string) => {
  const found = new Set([directory]);
  for (const next of found) {
    for (const dependency of dependencies.get(next) ?? []) {
      found.add(dependency);
    }
  }
  return found;
};
const reach = packageReach({
  root,
  packageOf,
  // A file of `a` names a path in `lib`, and a file of `b` names the package of `lib` itself.
  leads: new Map([
    [`${a}/src/flow.ts`, new Set([`${lib}/src/errors`, `${a}/src/ports`, `${root}/node_modules/zod/package.json`])],
    [`${b}/src/flow.ts`, new Set([`${lib}/package.json`])],
  ]),
  // The files of `a` are read in a program that lists a declaration of `tools`.
  configured: new Map([
    [`${a}/src/flow.ts`, { path: `${a}/tsconfig.json`, listed: new Set([`${a}/src/flow.ts`, `${tools}/types.d.ts`]) }],
  ]),
  dependencies,
  closure,
  packages: new Set([root, ...directories]),
});
const sorted = (found: Iterable<string>) => [...found].sort();

test("a package is changed by what its manifest depends on, what its files name and what its configuration lists", () => {
  assert.deepEqual(sorted(reach.held([a])), sorted([a, lib, tools]));
  assert.deepEqual(sorted(reach.held([app])), sorted([app, a, lib, tools]));
  assert.deepEqual(sorted(reach.held([b])), sorted([b, lib]));
  // What a package lists or names is not changed by it, and what is installed is no package of the workspace.
  assert.deepEqual(sorted(reach.held([tools])), [tools]);
  assert.deepEqual(sorted(reach.held([lib])), [lib]);
});

test("a change of a package is seen in every package that leads to it", () => {
  assert.deepEqual(sorted(reach.holders([lib])), sorted([lib, a, b, app]));
  assert.deepEqual(sorted(reach.holders([tools])), sorted([tools, a, app]));
  assert.deepEqual(sorted(reach.holders([b])), [b]);
});

test("a target is described from the packages that depend on its own, with what they depend on and lead to", () => {
  // `app` depends on `a` by its manifest: the graph of a target of `a` declares what `app` declares.
  assert.deepEqual(sorted(reach.of(a)), sorted([a, app, lib, tools]));
  assert.deepEqual(sorted(reach.of(b)), sorted([b, lib]));
  // No manifest depends on `lib`: what names its files is not a package that its graph declares.
  assert.deepEqual(sorted(reach.of(lib)), [lib]);
});

test("a path that changed is a change of its package, and a folder of every package with a configuration above it", () => {
  const file = "1:2:3";
  assert.deepEqual(sorted(reach.touched([[`${lib}/src/errors.ts`, file]])!), [lib]);
  assert.deepEqual(sorted(reach.touched([[`${b}/test/flow.test.ts`, file]])!), [b]);
  // Something appeared in a folder, or is gone: a file that is there now may be one that the configuration above it lists.
  assert.deepEqual(sorted(reach.touched([[`${a}/src`, "folder:1:2"]])!), [a]);
  assert.deepEqual(sorted(reach.touched([[`${tools}/more`, "folder:1:2"]])!), [tools]);
  assert.deepEqual(sorted(reach.touched([])!), []);
});

test("what a change of a manifest, of a configuration, or of a path outside the workspace or installed in it changes is not told", () => {
  const file = "1:2:3";
  for (const path of [
    `${a}/package.json`,
    `${a}/tsconfig.json`,
    `${root}/pnpm-lock.yaml`,
    "/elsewhere/index.ts",
    `${root}/node_modules/zod/index.d.ts`,
    `${a}/node_modules`,
  ]) {
    assert.equal(reach.touched([[path, file]]), undefined, path);
  }
});
