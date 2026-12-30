import { PlanStore, projectRoot } from "../src/plans.ts";
import type { PlanRecord } from "../src/plans.ts";
import { studioDirectory } from "../src/settings-file.ts";
import { texts } from "../src/texts/index.ts";
import "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { suite, test } from "node:test";

const record = (id: string, title = "Roles"): Omit<PlanRecord, "revision" | "updated"> => ({
  id,
  selection: { applicationId: "static:app" },
  title,
  knots: [{ status: "new", kind: "guard", name: "canClose", description: "Checks who may close.", links: [] }],
  questions: [],
  layers: [],
  done: false,
});

suite("The plans of a workspace", () => {
  test("a plan is read as it was written, and each writing of it is a revision", async (t) => {
    const store = new PlanStore(await temporaryWorkspace(t, "studio-plans-"));
    const id = randomUUID();
    assert.equal(await store.read(id), undefined);
    const first = await store.write(record(id));
    assert.deepEqual(await store.read(id), first);
    const second = await store.write(record(id, "Closing roles"));
    assert.deepEqual([first.revision, second.revision, second.title], [1, 2, "Closing roles"]);
    // It is the user's, and nothing is left beside it.
    const folder = store.folder(id);
    assert.ok(folder.startsWith(studioDirectory()));
    assert.deepEqual(await readdir(folder), ["plan.json"]);
    assert.equal((await stat(join(folder, "plan.json"))).mode & 0o077, 0);
  });

  test("the plans that are not done are told, the last one first, of this workspace alone", async (t) => {
    const store = new PlanStore(await temporaryWorkspace(t, "studio-plans-"));
    const open = async (of = store) => (await of.open()).map(({ id }) => id);
    assert.deepEqual(await open(), []);
    const [one, two, done, flow] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await store.write({ ...record(done), done: true });
    // A chat that only showed a flow planned nothing.
    await store.write({ ...record(flow), knots: [] });
    for (const id of [one, two, one]) {
      await store.write(record(id));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.deepEqual(await open(), [one, two]);
    // A plan that cannot be read hides no other.
    await writeFile(join(store.folder(one), "plan.json"), "{}");
    assert.deepEqual(await open(), [two]);
    assert.deepEqual(await open(new PlanStore(await temporaryWorkspace(t, "studio-plans-"))), []);
  });

  test("a folder is known by its real path, and what is no folder is told of", async (t) => {
    const root = await temporaryWorkspace(t, "studio-plans-");
    const link = join(await temporaryWorkspace(t, "studio-links-"), "link");
    await symlink(root, link);
    await writeFile(join(root, "file"), "");
    assert.equal(await projectRoot(link), await realpath(root));
    for (const directory of [".", join(root, "gone"), join(root, "file")]) {
      await assert.rejects(projectRoot(directory), { message: texts.plans.noFolder(directory) });
    }
  });

  test("a file that is no plan is told of with where it is, and an ID that is no plan's names no folder", async (t) => {
    const store = new PlanStore(await temporaryWorkspace(t, "studio-plans-"));
    const id = randomUUID();
    await store.write(record(id));
    await writeFile(join(store.folder(id), "plan.json"), "{}");
    await assert.rejects(store.read(id), /plan\.json is not a valid plan/);
    await assert.rejects(store.read("../settings"), /No such plan/);
  });
});
