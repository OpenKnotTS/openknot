import type { ChangedPath } from "./blueprint-diff.ts";
import { configured, git, gitText, GitFailure, inCheckout } from "./git.ts";
import { inside } from "./inside.ts";
import { nothingIfMissing } from "./read-file.ts";
import { texts } from "./texts/index.ts";
import { rmSync } from "node:fs";
import type { Stats } from "node:fs";
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

/** What a path is, without following a link at it; nothing when there is nothing there. */
const statOf = (path: string): Promise<Stats | undefined> => lstat(path).catch(nothingIfMissing);

/** The commit that a checkout is at, and where it keeps its objects; an error where the directory is not the root of a checkout that has a commit. */
async function checkoutHead(root: string): Promise<{ head: string; objects: string }> {
  if (!(await inCheckout(root))) {
    throw new Error(texts.snapshots.noCheckout);
  }
  const top = await gitText(root, ["rev-parse", "--show-toplevel"]);
  if ((await realpath(top)) !== (await realpath(root))) {
    throw new Error(texts.snapshots.notRoot);
  }
  let head: string;
  try {
    head = await gitText(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  } catch (error) {
    if (error instanceof GitFailure && error.code === 1) {
      throw new Error(texts.snapshots.noCommit);
    }
    throw error;
  }
  const common = await gitText(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { head, objects: join(common, "objects") };
}

/** What the mode of a submodule is in an index: the entry names a commit of another repository, and no blob. */
const submodule = "160000";

/** The entries of the index of a checkout. */
async function indexEntries(root: string): Promise<{ mode: string; blob: string; stage: string; path: string }[]> {
  const listed = await git(root, ["ls-files", "--stage", "-z"]);
  return listed
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode, blob, stage] = entry.slice(0, tab).split(" ") as [string, string, string];
      return { mode, blob, stage, path: entry.slice(tab + 1) };
    });
}

/** Copy what a checkout keeps in its Git directory under a name, if it keeps one, to a file. */
async function copyKept(root: string, name: string, to: string): Promise<void> {
  const own = await gitText(root, ["rev-parse", "--path-format=absolute", "--git-path", name]);
  await copyFile(own, to).catch(nothingIfMissing);
}

/**
 * What no program may do to a blob: no filter driver (the one that large-file tools install, for one), and no driver of
 * diffs or merges. A Git directory's own `info/attributes` wins over the attributes of the files of the tree, so every
 * Git directory that Studio works in ends with these. What Git itself converts (`text`, `eol`, and the settings below)
 * is the user's own, and is left as the user has it.
 */
const noPrograms = "* -filter !diff !merge\n";

/** The settings that decide what Git converts between a file and a blob, and what it takes for a file: the user's own. */
const converting = ["core.autocrlf", "core.eol", "core.safecrlf", "core.fileMode"];

/**
 * A Git directory of its own, in `dir`, that reads the objects of a checkout through alternates, and works as the
 * checkout's user's Git does with the files of the checkout: it has their ignore rules, their attributes and their
 * settings of conversion, and runs no program.
 */
async function rawGitDir(dir: string, project: string, alternates: string[]): Promise<string> {
  const format = await gitText(project, ["rev-parse", "--show-object-format"]);
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "-q", `--object-format=${format}`]);
  const own = join(dir, ".git");
  await writeFile(join(own, "objects", "info", "alternates"), `${alternates.join("\n")}\n`);
  await mkdir(join(own, "info"), { recursive: true });
  // What the checkout ignores and converts is what its own Git directory says besides its files.
  await copyKept(project, "info/exclude", join(own, "info", "exclude"));
  await copyKept(project, "info/attributes", join(own, "info", "attributes"));
  await appendFile(join(own, "info", "attributes"), `\n${noPrograms}`);
  for (const key of ["core.excludesFile", "core.attributesFile"]) {
    const file = await configured(project, key, "path");
    if (file !== undefined) {
      await git(dir, ["config", "--local", key, file]);
    }
  }
  for (const key of converting) {
    const value = await configured(project, key);
    if (value !== undefined) {
      await git(dir, ["config", "--local", key, value]);
    }
  }
  return own;
}

/**
 * The working state of a checkout as a tree, by a Git directory that is not its own: every file that is on disk and
 * that Git does not ignore (and every one that the checkout tracks), as blobs that its user's Git would store. The
 * index starts as the entries of the checkout's own (a mode, a blob and a path each, which is what Git converts a file
 * by, and what it tracks), read and not used: no flag, no split and no belief of the checkout's about a file is in it.
 * The checkout's index and objects are not touched. The view's own objects are in `store`.
 */
async function workingView(dir: string, project: string, objects: string) {
  const own = await rawGitDir(dir, project, [objects]);
  const args = [`--git-dir=${own}`, `--work-tree=${project}`];
  const run = (gitArgs: string[], options?: Parameters<typeof git>[2]) =>
    git(project, ["--literal-pathspecs", ...args, ...gitArgs], options);
  return {
    store: join(own, "objects"),
    /** Git in the working tree of the checkout, with the view's index and objects. */
    git: run,
    async tree(): Promise<string> {
      const seeded: string[] = [];
      for (const { mode, blob, stage, path } of await indexEntries(project)) {
        if (stage !== "0") {
          throw new Error(texts.snapshots.unresolved(path));
        }
        // A submodule is not read again by Git, which would refresh its index: it is read as a new one is, from where it is.
        if (mode !== submodule) {
          seeded.push(`${mode} ${blob}\t${path}`);
        }
      }
      if (seeded.length) {
        await run(["update-index", "-z", "--index-info"], { input: `${seeded.join("\0")}\0` });
      }
      await run(["add", "-A", "--", "."]);
      return gitText(project, [...args, "write-tree"]);
    },
  };
}

/**
 * The files and folders that a checkout has and Git ignores, each by the first path of it that is ignored whole. Git lists a folder
 * that holds nothing else, and after it what is ignored in it again, which the folder already is.
 */
async function ignoredPaths(project: string): Promise<string[]> {
  const listed = await git(project, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  const paths: string[] = [];
  for (const path of listed.toString("utf8").split("\0").filter(Boolean)) {
    if (!path.startsWith(`${paths.at(-1)}/`)) {
      paths.push(path.replace(/\/$/, ""));
    }
  }
  return paths;
}

/**
 * Give a snapshot what an analysis resolves through and Git does not hold: the installed packages of each folder of the
 * workspace, every file or folder that the workspace has and Git ignores (what its packages have built, what is
 * generated), and its submodules, of which Git holds the commit alone. A package of the workspace that is installed
 * from a folder of it is the folder of the snapshot, so that the snapshot reads itself. A snapshot is only read, so
 * what it is given are links.
 */
async function link(workspace: string, snapshot: string): Promise<void> {
  const entries = await indexEntries(snapshot);
  const exists = async (path: string) => (await statOf(path)) !== undefined;
  const point = async (target: string, at: string) => {
    await mkdir(dirname(at), { recursive: true });
    await symlink(target, at);
  };
  const installed = async (source: string, at: string): Promise<void> => {
    for (const entry of (await readdir(source, { withFileTypes: true }).catch(nothingIfMissing)) ?? []) {
      const { name } = entry;
      if (name === ".bin" || name === ".cache") {
        continue;
      }
      const path = join(source, name);
      if (name.startsWith("@") && entry.isDirectory()) {
        await installed(path, join(at, name));
        continue;
      }
      const target = await realpath(path).catch(nothingIfMissing);
      if (target === undefined) {
        continue;
      }
      const own = inside(workspace, target);
      const isInstalled = own === undefined || own.split(sep).includes("node_modules");
      await point(isInstalled ? target : join(snapshot, own), join(at, name));
    }
  };
  for (const folder of foldersOf(entries.map(({ path }) => path))) {
    const from = join(workspace, folder);
    const to = join(snapshot, folder);
    if (!(await exists(join(to, "node_modules")))) {
      await installed(join(from, "node_modules"), join(to, "node_modules"));
    }
  }
  for (const { path } of entries.filter(({ mode }) => mode === submodule)) {
    // Git makes the folder of a submodule and leaves it empty.
    if (await exists(join(workspace, path))) {
      await rm(join(snapshot, path), { recursive: true, force: true });
      await point(join(workspace, path), join(snapshot, path));
    }
  }
  // What is installed is linked by folder above; the rest that is ignored is linked as it is, by the first path of it.
  for (const path of await ignoredPaths(workspace)) {
    if (path.split("/").includes("node_modules")) {
      continue;
    }
    const at = join(snapshot, path);
    if (!(await exists(at))) {
      await point(join(workspace, path), at);
    }
  }
}

/** The folders that hold these files of a checkout, and its root. */
function foldersOf(files: string[]): Set<string> {
  const found = new Set([""]);
  for (const file of files) {
    for (let folder = dirname(file); folder !== "."; folder = dirname(folder)) {
      found.add(folder);
    }
  }
  return found;
}

/**
 * A Git checkout of a tree of the workspace at `project`, in `dir`, with what an analysis resolves through (see `link`). It reads the
 * objects of `stores` through alternates, and writes its own, so no other store is touched.
 */
async function checkoutOf(
  project: string,
  { dir, stores, tree }: { dir: string; stores: string[]; tree: string },
): Promise<void> {
  await rawGitDir(dir, project, stores);
  await git(dir, ["read-tree", "--reset", "-u", tree]);
  await link(project, dir);
}

/** The files that a patch changes, as Git names them. */
function changedFiles(listed: Buffer): ChangedPath[] {
  const names = listed.toString("utf8").split("\0").filter(Boolean);
  const files: ChangedPath[] = [];
  for (let at = 0; at < names.length;) {
    const status = names[at++]!;
    const path = names[at++]!;
    if (status.startsWith("R")) {
      files.push({ status: status[0]!, path: names[at++]!, from: path });
    } else {
      files.push({ status: status[0]!, path });
    }
  }
  return files;
}

/** What a workspace was at one moment: its commit, the tree of its files, uncommitted changes included, and the folder that holds the objects of the tree. */
export type Snapshot = { head: string; tree: string; store: string };

/**
 * Keep what the workspace at `root` is now in `dir`, which is a folder of Studio's own, in place of what it kept before: a file that Git
 * ignores by now would stay in the index of it. Nothing of the workspace is touched.
 */
export async function snapshot(root: string, dir: string): Promise<Snapshot> {
  const project = await realpath(root);
  const { head, objects } = await checkoutHead(project);
  await rm(dir, { recursive: true, force: true });
  const view = await workingView(dir, project, objects);
  return { head, tree: await view.tree(), store: view.store };
}

/** What has Git look at the workspace at `root` beside the snapshot that `dir` keeps, whose index is the workspace as it was. */
const against = (root: string, dir: string) => [
  `--git-dir=${join(dir, ".git")}`,
  `--work-tree=${root}`,
  "--literal-pathspecs",
];

/**
 * The files of the workspace at `root` that are not as the snapshot in `dir` has them, new ones and those that are gone included, or
 * nothing when the workspace is gone. Git compares the files alone, so it is quick enough to be asked again and again.
 */
export async function changedSince(root: string, dir: string): Promise<string[] | undefined> {
  if (!(await statOf(root))) {
    return undefined;
  }
  const args = ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--ignore-submodules", "-z"];
  const [changed, added] = await Promise.all([git(root, [...against(root, dir), ...args]), addedSince(root, dir)]);
  return [...changed.toString("utf8").split("\0").filter(Boolean), ...added];
}

/** The files of the workspace at `root`, or those of a path of it, that the snapshot in `dir` does not have and Git does not ignore. */
async function addedSince(root: string, dir: string, ...paths: string[]): Promise<string[]> {
  const args = ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths];
  return (await git(root, [...against(root, dir), ...args])).toString("utf8").split("\0").filter(Boolean);
}

/** The text that a file had in the snapshot in `dir`, or nothing when it was not there. */
export async function textThen(dir: string, file: string): Promise<string | undefined> {
  const [kept] = (await git(dir, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", file]))
    .toString("utf8")
    .split(" ")
    .slice(1);
  return kept === undefined ? undefined : (await git(dir, ["cat-file", "blob", kept])).toString("utf8");
}

/**
 * A run of lines of a file that is not as it was: the line that it is at now, how many lines it has now, and the lines that it had.
 * A run that only took lines away is at the line that follows them.
 */
export type Hunk = { at: number; added: number; removed: string[] };

/**
 * What a file of the workspace at `root` has against the snapshot in `dir`, run by run, as Git tells it with no line around a run.
 * A file that the snapshot does not have is one run, of all its lines, and one that Git ignores has none: nobody knows what it was.
 */
export async function changesSince(root: string, dir: string, file: string): Promise<Hunk[]> {
  if ((await textThen(dir, file)) === undefined) {
    if (!(await addedSince(root, dir, file)).length) {
      return [];
    }
    const lines = (await readFile(join(root, file), "utf8")).split("\n");
    const added = lines.length - (lines.at(-1) === "" ? 1 : 0);
    return added ? [{ at: 1, added, removed: [] }] : [];
  }
  const patch = await git(root, [
    ...against(root, dir),
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules",
    "-U0",
    "--",
    file,
  ]);
  const hunks: Hunk[] = [];
  for (const line of patch.toString("utf8").split("\n")) {
    const head = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (head) {
      const added = Number(head[2] ?? 1);
      hunks.push({ at: Number(head[1]) + (added ? 0 : 1), added, removed: [] });
    } else if (line.startsWith("-")) {
      hunks.at(-1)?.removed.push(line.slice(1));
    }
  }
  return hunks;
}

/**
 * Run `work` with a folder of its own, whose path begins with `prefix`, and which is removed when `work` ends, or when this process does
 * before that: a host stops its server whatever it is at.
 */
export async function withScratch<T>(prefix: string, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await realpath(await mkdtemp(prefix));
  // A Git that is still at work may write there meanwhile, for a moment.
  const remove = () => rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  process.once("exit", remove);
  try {
    return await work(folder);
  } finally {
    process.off("exit", remove);
    await rm(folder, { recursive: true, force: true });
  }
}

/** What a workspace is now beside what it was: a folder of the files of each, what changed between them, and the patch of it. */
export type Changes = { base: string; preview: string; files: ChangedPath[]; patch: string };

/**
 * Run `work` with the files of a workspace as they were and as they are now. Each is a folder of its own, which is read while the
 * workspace goes on changing, and is removed when `work` ends.
 */
export async function withChanges<T>(
  root: string,
  before: Snapshot,
  work: (changes: Changes) => Promise<T>,
): Promise<T> {
  const project = await realpath(root);
  return withScratch(join(tmpdir(), "openknot-studio-"), async (scratch) => {
    const now = await snapshot(project, join(scratch, "now"));
    const base = join(scratch, "base");
    const preview = join(scratch, "preview");
    await checkoutOf(project, { dir: base, stores: [before.store], tree: before.tree });
    await checkoutOf(project, { dir: preview, stores: [now.store, before.store], tree: now.tree });
    const diff = (...args: string[]) => git(preview, ["diff", "--cached", "--no-color", "--find-renames", ...args]);
    const files = changedFiles(await diff("--name-status", "-z", before.tree));
    const patch = await diff(
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      "--full-index",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      before.tree,
      "--",
    );
    return work({ base, preview, files, patch: patch.toString("utf8") });
  });
}
