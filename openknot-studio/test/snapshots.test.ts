import { patchRuns } from "../src/code-coverage.ts";
import { changesSince, snapshot, withChanges, withScratch } from "../src/snapshots.ts";
import type { Changes } from "../src/snapshots.ts";
import { texts } from "../src/texts/index.ts";
import { checkout, source } from "./fixtures/app.ts";
import { git } from "./fixtures/conformance.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { suite, test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

/** What the checkout keeps that a snapshot must not touch: its index, and the names of its objects. */
const kept = async (root: string) => ({
  index: createHash("sha256")
    .update(await readFile(join(root, ".git/index")))
    .digest("hex"),
  objects: (await readdir(join(root, ".git/objects"), { recursive: true })).sort(),
});

/** What `work` does to a checkout, told as a change of it, with `look` to look at both folders while they are there. */
async function changed(
  t: TestContext,
  root: string,
  work: () => Promise<unknown>,
  look: (changes: Changes) => Promise<unknown> = async () => undefined,
) {
  const folder = await temporaryWorkspace(t, "studio-kept-");
  const before = await snapshot(root, join(folder, "git"));
  await work();
  return withChanges(root, before, async (changes) => {
    await look(changes);
    return { files: changes.files, patch: changes.patch };
  });
}
const edit = async (
  root: string,
  change: (text: string) => string = (text) => text.replace("return 1;", "return 2;"),
) => {
  const path = join(root, "app.ts");
  await writeFile(path, change(await readFile(path, "utf8")));
};
const crlf = (text: string) => (text.match(/\r\n/g) ?? []).length;

suite("A workspace beside what it was", () => {
  test("the change is of the files as they are on disk, and the checkout keeps its index and its objects", async (t) => {
    const { root } = await checkout(t);
    // What is not committed when the snapshot is taken is no change, and nor is what the user's Git is told not to look at.
    await writeFile(join(root, "notes.md"), "before\n");
    await edit(root, (text) => text.replace("return true;", "return Date.now() > 0;"));
    git(root, "update-index", "--assume-unchanged", "app.ts");
    const before = await kept(root);
    const { files, patch } = await changed(
      t,
      root,
      async () => {
        await edit(root);
        await writeFile(join(root, "added.ts"), "export const added = 1;\n");
        await rm(join(root, "notes.md"));
      },
      async ({ base, preview }) => {
        assert.match(await readFile(join(base, "app.ts"), "utf8"), /Date\.now\(\) > 0.*\n[\s\S]*return 1;/);
        assert.match(await readFile(join(preview, "app.ts"), "utf8"), /return 2;/);
        assert.equal(await readFile(join(base, "notes.md"), "utf8"), "before\n");
      },
    );
    assert.deepEqual(files, [
      { status: "A", path: "added.ts" },
      { status: "M", path: "app.ts" },
      { status: "D", path: "notes.md" },
    ]);
    assert.doesNotMatch(patch, /^[-+].*Date\.now/m);
    assert.deepEqual(await kept(root), before);
  });

  test("a file says what it has against the snapshot, run by run, and a file that the snapshot does not have is all new", async (t) => {
    const { root } = await checkout(t);
    await writeFile(join(root, "notes.md"), "before\n");
    const dir = join(await temporaryWorkspace(t, "studio-kept-"), "git");
    await snapshot(root, dir);
    const lines = source.split("\n");
    // A line is written again, one is taken away, and one is added after the last.
    await edit(root, (text) => `${text.replace("return 1;", "return 2;").replace(`${lines[8]}\n`, "")}// end\n`);
    await writeFile(join(root, "added.ts"), "export const added = 1;\nexport const other = 2;\n");

    assert.deepEqual(await changesSince(root, dir, "app.ts"), [
      { at: 5, added: 1, removed: [lines[4]] },
      { at: 9, added: 0, removed: [lines[8]] },
      { at: 10, added: 1, removed: [] },
    ]);
    assert.deepEqual(await changesSince(root, dir, "added.ts"), [{ at: 1, added: 2, removed: [] }]);
    assert.deepEqual(await changesSince(root, dir, "notes.md"), []);
    // What Git ignores is in no snapshot, whether it was there before or not.
    await writeFile(join(root, "ignored.txt"), "generated\n");
    assert.deepEqual(await changesSince(root, dir, "ignored.txt"), []);
  });

  test("a snapshot that is taken again has nothing of the one before it", async (t) => {
    const { root } = await checkout(t);
    const dir = join(await temporaryWorkspace(t, "studio-kept-"), "git");
    await writeFile(join(root, "notes.md"), "before\n");
    await snapshot(root, dir);
    await writeFile(join(root, ".gitignore"), "node_modules\nnotes.md\n");
    const again = await snapshot(root, dir);
    assert.deepEqual(await withChanges(root, again, async ({ files }) => files), []);
  });

  test("what the workspace commits in the meantime is still a change of it", async (t) => {
    const { root } = await checkout(t);
    const { files } = await changed(t, root, async () => {
      await edit(root);
      git(root, "commit", "--quiet", "-am", "The work");
    });
    assert.deepEqual(files, [{ status: "M", path: "app.ts" }]);
  });

  test("line ends that the user's Git converts are no change, wherever it is told to", async (t) => {
    const attributes = "*.ts text eol=crlf\n";
    for (const [name, setup] of [
      ["the attributes of the checkout", (root: string) => writeFile(join(root, ".gitattributes"), attributes)],
      ["its own attributes", (root: string) => writeFile(join(root, ".git/info/attributes"), attributes)],
      ["core.autocrlf", async (root: string) => git(root, "config", "core.autocrlf", "true")],
    ] as const) {
      const { root } = await checkout(t);
      await setup(root);
      await rm(join(root, "app.ts"));
      git(root, "checkout", "--", "app.ts");
      assert.equal(crlf(await readFile(join(root, "app.ts"), "utf8")), 10, name);
      const { patch } = await changed(
        t,
        root,
        () => edit(root),
        async ({ base, preview }) => {
          for (const folder of [base, preview]) {
            assert.equal(crlf(await readFile(join(folder, "app.ts"), "utf8")), 10, name);
          }
        },
      );
      assert.equal(patch.split("\n").filter((line) => /^[-+][^-+]/.test(line)).length, 2, name);
    }
  });

  test("what Git ignores is no change, and is where the analysis reads it", async (t) => {
    const { root } = await checkout(t);
    await writeFile(join(root, ".git/my-ignore"), "local/\n");
    git(root, "config", "core.excludesFile", join(root, ".git/my-ignore"));
    await mkdir(join(root, "local"));
    await writeFile(join(root, "local/mine.ts"), "export const mine = 1;\n");
    const { files } = await changed(
      t,
      root,
      async () => {
        await edit(root);
        await writeFile(join(root, "local/mine.ts"), "export const mine = 2;\n");
      },
      async ({ preview }) =>
        assert.equal(await readFile(join(preview, "local/mine.ts"), "utf8"), "export const mine = 2;\n"),
    );
    assert.deepEqual(files, [{ status: "M", path: "app.ts" }]);
  });

  test("a mode that the user's Git does not track is no change", async (t) => {
    const { root } = await checkout(t);
    git(root, "config", "core.fileMode", "false");
    const { files } = await changed(t, root, () => chmod(join(root, "app.ts"), 0o755));
    assert.deepEqual(files, []);
  });

  test("the settings of the user do not change how a change is told", async (t) => {
    const { root } = await checkout(t);
    const lines = Array.from({ length: 40 }, (_, at) => (at === 38 ? "" : `// ${at}`));
    for (const name of ["a.txt", "b.txt"]) {
      await writeFile(join(root, name), [name, ...lines].join("\n"));
    }
    const vendor = await temporaryWorkspace(t, "studio-sub-");
    git(vendor, "init", "--quiet");
    git(vendor, "commit", "--quiet", "--allow-empty", "-m", "One");
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", vendor, "vendor");
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "Files");
    // The settings of the user are those of the home folder: what a checkout says of itself is not of the folders that are compared.
    const home = await temporaryWorkspace(t, "studio-home-");
    const { HOME, XDG_CONFIG_HOME } = process.env;
    t.after(() => {
      for (const [name, value] of Object.entries({ HOME, XDG_CONFIG_HOME })) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });
    const move = async () => {
      for (const name of ["a.txt", "b.txt"]) {
        await rm(join(root, name));
        await writeFile(join(root, `moved-${name}`), [name, "new", ...lines, "new"].join("\n"));
      }
      git(join(root, "vendor"), "commit", "--quiet", "--allow-empty", "-m", "Two");
    };
    const settings = `[diff]
      noprefix = true
      mnemonicPrefix = true
      renames = false
      renameLimit = 1
      submodule = log
      suppressBlankEmpty = true
      orderFile = missing
      context = 0
    [color]
      ui = always
    [core]
      abbrev = 4
    `;
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    await writeFile(join(home, ".gitconfig"), settings);
    const { files, patch } = await changed(t, root, move);
    assert.deepEqual(files, [
      { status: "R", from: "a.txt", path: "moved-a.txt" },
      { status: "R", from: "b.txt", path: "moved-b.txt" },
      { status: "M", path: "vendor" },
    ]);
    const { runs } = patchRuns(patch, files);
    assert.deepEqual(
      runs.map(({ base, preview }) => [base?.start, preview?.path, preview?.start]),
      [
        [undefined, "moved-a.txt", 2],
        [41, "moved-a.txt", 42],
        [undefined, "moved-b.txt", 2],
        [41, "moved-b.txt", 42],
        [1, "vendor", 1],
      ],
    );
    assert.ok(!patch.includes("\u001b"));
  });

  test("no program of the user's Git runs, and a file that one would convert is read as it is", async (t) => {
    const { root } = await checkout(t);
    const home = await temporaryWorkspace(t, "studio-home-");
    const ran = join(home, "ran");
    for (const [name, sed] of [
      ["clean", "s/payload/POINTER/"],
      ["smudge", "s/POINTER/payload/"],
    ] as const) {
      git(root, "config", `filter.probe.${name}`, `sh -c 'touch ${ran}; sed ${sed}'`);
    }
    await writeFile(join(root, ".gitattributes"), "*.dat filter=probe -text\n");
    await writeFile(join(root, "data.dat"), "payload\n");
    await changed(
      t,
      root,
      () => edit(root),
      async ({ base, preview }) => {
        assert.equal(await readFile(join(base, "data.dat"), "utf8"), "payload\n");
        assert.equal(await readFile(join(preview, "data.dat"), "utf8"), "payload\n");
      },
    );
    await assert.rejects(access(ran), /ENOENT/);
  });

  test("a submodule is not touched, and is where the analysis reads it", async (t) => {
    const sub = await temporaryWorkspace(t, "studio-sub-");
    await writeFile(join(sub, "s.ts"), "export const s = 1;\n");
    git(sub, "init", "--quiet");
    git(sub, "add", ".");
    git(sub, "commit", "--quiet", "-m", "Sub");
    const { root } = await checkout(t);
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor");
    git(root, "commit", "--quiet", "-m", "A submodule");
    const index = () => readFile(join(root, ".git/modules/vendor/index"), "base64");
    const before = await index();
    const { files } = await changed(
      t,
      root,
      () => edit(root),
      async ({ base, preview }) => {
        assert.equal(await readFile(join(base, "vendor/s.ts"), "utf8"), "export const s = 1;\n");
        assert.equal(await readFile(join(preview, "vendor/s.ts"), "utf8"), "export const s = 1;\n");
      },
    );
    assert.deepEqual(files, [{ status: "M", path: "app.ts" }]);
    assert.equal(await index(), before);
    assert.equal(await readFile(join(root, "vendor/s.ts"), "utf8"), "export const s = 1;\n");
  });

  test("a line that says what a section of a patch starts with is a line", async (t) => {
    const { root } = await checkout(t);
    const { files, patch } = await changed(t, root, () =>
      writeFile(join(root, "notes.md"), "one\rdiff --git a/x b/x\ntwo\n"),
    );
    const { runs } = patchRuns(patch, files);
    assert.deepEqual(
      runs.map(({ preview }) => preview),
      [{ path: "notes.md", start: 1, lines: ["one\rdiff --git a/x b/x", "two"] }],
    );
  });

  test("the folders of a change are removed when it is told, when it fails, and when the process ends before that", async (t) => {
    const prefix = join(await temporaryWorkspace(t, "studio-scratch-"), "scratch-");
    const left = async () => (await readdir(join(prefix, ".."))).filter((name) => name.startsWith("scratch-"));
    assert.equal(await withScratch(prefix, async () => (await left()).length), 1);
    await assert.rejects(
      withScratch(prefix, () => Promise.reject(new Error("No."))),
      { message: "No." },
    );
    assert.deepEqual(await left(), []);
    const ended = `
      const { withScratch } = await import(${JSON.stringify(import.meta.resolve("../src/snapshots.ts"))});
      const { mkdirSync } = await import("node:fs");
      await withScratch(process.argv[1], async (folder) => {
        mkdirSync(folder + "/base");
        process.stdout.write(folder, () => process.exit());
        await new Promise(() => {});
      });`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", ended, prefix]);
    assert.match(stdout, /scratch-/);
    assert.deepEqual(await left(), []);
  });

  test("a folder that is no root of a checkout with a commit, and one with conflicts, say why", async (t) => {
    const plain = await temporaryWorkspace(t, "studio-plain-");
    const kept = join(await temporaryWorkspace(t, "studio-kept-"), "git");
    await assert.rejects(snapshot(plain, kept), { message: texts.snapshots.noCheckout });
    git(plain, "init", "--quiet");
    await assert.rejects(snapshot(plain, kept), { message: texts.snapshots.noCommit });
    await mkdir(join(plain, "inside"));
    await assert.rejects(snapshot(join(plain, "inside"), kept), { message: texts.snapshots.notRoot });

    const { root } = await checkout(t);
    git(root, "checkout", "--quiet", "-b", "other");
    await writeFile(join(root, "app.ts"), source.replace("return 1;", "return 3;"));
    git(root, "commit", "--quiet", "-am", "Other");
    git(root, "checkout", "--quiet", "-");
    await edit(root);
    git(root, "commit", "--quiet", "-am", "Main");
    assert.throws(() => git(root, "merge", "other"));
    await assert.rejects(snapshot(root, kept), { message: texts.snapshots.unresolved("app.ts") });
  });
});
