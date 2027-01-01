import { projectsOf } from "../src/projects.ts";
import { git } from "./fixtures/conformance.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("the folders of a project are the checkouts of its repository that are still there, whichever of them is named", async (t) => {
  const top = await realpath(await temporaryWorkspace(t, "studio-projects-"));
  const [shop, roles, gone, plain] = ["shop", "roles", "gone", "plain"].map((name) => join(top, name)) as [
    string,
    string,
    string,
    string,
  ];
  await Promise.all([mkdir(shop), mkdir(plain)]);
  git(shop, "init", "-q");
  git(shop, "commit", "-q", "--allow-empty", "-m", "start");
  for (const [branch, folder] of [
    ["roles", roles],
    ["gone", gone],
  ] as const) {
    git(shop, "worktree", "add", "-q", "-b", branch, folder);
  }
  await rm(gone, { recursive: true });

  assert.deepEqual(await projectsOf([]), []);
  // The main checkout is first, and a project that two folders are of is there once.
  assert.deepEqual(await projectsOf([roles, plain, shop]), [[shop, roles], [plain]]);
  assert.deepEqual(await projectsOf([plain, gone, roles]), [[plain], [shop, roles]]);
  // A folder inside a checkout is one of its project too.
  const inside = join(shop, "packages");
  await mkdir(inside);
  assert.deepEqual(await projectsOf([inside, shop]), [[shop, roles, inside]]);
  assert.deepEqual(await projectsOf([shop, inside]), [[shop, roles, inside]]);
});

test("the main folder of a submodule is its checkout, and not its Git directory in the repository that has it", async (t) => {
  const top = await realpath(await temporaryWorkspace(t, "studio-projects-"));
  const [vendor, shop, linked, bare] = ["vendor", "shop", "linked", "bare"].map((name) => join(top, name)) as [
    string,
    string,
    string,
    string,
  ];
  for (const folder of [vendor, shop]) {
    await mkdir(folder);
    git(folder, "init", "-q");
    git(folder, "commit", "-q", "--allow-empty", "-m", "start");
  }
  git(shop, "-c", "protocol.file.allow=always", "submodule", "add", "-q", vendor, "vendor");
  const submodule = join(shop, "vendor");
  assert.deepEqual(await projectsOf([submodule]), [[submodule]]);
  git(submodule, "worktree", "add", "-q", "--detach", linked);
  assert.deepEqual(await projectsOf([linked]), [[submodule, linked]]);

  // A bare repository has no main folder.
  git(vendor, "clone", "-q", "--bare", vendor, bare);
  await rm(vendor, { recursive: true });
  git(bare, "worktree", "add", "-q", "--detach", vendor);
  assert.deepEqual(await projectsOf([vendor]), [[vendor]]);
});
