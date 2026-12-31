import { nodeIdentity } from "../src/identity.ts";
import { makingIn } from "../src/making.ts";
import type { PlanKnot } from "../src/plan-knot.ts";
import { changedSince, snapshot, textThen } from "../src/snapshots.ts";
import { texts } from "../src/texts/index.ts";
import { git } from "./fixtures/conformance.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { suite, test } from "node:test";
import type { TestContext } from "node:test";

/** A knot of the plan: one with a file is there already, and a new one has none. */
const knot = (status: PlanKnot["status"], name: string, file?: string, renamed?: string): PlanKnot => ({
  status,
  kind: "command",
  name,
  links: [],
  description: "",
  ...(renamed === undefined ? {} : { renamed }),
  ...(file === undefined
    ? {}
    : {
        identity: nodeIdentity(
          { kind: "command", location: { file, line: 1, declaration: name } } as Parameters<typeof nodeIdentity>[0],
          undefined,
        )!,
      }),
});

const written = (name: string) => `export const ${name} = () => 1;\n`;
const left = (name: string) =>
  `export const ${name} = () => {\n  throw new Error("${texts.plan.placeholder}${name}");\n};\n`;

/** A workspace whose implementation starts at these files, none of them committed. What `write` writes was written `ago` milliseconds before now. */
async function starting(t: TestContext, files: Record<string, string>) {
  const root = await temporaryWorkspace(t, "studio-making-");
  const start = join(await temporaryWorkspace(t, "studio-making-start-"), "git");
  const write = async (file: string, text: string, ago = 3_600_000) => {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    const at = new Date(Date.now() - ago);
    await utimes(path, at, at);
  };
  git(root, "init", "--quiet");
  git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "--message", "base");
  for (const [file, text] of Object.entries(files)) {
    await write(file, text);
  }
  await snapshot(root, start);
  return { root, start, write };
}

suite("How far the knots of a plan are, by the files alone", () => {
  test("what is told is what changed since the implementation started, and the start stays as it was kept", async (t) => {
    const { root, start, write } = await starting(t, {
      "kept.ts": "kept\n",
      "edited.ts": "one\n",
      "gone.ts": "gone\n",
    });
    const kept = () => git(start, "ls-files", "--stage");
    const before = kept();
    assert.deepEqual(await changedSince(root, start), []);

    await write("edited.ts", "another\n");
    await write("new folder/added.ts", "added\n");
    await rm(join(root, "gone.ts"));
    // Written again as it was, and committed: neither is a change.
    await write("kept.ts", "kept\n", 0);
    git(root, "add", "kept.ts");
    git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--message", "kept");
    assert.deepEqual((await changedSince(root, start))?.sort(), ["edited.ts", "gone.ts", "new folder/added.ts"]);
    assert.deepEqual(
      [await textThen(start, "edited.ts"), await textThen(start, "new folder/added.ts")],
      ["one\n", undefined],
    );
    assert.equal(kept(), before);

    await rm(root, { recursive: true });
    assert.equal(await changedSince(root, start), undefined);
  });

  test("while it is wired a knot is made when its own declaration is another or is gone, and a new one when a file that is no test declares it", async (t) => {
    const { root, start, write } = await starting(t, {
      "src/both.ts": written("open") + written("close"),
      "src/drop.ts": written("drop") + written("stay"),
      "src/old.ts": written("old"),
    });
    const read = makingIn(root, start);
    const knots = [
      knot("modify", "open", "src/both.ts"),
      knot("modify", "close", "src/both.ts"),
      knot("remove", "drop", "src/drop.ts"),
      knot("modify", "old", "src/old.ts", "fresh"),
      knot("new", "added"),
    ];
    const waiting = knots.map(() => "waiting");
    assert.deepEqual(await read(knots, "wire"), waiting);

    // Another knot of the file, and a test, say nothing of a knot.
    await write("src/drop.ts", written("drop"));
    await write("src/old.ts", `${written("old")}${written("other")}`);
    await write("test/added.test.ts", written("added"));
    assert.deepEqual(await read(knots, "wire"), waiting);

    await write("src/both.ts", left("open") + written("close"));
    await write("src/drop.ts", written("stay"));
    await write("src/old.ts", written("fresh"));
    await write("src/added.ts", left("added"), 0);
    assert.deepEqual(await read(knots, "wire"), ["made", "waiting", "made", "made", "writing"]);

    await rm(join(root, "src/drop.ts"));
    assert.equal((await read(knots, "wire"))?.[2], "made");
  });

  test("a new event is declared by its type, beside an operation of the same file, and a word in a comment declares nothing", async (t) => {
    const { root, start, write } = await starting(t, {});
    const read = makingIn(root, start);
    const knots = [knot("new", "RoleRenamed"), knot("new", "RoleClosed"), knot("new", "rename"), knot("new", "ghost")];
    const events =
      'export interface RoleRenamed extends Event<"RoleRenamed"> {}\nexport type RoleClosed = Event<"RoleClosed">;\n';
    await write("src/rename.ts", `${events}/* const ghost is for later */\n${left("rename")}`);
    assert.deepEqual(await read(knots, "wire"), ["made", "made", "made", "waiting"]);
  });

  test("once the wiring is agreed a knot waits while its own placeholder is left, whatever else its file has", async (t) => {
    const { root, start, write } = await starting(t, {
      "src/open.ts": written("open"),
      "src/model.ts": written("model"),
    });
    const read = makingIn(root, start);
    const knots = [
      knot("modify", "open", "src/open.ts"),
      knot("modify", "model", "src/model.ts"),
      knot("new", "first"),
      knot("new", "second"),
    ];
    await write("src/open.ts", left("open"));
    await write("src/both.ts", left("first") + left("second"));
    assert.deepEqual(await read(knots, "code"), ["waiting", "made", "waiting", "waiting"]);

    await write("src/both.ts", written("first") + left("second"), 1_800_000);
    assert.deepEqual(await read(knots, "code"), ["waiting", "made", "made", "waiting"]);

    await write("src/open.ts", "export const open = () => 2;\n", 0);
    assert.deepEqual(await read(knots, "code"), ["writing", "made", "made", "waiting"]);
  });

  test("of the knots of one file only the one whose declaration was just written is being written", async (t) => {
    const { root, start, write } = await starting(t, {
      "src/all.ts": `${written("first")}\n${written("second")}\n${left("third")}`,
    });
    const read = makingIn(root, start);
    const knots = ["first", "second", "third"].map((name) => knot("modify", name, "src/all.ts"));
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const second = "export const second = () => {\n  const total = 2;\n  return total;\n};\n";
    // The file is seen for the first time: what it had before is what the implementation started with.
    await write("src/all.ts", `${written("first")}\n/** Counts. */\n${second}\n${left("third")}`, 0);
    assert.deepEqual(await read(knots, "code"), ["made", "writing", "waiting"]);

    // It is seen again: what it had before is what was read then, and what was written a while ago is made.
    t.mock.timers.tick(60_000);
    await write("src/all.ts", `${written("first")}\n${second}\n${written("third")}`, 0);
    assert.deepEqual(await read(knots, "code"), ["made", "made", "writing"]);
  });

  test("what could not be read of the start is read again, and is not what every later answer fails with", async (t) => {
    const { root, start } = await starting(t, { "app.ts": written("handler") });
    const making = makingIn(root, start);
    const object = git(root, "hash-object", "app.ts").trim();
    const path = join(start, ".git", "objects", object.slice(0, 2), object.slice(2));
    await rm(join(root, "app.ts"));
    await rename(path, `${path}.away`);
    await assert.rejects(making([knot("remove", "handler", "app.ts")], "wire"));
    await rename(`${path}.away`, path);
    assert.deepEqual(await making([knot("remove", "handler", "app.ts")], "wire"), ["made"]);
  });
});
