import { applicationGraph } from "../src/application-graph.ts";
import { snapshots } from "../src/dry-run.ts";
import {
  source,
  changePolicy,
  addFile,
  git,
  checkout,
  kept,
  approvedArchitecture,
  proposeFor,
  ends,
} from "./fixtures/dry-run.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

/** The patch that the user's own Git writes for an edit of the app as it is on disk; the file is as it was after. */
async function diskPatch(root: string, edit: (text: string) => string, path = "app.ts") {
  const old = await readFile(join(root, path), "utf8");
  await writeFile(join(root, path), edit(old));
  const patch = git(root, "diff", "--", path);
  await writeFile(join(root, path), old);
  return patch;
}

const returns = (value: string) => (text: string) => text.replace("return true;", `return ${value};`);

test("a file that the user's index assumes unchanged is judged as it is on disk, and a patch against the disk applies", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "config.ts"), "export const limit = 1;\n");
  git(root, "add", "config.ts");
  git(root, "commit", "--quiet", "-m", "A config");
  git(root, "update-index", "--assume-unchanged", "app.ts", "config.ts");
  await writeFile(join(root, "config.ts"), "export const limit = 2;\n");
  await writeFile(join(root, "app.ts"), source.replace("return true;", "return Date.now() > 0;"));
  assert.equal(git(root, "status", "--porcelain"), "");

  await snapshots(root, async ({ base }) => {
    assert.equal(await readFile(join(base, "config.ts"), "utf8"), "export const limit = 2;\n");
    assert.match(await readFile(join(base, "app.ts"), "utf8"), /Date\.now\(\) > 0/);
  });
  // The user's own Git does not see the edit, so the patch is the difference of the file as it is on disk.
  const folder = await temporaryWorkspace(t, "studio-plain-");
  await mkdir(join(folder, "old"));
  await mkdir(join(folder, "new"));
  const disk = await readFile(join(root, "app.ts"), "utf8");
  await writeFile(join(folder, "old/app.ts"), disk);
  await writeFile(join(folder, "new/app.ts"), disk.replace("Date.now() > 0", "Date.now() > 1"));
  const plain = await new Promise<string>((done) =>
    execFile("git", ["diff", "--no-index", "--", "old/app.ts", "new/app.ts"], { cwd: folder }, (_error, stdout) =>
      done(stdout.replaceAll("a/old/app.ts", "a/app.ts").replaceAll("b/new/app.ts", "b/app.ts")),
    ),
  );
  const report = await proposeFor(dryRun, selection, plain, "");
  assert.equal(report.status, "ready");
  await dryRun.apply(report.id!, ["guard-1"]);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /Date\.now\(\) > 1/);
  assert.equal(await readFile(join(root, "config.ts"), "utf8"), "export const limit = 2;\n");
});

test("a path that the user's index skips (skip-worktree, a sparse checkout) is refused before anything is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await mkdir(join(root, "lib"), { recursive: true });
  await mkdir(join(root, "keep"), { recursive: true });
  await writeFile(join(root, "lib/notes.ts"), "export const n = 1;\n");
  await writeFile(join(root, "keep/k.ts"), "export const k = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Folders");
  const outside =
    "diff --git a/lib/notes.ts b/lib/notes.ts\n--- a/lib/notes.ts\n+++ b/lib/notes.ts\n@@ -1 +1 @@\n-export const n = 1;\n+export const n = 2;\n";
  git(root, "sparse-checkout", "set", "--cone", "keep");
  assert.equal(await lstat(join(root, "lib")).catch(() => undefined), undefined);
  const before = await kept(root);

  // The patch of the app alone is what the user has on disk; the one that also changes a file outside is refused.
  const alone = await proposeFor(dryRun, selection, changePolicy, "");
  assert.equal(alone.status, "ready");
  await assert.rejects(
    proposeFor(dryRun, selection, changePolicy + outside, ""),
    /does not have on disk, since its index skips it.*: lib\/notes\.ts/,
  );
  assert.equal(await lstat(join(root, "lib")).catch(() => undefined), undefined);
  assert.deepEqual(await kept(root), before);

  // So is a file that is skip-worktree and has been edited on disk: the patch is not made against what is on disk.
  git(root, "sparse-checkout", "disable");
  git(root, "update-index", "--skip-worktree", "app.ts");
  await writeFile(join(root, "app.ts"), source.replace("return true;", "return Date.now() > 0;"));
  await assert.rejects(proposeFor(dryRun, selection, changePolicy, ""), /skips it.*: app\.ts/);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /Date\.now\(\) > 0/);
});

test("the index of the user, its flags and its shape, are not what a dry run is made of", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  git(root, "config", "core.splitIndex", "true");
  git(root, "update-index", "--split-index");
  git(root, "status");
  const report = await proposeFor(dryRun, selection, changePolicy, "");
  assert.equal(report.status, "ready");
  await dryRun.apply(report.id!, ["guard-1"]);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source.replace("return true", "return false"));
});

test("the line ends that the user's Git converts are kept on disk, in the snapshots and by the apply, with a one-line diff", async (t) => {
  const setups: [string, (root: string) => Promise<void>][] = [
    [
      "eol attribute",
      async (root) => {
        await writeFile(join(root, ".gitattributes"), "*.ts text eol=crlf\n");
        git(root, "add", ".gitattributes");
        git(root, "commit", "--quiet", "-m", "Attributes");
      },
    ],
    [
      "core.autocrlf",
      async (root) => {
        git(root, "config", "core.autocrlf", "true");
      },
    ],
    [
      "core.eol with text",
      async (root) => {
        await writeFile(join(root, ".gitattributes"), "*.ts text\n");
        git(root, "add", ".gitattributes");
        git(root, "commit", "--quiet", "-m", "Attributes");
        git(root, "config", "core.eol", "crlf");
      },
    ],
  ];
  for (const [name, setup] of setups) {
    const { root, selection, dryRun } = await checkout(t);
    await setup(root);
    // The file as the user's Git writes it, with no wait that would let a stat of the index say it is the same.
    await rm(join(root, "app.ts"));
    git(root, "checkout", "--", "app.ts");
    assert.deepEqual(ends(await readFile(join(root, "app.ts"), "utf8")), { crlf: 10, lf: 0 }, name);
    assert.equal(git(root, "status", "--porcelain"), "", name);

    await snapshots(root, async ({ base }) => {
      assert.deepEqual(ends(await readFile(join(base, "app.ts"), "utf8")), { crlf: 10, lf: 0 }, name);
    });
    const report = await proposeFor(dryRun, selection, await diskPatch(root, returns("false")), "");
    assert.equal(report.status, "ready", name);
    assert.ok(!(report.patch ?? "").includes("\r"), name);
    await dryRun.apply(report.id!, ["guard-1"]);
    assert.deepEqual(ends(await readFile(join(root, "app.ts"), "utf8")), { crlf: 10, lf: 0 }, name);
    assert.match(await readFile(join(root, "app.ts"), "utf8"), /return false;/);
    assert.match(
      git(root, "diff", "--stat"),
      /app\.ts \| 2 \+-\n 1 file changed, 1 insertion\(\+\), 1 deletion\(-\)/,
      name,
    );
    assert.equal(git(root, "status", "--porcelain"), " M app.ts\n", name);
  }
});

test("a file of the user that is executable stays so when the user's Git does not track modes", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  git(root, "config", "core.fileMode", "false");
  await chmod(join(root, "app.ts"), 0o755);
  assert.equal(git(root, "status", "--porcelain"), "");
  const report = await proposeFor(dryRun, selection, await diskPatch(root, returns("false")), "");
  await dryRun.apply(report.id!, ["guard-1"]);
  assert.equal((await stat(join(root, "app.ts"))).mode & 0o777, 0o755);
  assert.equal(git(root, "status", "--porcelain"), " M app.ts\n");
});

test("what the checkout ignores by its own settings is ignored by the dry run, and a file added there is refused", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, ".git", "my-ignore"), "local/\nsecret.env\n");
  git(root, "config", "core.excludesFile", join(root, ".git", "my-ignore"));
  const added = (path: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+export const a = 1;\n`;
  for (const path of ["secret.env", "local/audit.ts"]) {
    await assert.rejects(proposeFor(dryRun, selection, changePolicy + added(path), ""), /adds a file that Git ignores/);
  }
  // A file that is not ignored is added, and what is ignored is in the snapshots, where an analysis reads it.
  await mkdir(join(root, "local"));
  await writeFile(join(root, "local/mine.ts"), "export const m = 1;\n");
  await snapshots(root, async ({ base }) => {
    assert.equal(await readFile(join(base, "local/mine.ts"), "utf8"), "export const m = 1;\n");
  });
  const report = await proposeFor(dryRun, selection, changePolicy + added("fine.ts"), "");
  assert.equal(report.files?.length, 2);
});

test("a generated file that Git ignores is in the snapshots, where the app imports it", async (t) => {
  const { root } = await checkout(t);
  await writeFile(join(root, ".gitignore"), "node_modules\nignored.txt\ngen/\nsrc/generated.ts\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "--quiet", "-m", "Ignore generated");
  await mkdir(join(root, "gen"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "gen/policy.ts"), "export const policy = 1;\n");
  await writeFile(join(root, "src/generated.ts"), "export const generated = 1;\n");

  await snapshots(root, async ({ base, preview }) => {
    for (const side of [base, preview]) {
      assert.equal(await readFile(join(side, "gen/policy.ts"), "utf8"), "export const policy = 1;\n");
      assert.equal(await readFile(join(side, "src/generated.ts"), "utf8"), "export const generated = 1;\n");
    }
  });
});

test("a file that the checkout tracks and ignores is in the snapshots", async (t) => {
  const { root } = await checkout(t);
  await writeFile(join(root, "forced.log"), "kept\n");
  await writeFile(join(root, ".gitignore"), "node_modules\nignored.txt\n*.log\n");
  git(root, "add", "-f", "forced.log", ".gitignore");
  git(root, "commit", "--quiet", "-m", "A tracked file that is ignored");

  await snapshots(root, async ({ base, tree }) => {
    assert.equal(await readFile(join(base, "forced.log"), "utf8"), "kept\n");
    assert.match(git(root, "ls-tree", "-r", "--name-only", tree), /^forced\.log$/m);
  });
});

test("the index of a submodule is not touched by a dry run, and nor is a submodule's file", async (t) => {
  const sub = await temporaryWorkspace(t, "studio-sub-");
  await writeFile(join(sub, "s.ts"), "export const s = 1;\n");
  git(sub, "init", "--quiet");
  git(sub, "add", ".");
  git(sub, "commit", "--quiet", "-m", "Sub");
  const { root, selection, dryRun } = await checkout(t);
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor");
  git(root, "commit", "--quiet", "-m", "A submodule");
  await new Promise((done) => setTimeout(done, 1100));
  await writeFile(join(root, "vendor/s.ts"), "export const s = 1;\n");
  const index = async () =>
    createHash("sha256")
      .update(await readFile(join(root, ".git/modules/vendor/index")))
      .digest("hex");
  const before = await index();

  const report = await proposeFor(dryRun, selection, changePolicy, "");
  await dryRun.apply(report.id!, ["guard-1"]);

  assert.equal(await index(), before);
  assert.equal(await readFile(join(root, "vendor/s.ts"), "utf8"), "export const s = 1;\n");
});

test("a patch that adds, removes or turns into a file a submodule is refused when it is proposed", async (t) => {
  const sub = await temporaryWorkspace(t, "studio-sub-");
  await writeFile(join(sub, "s.ts"), "export const s = 1;\n");
  git(sub, "init", "--quiet");
  git(sub, "add", ".");
  git(sub, "commit", "--quiet", "-m", "Sub");
  const head = git(sub, "rev-parse", "HEAD").trim();
  const { root, selection, dryRun } = await checkout(t);
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor");
  git(root, "commit", "--quiet", "-m", "A submodule");
  const zero = "0".repeat(40);
  const gitlink = (kind: "deleted" | "new", path: string) =>
    kind === "deleted"
      ? `diff --git a/${path} b/${path}\ndeleted file mode 160000\nindex ${head}..${zero}\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${head}\n`
      : `diff --git a/${path} b/${path}\nnew file mode 160000\nindex ${zero}..${head}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+Subproject commit ${head}\n`;
  const before = await kept(root);

  // The submodule is taken out; another is put in; and the submodule becomes a file.
  for (const patch of [
    changePolicy + gitlink("deleted", "vendor"),
    changePolicy + gitlink("new", "other"),
    changePolicy + gitlink("deleted", "vendor") + addFile("vendor", "now a file"),
  ]) {
    await assert.rejects(proposeFor(dryRun, selection, patch, ""), /changes a submodule.*: (vendor|other)/);
  }
  assert.deepEqual(await kept(root), before);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
});

/** The patch of a new file `lib/ep.ts`, as the user's Git writes it, with the cards that make it a node of the app. */
const newExpose =
  'import { command, expose } from "@openknot-ts/flow";\nconst fresh = command()({ run() { return `new`; } });\nexport const ep = expose({ handler: fresh });\n';

const newExposeCards = [
  { action: "add", kind: "command", name: "fresh", description: "Answers." },
  { action: "add", kind: "expose", name: "ep", description: "Serves.", links: [{ to: "fresh", relation: "handler" }] },
  {
    action: "modify",
    kind: "app",
    name: "App",
    description: "Takes it.",
    target: { kind: "app", name: "App" },
    links: [{ to: "ep", relation: "inputs" }],
  },
];

async function newExposePatch(root: string) {
  await writeFile(
    join(root, "app.ts"),
    source
      .replace(
        'import { command, expose, guard, listener, publisher } from "@openknot-ts/flow";',
        (line) => `${line}\nimport { ep } from "./lib/ep.ts";`,
      )
      .replace("inputs: [endpoint, receiver]", "inputs: [endpoint, receiver, ep]"),
  );
  await mkdir(join(root, "lib"), { recursive: true });
  await writeFile(join(root, "lib/ep.ts"), newExpose);
  git(root, "add", "-N", "--sparse", "lib/ep.ts");
  const patch = git(root, "diff");
  git(root, "rm", "-q", "--cached", "--sparse", "lib/ep.ts");
  await rm(join(root, "lib"), { recursive: true, force: true });
  git(root, "checkout", "--quiet", "--", "app.ts");
  return patch;
}

test("a new file in a folder that the sparse checkout leaves out is refused when it is proposed", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await mkdir(join(root, "lib"));
  await writeFile(join(root, "lib/notes.ts"), "export const notes = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "A folder");
  git(root, "sparse-checkout", "set", "--cone");
  assert.equal(await lstat(join(root, "lib")).catch(() => undefined), undefined);
  const patch = await newExposePatch(root);

  await assert.rejects(
    dryRun.propose(selection, patch, "", await approvedArchitecture(dryRun, selection, newExposeCards)),
    /skips it.*: lib\/ep\.ts|leaves.*lib\/ep\.ts|sparse checkout.*: lib\/ep\.ts/,
  );
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);
  assert.equal(await lstat(join(root, "lib")).catch(() => undefined), undefined);
  assert.equal(git(root, "status", "--porcelain"), "");

  // Outside the sparse checkout, as the control: the same patch is applied where the folder is in it.
  git(root, "sparse-checkout", "disable");
  const report = await dryRun.propose(
    selection,
    patch,
    "",
    await approvedArchitecture(dryRun, selection, newExposeCards),
  );
  assert.equal(report.status, "ready");
  await dryRun.apply(report.id!, []);
  assert.equal(await readFile(join(root, "lib/ep.ts"), "utf8"), newExpose);
});

test("where the user's Git does not track modes, a file that is made executable is refused, and one that is not is applied", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  git(root, "config", "core.fileMode", "false");
  const patch = await newExposePatch(root);
  assert.match(patch, /new file mode 100644/);

  const executable = patch.replace("new file mode 100644", "new file mode 100755");
  await assert.rejects(
    dryRun.propose(selection, executable, "", await approvedArchitecture(dryRun, selection, newExposeCards)),
    /does not track modes.*: lib\/ep\.ts/,
  );
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), source);

  const report = await dryRun.propose(
    selection,
    patch,
    "",
    await approvedArchitecture(dryRun, selection, newExposeCards),
  );
  assert.equal(report.status, "ready");
  await dryRun.apply(report.id!, []);
  assert.equal(await readFile(join(root, "lib/ep.ts"), "utf8"), newExpose);

  // Where it does track modes, the executable file is as the patch says.
  const tracked = await checkout(t);
  const made = (await newExposePatch(tracked.root)).replace("new file mode 100644", "new file mode 100755");
  const ready = await tracked.dryRun.propose(
    tracked.selection,
    made,
    "",
    await approvedArchitecture(tracked.dryRun, tracked.selection, newExposeCards),
  );
  await tracked.dryRun.apply(ready.id!, []);
  assert.equal((await stat(join(tracked.root, "lib/ep.ts"))).mode & 0o111, 0o111);
});

test("line ends that an attributes file of the user's settings converts are kept, as those of the files of the checkout are", async (t) => {
  for (const where of ["core.attributesFile", "info/attributes"]) {
    const { root, selection, dryRun } = await checkout(t);
    if (where === "info/attributes") {
      await writeFile(join(root, ".git/info/attributes"), "*.ts text eol=crlf\n");
    } else {
      await writeFile(join(root, ".git/crlf-attributes"), "*.ts text eol=crlf\n");
      git(root, "config", "core.attributesFile", join(root, ".git/crlf-attributes"));
    }
    await rm(join(root, "app.ts"));
    git(root, "checkout", "--", "app.ts");
    assert.deepEqual(ends(await readFile(join(root, "app.ts"), "utf8")), { crlf: 10, lf: 0 }, where);
    assert.equal(git(root, "status", "--porcelain"), "", where);

    const report = await proposeFor(dryRun, selection, await diskPatch(root, returns("false")), "");
    assert.equal(report.status, "ready", where);
    await dryRun.apply(report.id!, ["guard-1"]);
    assert.deepEqual(ends(await readFile(join(root, "app.ts"), "utf8")), { crlf: 10, lf: 0 }, where);
    assert.equal(git(root, "status", "--porcelain"), " M app.ts\n", where);
  }
});

test("a boolean of the checkout's settings is read as Git reads it: off, no, 0 and False are false, and yes, on, 1 and True are true", async (t) => {
  for (const value of ["off", "no", "0", "False", "false"]) {
    const { root, selection, dryRun } = await checkout(t);
    git(root, "config", "core.fileMode", value);
    const executable = (await newExposePatch(root)).replace("new file mode 100644", "new file mode 100755");
    await assert.rejects(
      dryRun.propose(selection, executable, "", await approvedArchitecture(dryRun, selection, newExposeCards)),
      /does not track modes.*: lib\/ep\.ts/,
      `core.fileMode ${value}`,
    );
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), source, value);
  }
  for (const value of ["yes", "on", "1", "True"]) {
    const { root, selection, dryRun } = await checkout(t);
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "lib/notes.ts"), "export const notes = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "A folder");
    git(root, "sparse-checkout", "set", "--cone");
    git(root, "config", "core.sparseCheckout", value);
    const patch = await newExposePatch(root);
    await assert.rejects(
      dryRun.propose(selection, patch, "", await approvedArchitecture(dryRun, selection, newExposeCards)),
      /does not have on disk.*: lib\/ep\.ts/,
      `core.sparseCheckout ${value}`,
    );
    assert.equal(git(root, "status", "--porcelain"), "", value);
  }
  // A setting of the worktree is the checkout's too.
  const { root, selection, dryRun } = await checkout(t);
  await mkdir(join(root, "lib"));
  await writeFile(join(root, "lib/notes.ts"), "export const notes = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "A folder");
  git(root, "sparse-checkout", "set", "--cone");
  git(root, "config", "extensions.worktreeConfig", "true");
  git(root, "config", "--worktree", "core.sparseCheckout", "yes");
  await assert.rejects(
    dryRun.propose(
      selection,
      await newExposePatch(root),
      "",
      await approvedArchitecture(dryRun, selection, newExposeCards),
    ),
    /does not have on disk.*: lib\/ep\.ts/,
  );
});

test("a file that Git converts by what the commit has of it is converted so: a committed CRLF file with text=auto or core.autocrlf", async (t) => {
  const crlf = source.split("\n").join("\r\n");
  for (const [name, setup] of [
    [
      "text=auto",
      async (root: string) => {
        await writeFile(join(root, ".gitattributes"), "* text=auto\n");
        git(root, "add", ".gitattributes");
        git(root, "commit", "--quiet", "-m", "Attributes");
      },
    ],
    [
      "core.autocrlf",
      async (root: string) => {
        git(root, "config", "core.autocrlf", "true");
      },
    ],
  ] as const) {
    const { root, selection, dryRun } = await checkout(t);
    await writeFile(join(root, "app.ts"), crlf);
    git(root, "add", "app.ts");
    git(root, "commit", "--quiet", "-m", "A file with CR LF");
    await setup(root);
    assert.equal(git(root, "status", "--porcelain"), "", name);

    // The patch is the user's own, and it says one line changes.
    const patch = await diskPatch(root, returns("false"));
    assert.equal(patch.split("\n").filter((line) => /^[-+][^-+]/.test(line)).length, 2, name);
    const report = await proposeFor(dryRun, selection, patch, "");
    assert.equal(report.status, "ready", name);
    assert.deepEqual(report.conformance?.unexpected, [], name);
    await dryRun.apply(report.id!, ["guard-1"]);
    const after = await readFile(join(root, "app.ts"), "utf8");
    assert.deepEqual(ends(after), { crlf: 10, lf: 0 }, name);
    assert.match(after, /return false;/, name);
    assert.equal(git(root, "diff", "--numstat").trim(), "1\t1\tapp.ts", name);
  }
});

test("a file that HEAD has, that the user's index no longer tracks and that Git ignores, is not one that a patch changes", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "policy.ts"), "export const policy = 1;\n");
  git(root, "add", "policy.ts");
  git(root, "commit", "--quiet", "-m", "A file");
  await writeFile(join(root, ".gitignore"), "node_modules\nignored.txt\npolicy.ts\n");
  git(root, "rm", "--cached", "--quiet", "policy.ts");
  const edit =
    "diff --git a/policy.ts b/policy.ts\n--- a/policy.ts\n+++ b/policy.ts\n@@ -1 +1 @@\n-export const policy = 1;\n+export const policy = 2;\n";
  const before = await kept(root);

  await assert.rejects(
    proposeFor(dryRun, selection, changePolicy + edit, ""),
    /adds a file that Git ignores: policy\.ts/,
  );
  assert.deepEqual(await kept(root), before);
  assert.equal(await readFile(join(root, "policy.ts"), "utf8"), "export const policy = 1;\n");

  // The same file, tracked, is the user's Git's to see, whatever the ignore rules say.
  git(root, "add", "-f", "policy.ts");
  const report = await proposeFor(dryRun, selection, edit + changePolicy, "");
  assert.equal(report.status, "ready");
});

test("the files that the user's index tracks are what a dry run starts from: a staged rename keeps its CR LF blob", async (t) => {
  const { root, dryRun } = await checkout(t);
  const crlf = source.split("\n").join("\r\n");
  await writeFile(join(root, "app.ts"), crlf);
  git(root, "add", "app.ts");
  git(root, "commit", "--quiet", "-m", "A file with CR LF");
  git(root, "config", "core.autocrlf", "true");
  git(root, "mv", "app.ts", "main.ts");
  assert.equal(git(root, "status", "--porcelain"), "R  app.ts -> main.ts\n");
  const selected = (await applicationGraph(root)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const selection = { applicationId: selected.selectedApplicationId };

  const patch = await diskPatch(root, returns("false"), "main.ts");
  assert.equal(patch.split("\n").filter((line) => /^[-+][^-+]/.test(line)).length, 2);
  const report = await proposeFor(dryRun, selection, patch, "");
  assert.equal(report.status, "ready");
  assert.deepEqual(report.conformance?.unexpected, []);
  await dryRun.apply(report.id!, ["guard-1"]);
  assert.deepEqual(ends(await readFile(join(root, "main.ts"), "utf8")), { crlf: 10, lf: 0 });
  assert.equal(git(root, "diff", "--numstat").trim(), "1\t1\tmain.ts");
});

test("a checkout with unresolved conflicts is refused, with the file that has one", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await writeFile(join(root, "notes.txt"), "base\n");
  git(root, "add", "notes.txt");
  git(root, "commit", "--quiet", "-m", "Notes");
  git(root, "checkout", "--quiet", "-b", "other");
  await writeFile(join(root, "notes.txt"), "other\n");
  git(root, "commit", "--quiet", "-am", "Other");
  git(root, "checkout", "--quiet", "-");
  await writeFile(join(root, "notes.txt"), "main\n");
  git(root, "commit", "--quiet", "-am", "Main");
  assert.throws(() => git(root, "merge", "other"));
  assert.match(git(root, "status", "--porcelain"), /^UU notes\.txt$/m);

  await assert.rejects(proposeFor(dryRun, selection, changePolicy, ""), /unresolved conflicts.*: notes\.txt/);
});

test("where the user's Git does not track modes, an executable file that is edited is applied, and stays executable", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await chmod(join(root, "app.ts"), 0o755);
  git(root, "commit", "--quiet", "-am", "An executable file");
  git(root, "config", "core.fileMode", "false");
  assert.equal(git(root, "status", "--porcelain"), "");
  const patch = await diskPatch(root, returns("false"));
  assert.match(patch, /index [0-9a-f]+\.\.[0-9a-f]+ 100755/);

  const report = await proposeFor(dryRun, selection, patch, "");
  assert.equal(report.status, "ready");
  await dryRun.apply(report.id!, ["guard-1"]);
  assert.match(await readFile(join(root, "app.ts"), "utf8"), /return false;/);
  assert.equal((await stat(join(root, "app.ts"))).mode & 0o111, 0o111);
  assert.equal(git(root, "ls-files", "-s", "app.ts").slice(0, 6), "100755");
});

test("a patch that removes the executable bit, where the user's Git does not track modes, says that it changes it", async (t) => {
  const { root, selection, dryRun } = await checkout(t);
  await chmod(join(root, "app.ts"), 0o755);
  git(root, "commit", "--quiet", "-am", "An executable file");
  git(root, "config", "core.fileMode", "false");
  const taken = "diff --git a/app.ts b/app.ts\nold mode 100755\nnew mode 100644\n";

  await assert.rejects(
    proposeFor(dryRun, selection, taken, ""),
    (error: Error) =>
      /changes the executable bit.*does not track modes.*: app\.ts/.test(error.message) &&
      !/makes a file executable/.test(error.message),
  );
  assert.equal((await stat(join(root, "app.ts"))).mode & 0o111, 0o111);
});
