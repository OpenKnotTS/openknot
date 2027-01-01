import { PlanStore, projectRoot, readScreen, readScreens, writeScreen } from "../src/plans.ts";
import type { PlanRecord } from "../src/plans.ts";
import { studioDirectory } from "../src/settings-file.ts";
import { texts } from "../src/texts/index.ts";
import "./fixtures/studio.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, realpath, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { suite, test } from "node:test";
import { promisify } from "node:util";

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
    const first = await store.write(undefined, record(id));
    assert.deepEqual(await store.read(id), first);
    const second = await store.write(first, record(id, "Closing roles"));
    assert.deepEqual([first.revision, second.revision, second.title], [1, 2, "Closing roles"]);
    // It is the user's, and nothing is left beside it.
    const folder = store.folder(id);
    assert.ok(folder.startsWith(studioDirectory()));
    assert.deepEqual(await readdir(folder), ["plan.json"]);
    assert.equal((await stat(join(folder, "plan.json"))).mode & 0o077, 0);
  });

  test("what is written on a plan that was written since it was read is refused, and drops nothing", async (t) => {
    const root = await temporaryWorkspace(t, "studio-plans-");
    // Two servers have a store each.
    const [store, other] = [new PlanStore(root), new PlanStore(root)];
    const id = randomUUID();
    const first = await store.write(undefined, record(id));
    const second = await other.write(first, record(id, "Closing roles"));
    const refused = { message: texts.plans.changedSince };
    await assert.rejects(store.write(first, record(id, "Late")), refused);
    await assert.rejects(store.write(undefined, record(id, "Begun again")), refused);
    // Of those that write at the same time one is first, and the others are told.
    const titles = Array.from({ length: 5 }, (_, at) => `Title ${at}`);
    const written = await Promise.allSettled(titles.map((title) => store.write(second, record(id, title))));
    assert.deepEqual(
      written.map(({ status }) => status),
      ["fulfilled", ...titles.slice(1).map(() => "rejected")],
    );
    assert.deepEqual([(await store.read(id))?.title, (await store.read(id))?.revision], ["Title 0", 3]);
  });

  test("what several servers write at the same time is all kept, or is refused", async (t) => {
    const root = await temporaryWorkspace(t, "studio-plans-");
    const id = randomUUID();
    const store = new PlanStore(root);
    await store.write(undefined, record(id));
    const server = `
      const { PlanStore } = await import(${JSON.stringify(import.meta.resolve("../src/plans.ts"))});
      const store = new PlanStore(process.argv[1]);
      let kept = 0;
      for (let at = 0; at < 60; at++) {
        const from = await store.read(process.argv[2]);
        await store.write(from, from).then(() => kept++, () => {});
      }
      console.log(kept);`;
    const run = promisify(execFile);
    const written = await Promise.all(
      Array.from({ length: 3 }, () => run(process.execPath, ["--input-type=module", "-e", server, root, id])),
    );
    const kept = written.reduce((sum, { stdout }) => sum + Number(stdout), 0);
    assert.ok(kept >= 60);
    assert.equal((await store.read(id))?.revision, 1 + kept);
    assert.deepEqual(await readdir(store.folder(id)), ["plan.json"]);
  });

  test("a file that a server held when it was ended is written again, once nobody can hold it any more", async (t) => {
    const store = new PlanStore(await temporaryWorkspace(t, "studio-plans-"));
    const id = randomUUID();
    const first = await store.write(undefined, record(id));
    const lock = join(store.folder(id), "plan.json.lock");
    await writeFile(lock, "");
    await utimes(lock, new Date(), new Date(Date.now() - 60_000));
    assert.equal((await store.write(first, record(id, "Closing roles"))).revision, 2);
    assert.deepEqual(await readdir(store.folder(id)), ["plan.json"]);
  });

  test("the plans that are not done are told, the last one first, of this workspace alone", async (t) => {
    const store = new PlanStore(await temporaryWorkspace(t, "studio-plans-"));
    const open = async (of = store) => (await of.open()).plans.map(({ id }) => id);
    assert.deepEqual(await open(), []);
    const [one, two, done, flow] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await store.write(undefined, { ...record(done), done: true });
    // A chat that only showed a flow planned nothing.
    await store.write(undefined, { ...record(flow), knots: [] });
    for (const id of [one, two, one]) {
      await store.write(await store.read(id), record(id));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.deepEqual(await open(), [one, two]);
    // A plan that cannot be read hides no other, and is told.
    await writeFile(join(store.folder(one), "plan.json"), "{}");
    assert.deepEqual(await open(), [two]);
    assert.deepEqual((await store.open()).unread, [one]);
    assert.deepEqual(await open(new PlanStore(await temporaryWorkspace(t, "studio-plans-"))), []);
  });

  test("what several chats show at the same time is all kept, and what one shows again takes the place of what it showed", async (t) => {
    const directory = await temporaryWorkspace(t, "studio-screens-");
    const chats = Array.from({ length: 20 }, () => ({ directory, planId: randomUUID() }));
    await Promise.all([...chats, { directory }].map(writeScreen));
    const shown = async () => (await readScreens()).filter((screen) => screen.directory === directory);
    assert.equal((await shown()).length, 21);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const [chat] = chats;
    await writeScreen({ ...chat!, selection: { applicationId: "static:app" } });
    assert.deepEqual([(await shown()).length, (await shown())[0]?.planId], [21, chat!.planId]);
    assert.deepEqual((await readScreen(chat!))?.selection, { applicationId: "static:app" });
    assert.equal((await readScreen({ directory }))?.planId, undefined);
    assert.equal(await readScreen({ directory, planId: randomUUID() }), undefined);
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
    await store.write(undefined, record(id));
    await writeFile(join(store.folder(id), "plan.json"), "{}");
    await assert.rejects(store.read(id), /plan\.json is not valid/);
    await assert.rejects(store.read("../settings"), /No such plan/);
  });
});
