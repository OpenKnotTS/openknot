import { withApplicationGraph } from "./application-graph.ts";
import { architectureSchema, cardInputs, conformance, conformanceSchema, resolveCards } from "./architecture.ts";
import type { Architecture, CardInput, Conformance, FieldError } from "./architecture.ts";
import { blueprintDiff } from "./blueprint-diff.ts";
import type { ChangedPath } from "./blueprint-diff.ts";
import { referencedNames } from "./code-coverage.ts";
import { configured, configuredBoolean, git, gitText, GitFailure, inCheckout, patchPaths } from "./git.ts";
import { selectionKey } from "./graph.ts";
import type { Graph, Launch } from "./graph.ts";
import { texts } from "./texts/index.ts";
import { withWorkspaceLock } from "./workspace-lock.ts";
import { randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { z } from "zod";

const place = z.object({ path: z.string(), line: z.number(), uri: z.string(), identity: z.string().optional() });
const entry = z.object({ label: z.string(), before: place.optional(), after: place.optional() });

/** What a dry run reports of a proposal, and what is told of a target that has none. */
export const reportSchema = z.object({
  status: z.enum(["none", "proposed", "approved", "ready", "conflict"]),
  /** What the proposal is of: the cards of an architecture, or the patch that implements a change. */
  phase: z.enum(["architecture", "implementation"]).optional(),
  id: z.string().optional(),
  selection: z.object({ applicationId: z.string(), launch: z.unknown().optional() }).optional(),
  summary: z.string().optional(),
  patch: z.string().optional(),
  files: z.array(z.object({ status: z.string(), path: z.string(), from: z.string().optional() })).optional(),
  changes: z
    .array(
      entry.extend({
        kind: z.string(),
        status: z.enum(["added", "modified", "deleted"]),
        details: z.array(z.string()),
      }),
    )
    .optional(),
  flows: z.array(entry).optional(),
  conflicts: z.array(entry).optional(),
  guards: z.array(entry.extend({ id: z.string(), description: z.string() })).optional(),
  pending: z.array(z.string()).optional(),
  architecture: architectureSchema.optional(),
  conformance: conformanceSchema.optional(),
});
export type Report = z.infer<typeof reportSchema>;

export const appliedSchema = z.object({ status: z.literal("applied"), id: z.string(), files: z.array(z.string()) });
export type Applied = z.infer<typeof appliedSchema>;

type Selection = { applicationId: string; launch?: Launch | undefined };

/** The cards that were proposed for a selection, with what they were proposed for. */
type Cards = Architecture & { selection: Selection; summary: string };
/** What is proposed for a selection: its cards, and the patch that was dry-run for them or alone. */
type Entry = { architecture?: Cards; proposal?: Proposal };

/** A proposal that was dry-run: what it was made against, what it makes, and what the dry run reported. */
type Proposal = {
  id: string;
  baseHead: string;
  baseTree: string;
  afterTree: string;
  patch: Buffer;
  /** The architecture that the patch was proposed for. */
  architectureId: string;
  report: Report & {
    status: "ready" | "conflict";
    id: string;
    guards: NonNullable<Report["guards"]>;
    architecture: Architecture;
    conformance: Conformance;
  };
};

/** The two sides of a dry run: Git checkouts of the tree that the workspace is, and of the tree that the proposal makes. */
type Snapshots = { base: string; preview: string; head: string; tree: string };

const markers = /^(<{7}|>{7}) /m;
const unreadable = new Set(["ENOENT", "ENOTDIR"]);

/** The commit that a checkout is at, and where it keeps its objects; an error where the directory is not the root of a checkout that has a commit. */
async function checkoutHead(root: string): Promise<{ head: string; objects: string }> {
  if (!(await inCheckout(root))) {
    throw new Error(texts.dryRun.noCheckout);
  }
  const top = await gitText(root, ["rev-parse", "--show-toplevel"]);
  if ((await realpath(top)) !== (await realpath(root))) {
    throw new Error(texts.dryRun.notRoot);
  }
  let head: string;
  try {
    head = await gitText(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  } catch (error) {
    if (error instanceof GitFailure && error.code === 1) {
      throw new Error(texts.dryRun.noCommit);
    }
    throw error;
  }
  const common = await gitText(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { head, objects: join(common, "objects") };
}

/** Copy what a checkout keeps in its Git directory under a name, if it keeps one, to a file. */
async function copyKept(root: string, name: string, to: string): Promise<void> {
  const own = await gitText(root, ["rev-parse", "--path-format=absolute", "--git-path", name]);
  await copyFile(own, to).catch((error: NodeJS.ErrnoException) => {
    if (!unreadable.has(error.code ?? "")) {
      throw error;
    }
  });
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
      const entries = (await git(project, ["ls-files", "--stage", "-z"])).toString("utf8").split("\0").filter(Boolean);
      const seeded: string[] = [];
      for (const entry of entries) {
        const [mode, blob, stage] = entry.slice(0, entry.indexOf("\t")).split(" ");
        const path = entry.slice(entry.indexOf("\t") + 1);
        if (stage !== "0") {
          throw new Error(texts.dryRun.unresolved(path));
        }
        // A submodule is not read again by Git, which would refresh its index: it is read as a new one is, from where it is.
        if (mode !== "160000") {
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
 * Give a snapshot what an analysis resolves through and Git does not hold: the installed packages of each folder of the
 * workspace, and every file or folder that the checkout has and Git ignores (what its packages have built, what is
 * generated). A package of the workspace that is installed from a folder of it is the folder of the snapshot, so that
 * the snapshot reads itself.
 */
async function link(project: string, snapshot: string, folders: Set<string>): Promise<void> {
  const exists = (path: string) =>
    lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (!unreadable.has(error.code ?? "")) {
          throw error;
        }
        return false;
      },
    );
  const point = async (target: string, at: string) => {
    await mkdir(dirname(at), { recursive: true });
    await symlink(target, at);
  };
  const installed = async (source: string, at: string): Promise<void> => {
    const names = await readdir(source, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (!unreadable.has(error.code ?? "")) {
        throw error;
      }
      return [];
    });
    for (const entry of names) {
      const { name } = entry;
      if (name === ".bin" || name === ".cache") {
        continue;
      }
      const path = join(source, name);
      if (name.startsWith("@") && entry.isDirectory()) {
        await installed(path, join(at, name));
        continue;
      }
      const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (!unreadable.has(error.code ?? "")) {
          throw error;
        }
        return undefined;
      });
      if (target === undefined) {
        continue;
      }
      const inside = relative(project, target);
      const own = !inside.startsWith("..") && !inside.split(sep).includes("node_modules");
      await point(own ? join(snapshot, inside) : target, join(at, name));
    }
  };
  for (const folder of folders) {
    const from = join(project, folder);
    const to = join(snapshot, folder);
    if (!(await exists(join(to, "node_modules")))) {
      await installed(join(from, "node_modules"), join(to, "node_modules"));
    }
  }
  // What is installed is linked by folder above; the rest that is ignored is linked as it is, by the first path of it.
  const ignored = (await git(project, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]))
    .toString("utf8")
    .split("\0")
    .filter((path) => path && !path.split("/").includes("node_modules"))
    .map((path) => path.replace(/\/$/, ""));
  for (const path of ignored) {
    const at = join(snapshot, path);
    if (!(await exists(at))) {
      await point(join(project, path), at);
    }
  }
}

/** The folders of a checkout that hold files, and the root. */
async function folders(root: string): Promise<Set<string>> {
  const listed = (await gitText(root, ["ls-files", "-z"])).split("\0").filter(Boolean);
  const found = new Set([""]);
  for (const file of listed) {
    for (let folder = dirname(file); folder !== "."; folder = dirname(folder)) {
      found.add(folder);
    }
  }
  return found;
}

/**
 * Two Git checkouts of the workspace, in a folder that is removed when `use` is done: `base`, the tree that the
 * workspace is now, and `preview`, the same, for a proposal to be applied to. They read the objects of the workspace
 * through alternates and write their own, so the workspace's objects are not touched.
 */
export async function snapshots<T>(root: string, use: (snapshots: Snapshots) => Promise<T>): Promise<T> {
  const project = await realpath(root);
  const { head, objects } = await checkoutHead(project);
  const scratch = await mkdtemp(join(tmpdir(), "openknot-dry-run-"));
  try {
    const working = await workingView(join(scratch, "view"), project, objects);
    const tree = await working.tree();
    const sides = { base: join(scratch, "base"), preview: join(scratch, "preview") };
    for (const side of Object.values(sides)) {
      await rawGitDir(side, project, [objects, working.store]);
      await git(side, ["read-tree", "--reset", "-u", tree]);
      await link(project, side, await folders(side));
    }
    return await use({ ...sides, head, tree });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** What a patch makes of a path in an index, against a tree: the mode and the blob that it gets, and what it was. */
type IndexChange = { before: string; mode: string; blob: string; path: string };

/** The paths that the index of a Git directory has other than a tree has (a rename is a path out and a path in). */
async function indexChanges(run: (args: string[]) => Promise<Buffer>, tree: string): Promise<IndexChange[]> {
  const fields = (await run(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", tree]))
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const changes: IndexChange[] = [];
  for (let at = 0; at < fields.length; at += 2) {
    const [before = "", mode = "", , blob = ""] = fields[at]!.slice(1).split(" ");
    changes.push({ before, mode, blob, path: fields[at + 1]! });
  }
  return changes;
}

/**
 * Write what a patch made in an index to the files of a checkout, as the user's Git writes a file: by the same
 * conversion of line ends and of attributes. A file that is there is written where it is, so it keeps its mode and its
 * place; a file that is not is made; a path that goes is removed, and the folders that it leaves empty.
 */
async function writeChanges(run: (args: string[]) => Promise<Buffer>, root: string, changes: IndexChange[]) {
  const absent = "0".repeat(6);
  for (const { mode, path } of changes) {
    if (mode === absent) {
      await rm(join(root, path), { recursive: true, force: true });
      for (let folder = dirname(join(root, path)); folder !== root; folder = dirname(folder)) {
        try {
          await rmdir(folder);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
            throw error;
          }
          break;
        }
      }
    }
  }
  for (const { before, mode, blob, path } of changes) {
    if (mode === absent) {
      continue;
    }
    const full = join(root, path);
    const existing = await lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (!unreadable.has(error.code ?? "")) {
        throw error;
      }
      return undefined;
    });
    if (mode === "120000") {
      await rm(full, { recursive: true, force: true });
      await mkdir(dirname(full), { recursive: true });
      await symlink((await run(["cat-file", "blob", blob])).toString("utf8"), full);
      continue;
    }
    if (existing && !existing.isFile()) {
      await rm(full, { recursive: true, force: true });
    }
    await mkdir(dirname(full), { recursive: true });
    const executable = mode === "100755";
    await writeFile(full, await run(["cat-file", "--filters", `--path=${path}`, blob]), {
      mode: executable ? 0o755 : 0o644,
    });
    if (existing?.isFile() && before !== mode) {
      await chmod(full, executable ? 0o755 : 0o644);
    }
  }
}

/** The cards of an architecture as the report of their proposal tells them. */
const view = ({ id, status, cards }: Architecture): Architecture => ({ id, status, cards });
const architectureReport = (architecture: Cards): Report => ({
  status: architecture.status,
  phase: "architecture",
  id: architecture.id,
  selection: architecture.selection,
  summary: architecture.summary,
  architecture: view(architecture),
});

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

/** Proposals for changes of the workspace at `root`: dry-run on a snapshot of it, and applied to it only when approved. */
export class DryRun {
  readonly #root: string;
  readonly #entries = new Map<string, Entry>();
  /** What each selection is doing: a proposal, an approval and an apply of one selection are done one after another. */
  readonly #turns = new Map<string, Promise<unknown>>();
  #tree: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.#root = root;
  }

  #serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.#turns.get(key) ?? Promise.resolve()).then(run, run);
    this.#turns.set(key, turn);
    return turn;
  }

  /**
   * What touches the working tree of the workspace, or reads what a patch is checked against, is done one at a time:
   * whatever the selection that it is for, and whatever the process that does it.
   */
  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const locked = () => withWorkspaceLock(this.#root, run);
    const turn = this.#tree.then(locked, locked);
    this.#tree = turn;
    return turn;
  }

  /**
   * The cards, checked against the graph that the working state has for a selection and the names that its code refers
   * to: one analysis of the working state tells both.
   */
  #resolve(selection: Selection, cards: CardInput[]) {
    return withApplicationGraph(
      this.#root,
      selection.applicationId,
      selection.launch,
      ({ structuredContent }, inspect) => {
        const graph =
          "descriptionGraph" in structuredContent
            ? (structuredContent.descriptionGraph as Graph | undefined)
            : undefined;
        if (!graph) {
          throw new Error(texts.server.unknownApplication);
        }
        const files = new Set(
          [graph.app, ...graph.definitions].flatMap((node) => (node?.location ? [node.location.file] : [])),
        );
        const names = new Set(
          [...files].flatMap((file) => {
            const source = inspect.sourceFile(file);
            return source ? [...referencedNames(inspect, source)] : [];
          }),
        );
        return resolveCards(graph, cards, (name) => names.has(name));
      },
    );
  }

  /** The tree that the working state of the workspace is now, and its HEAD. */
  async #state(): Promise<{ head: string; tree: string }> {
    const root = await realpath(this.#root);
    const { head, objects } = await checkoutHead(root);
    const scratch = await mkdtemp(join(tmpdir(), "openknot-dry-run-"));
    try {
      return { head, tree: await (await workingView(join(scratch, "view"), root, objects)).tree() };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Propose the cards of a change for a selection, after checking them against its graph. Cards that are not valid are
   * told by field and nothing is stored; the proposal of the selection, whatever it was, is replaced by the cards.
   */
  proposeArchitecture(
    selection: Selection,
    summary: string,
    cards: CardInput[],
  ): Promise<{ report: Report } | { errors: FieldError[] }> {
    const key = selectionKey({ id: selection.applicationId, launch: selection.launch });
    return this.#serialized(key, async () => {
      const resolved = await this.#exclusive(async () => await this.#resolve(selection, cards));
      if ("errors" in resolved) {
        return resolved;
      }
      const architecture = { id: randomUUID(), status: "proposed" as const, cards: resolved.cards, selection, summary };
      this.#entries.set(key, { architecture });
      return { report: architectureReport(architecture) };
    });
  }

  /** Approve the architecture that was proposed, which lets its patch be proposed. */
  approveArchitecture(id: string): Promise<Report> {
    const key = [...this.#entries.entries()].find(([, entry]) => entry.architecture?.id === id)?.[0];
    if (key === undefined) {
      return Promise.reject(new Error(texts.dryRun.unknownArchitecture));
    }
    return this.#serialized(key, async () => {
      const entry = this.#entries.get(key);
      if (entry?.architecture?.id !== id) {
        throw new Error(texts.dryRun.unknownArchitecture);
      }
      const architecture = { ...entry.architecture, status: "approved" as const };
      this.#entries.set(key, { ...entry, architecture });
      return architectureReport(architecture);
    });
  }

  /**
   * Apply a unified diff to a snapshot of the workspace, and report what it changes in the graph of the selection and in
   * the files. A patch that changes nothing, adds a file that Git ignores or leaves conflict markers is refused. The
   * patch is for an approved architecture of the selection, whose cards still mean what they meant when they were
   * proposed, and it is compared with them.
   */
  propose(selection: Selection, patch: string, summary: string, architectureId: string): Promise<Report> {
    const key = selectionKey({ id: selection.applicationId, launch: selection.launch });
    return this.#serialized(key, async () => {
      const architecture = this.#entries.get(key)?.architecture;
      if (architecture?.id !== architectureId) {
        throw new Error(texts.dryRun.unknownArchitecture);
      }
      if (architecture.status !== "approved") {
        throw new Error(texts.dryRun.architectureNotApproved);
      }
      return this.#exclusive(async () => {
        const now = await this.#resolve(selection, cardInputs(architecture.cards));
        if ("errors" in now || JSON.stringify(now.cards) !== JSON.stringify(architecture.cards)) {
          throw new Error(texts.dryRun.architectureStale);
        }
        return this.#dryRun(key, selection, patch, summary, architecture);
      });
    });
  }

  #dryRun(key: string, selection: Selection, patch: string, summary: string, architecture: Cards): Promise<Report> {
    return snapshots(this.#root, async ({ base, preview, head, tree }) => {
      const input = Buffer.from(patch, "utf8");
      // A path that the user's checkout does not have on disk (it is outside the sparse checkout) is not one to change.
      const paths = await patchPaths(this.#root, input);
      const [outside] = await this.#outside(paths);
      if (outside !== undefined) {
        throw new Error(texts.dryRun.outsideCheckout(outside));
      }
      const ignored = await this.#ignoredUntracked(paths);
      if (ignored !== undefined) {
        throw new Error(texts.dryRun.addsIgnored(ignored));
      }
      await git(preview, ["apply", "--check", "--index", "-"], { input });
      await git(preview, ["apply", "--index", "-"], { input });
      const afterTree = await gitText(preview, ["write-tree"]);
      const files = changedFiles(
        await git(preview, ["diff", "--cached", "--name-status", "-z", "--no-color", "--find-renames", tree]),
      );
      if (!files.length) {
        throw new Error(texts.dryRun.changesNothing);
      }
      const changes = await indexChanges((args) => git(preview, args), tree);
      // Where the user's Git does not track modes, it records none: a file that the patch makes executable, or not, is not one.
      if (!(await configuredBoolean(this.#root, "core.fileMode", true))) {
        const executable = changes.find(({ before, mode, path }) => {
          const from = files.find((file) => file.path === path)?.from;
          const prior =
            from === undefined ? before : (changes.find((change) => change.path === from)?.before ?? "000000");
          return mode !== "000000" && prior !== mode && (prior === "100755" || mode === "100755");
        });
        if (executable) {
          throw new Error(texts.dryRun.changesMode(executable.path));
        }
      }
      const submodule = changes.find(({ before, mode }) => before === "160000" || mode === "160000");
      if (submodule) {
        throw new Error(texts.dryRun.changesSubmodule(submodule.path));
      }
      for (const file of files) {
        if (
          file.status !== "D" &&
          (await this.#marked(preview, file.path)) &&
          !(await this.#marked(base, file.from ?? file.path))
        ) {
          throw new Error(texts.dryRun.leavesMarkers(file.path));
        }
      }
      const canonical = await git(preview, [
        "diff",
        "--cached",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--binary",
        "--full-index",
        "--find-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        tree,
        "--",
      ]);
      const patchText = canonical.toString("utf8");
      const { judged, ...analysis } = await blueprintDiff(
        base,
        preview,
        this.#root,
        selection.applicationId,
        files,
        selection.launch,
        (observed) => conformance(architecture, observed, patchText, files),
      );
      const id = randomUUID();
      const report: Proposal["report"] = {
        ...analysis,
        status: analysis.conflicts.length ? "conflict" : "ready",
        phase: "implementation",
        id,
        selection,
        summary,
        patch: patchText,
        files,
        architecture: view(architecture),
        conformance: judged,
      };
      this.#entries.set(key, {
        architecture,
        proposal: {
          id,
          architectureId: architecture.id,
          baseHead: head,
          baseTree: tree,
          afterTree,
          patch: canonical,
          report,
        },
      });
      return report;
    });
  }

  /** What the selection has proposed: the patch that was last dry-run, or else its cards, or that there is none. */
  status(selection: Selection): Report {
    const entry = this.#entries.get(selectionKey({ id: selection.applicationId, launch: selection.launch }));
    return (
      entry?.proposal?.report ?? (entry?.architecture ? architectureReport(entry.architecture) : { status: "none" })
    );
  }

  /**
   * Apply a proposal to the working tree, when each of its guard changes is approved and the workspace is as it was
   * when the proposal was dry-run. The index stays as it is and nothing is committed. What the working tree holds
   * afterwards is checked against what the dry run made.
   */
  apply(id: string, approvedGuards: string[]): Promise<Applied> {
    const key = [...this.#entries.entries()].find(([, entry]) => entry.proposal?.id === id)?.[0];
    if (key === undefined) {
      return Promise.reject(new Error(texts.dryRun.unknownProposal));
    }
    return this.#serialized(key, () => this.#exclusive(() => this.#apply(key, id, approvedGuards)));
  }

  async #apply(key: string, id: string, approvedGuards: string[]): Promise<Applied> {
    const { architecture, proposal } = this.#entries.get(key) ?? {};
    if (proposal?.id !== id) {
      throw new Error(texts.dryRun.unknownProposal);
    }
    if (architecture?.id !== proposal.architectureId || architecture.status !== "approved") {
      throw new Error(texts.dryRun.architectureChanged);
    }
    if (proposal.report.status !== "ready") {
      throw new Error(texts.dryRun.hasConflicts);
    }
    const agreement = proposal.report.conformance;
    if (agreement.missing.length || agreement.unexpected.length) {
      throw new Error(texts.dryRun.notConforming(agreement.missing, agreement.unexpected));
    }
    const expected = proposal.report.guards.map((guard) => guard.id);
    if (
      new Set(approvedGuards).size !== approvedGuards.length ||
      approvedGuards.length !== expected.length ||
      !expected.every((guard) => approvedGuards.includes(guard))
    ) {
      throw new Error(texts.dryRun.approveGuards(expected));
    }
    const root = await realpath(this.#root);
    const unchanged = async () => {
      const now = await this.#state();
      if (now.head !== proposal.baseHead || now.tree !== proposal.baseTree) {
        throw new Error(texts.dryRun.baseChanged);
      }
    };
    await unchanged();
    // The patch is applied in the index of a Git directory of ours, all of it or none, and only then written to the files.
    const scratch = await mkdtemp(join(tmpdir(), "openknot-dry-run-"));
    try {
      const { objects } = await checkoutHead(root);
      const working = await workingView(join(scratch, "view"), root, objects);
      if ((await working.tree()) !== proposal.baseTree) {
        throw new Error(texts.dryRun.baseChanged);
      }
      await working.git(["apply", "--cached", "--check", "-"], { input: proposal.patch });
      await working.git(["apply", "--cached", "-"], { input: proposal.patch });
      await writeChanges(working.git, root, await indexChanges(working.git, proposal.baseTree));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    if ((await this.#state()).tree !== proposal.afterTree) {
      throw new Error(texts.dryRun.treeDiffers);
    }
    this.#entries.delete(key);
    return { status: "applied", id, files: (proposal.report.files ?? []).map((file) => file.path) };
  }

  /**
   * The first of these paths that the checkout does not track and that Git ignores, by all the rules of the checkout and
   * of its user: a change of it is not one that the user's Git would see.
   */
  async #ignoredUntracked(paths: string[]): Promise<string | undefined> {
    const tracked = new Set(
      (await git(this.#root, ["--literal-pathspecs", "ls-files", "-z", "--", ...paths])).toString("utf8").split("\0"),
    );
    const untracked = paths.filter((path) => !tracked.has(path));
    if (!untracked.length) {
      return undefined;
    }
    try {
      const ignored = await git(this.#root, ["check-ignore", "--no-index", "-z", "--stdin"], {
        input: `${untracked.join("\0")}\0`,
      });
      return ignored.toString("utf8").split("\0")[0];
    } catch (error) {
      if (error instanceof GitFailure && error.code === 1) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * The paths among these that the checkout does not have on disk, or would not take: its index says that a path is
   * skipped (`skip-worktree`), or the patterns of its sparse checkout leave the path out, which Git holds for a path
   * that is new as well.
   */
  async #outside(paths: string[]): Promise<string[]> {
    if (!paths.length) {
      return [];
    }
    const listed = await git(this.#root, ["--literal-pathspecs", "ls-files", "-t", "-z", "--", ...paths]);
    const skipped = listed
      .toString("utf8")
      .split("\0")
      .filter((entry) => entry.startsWith("S "))
      .map((entry) => entry.slice(2));
    if (!(await configuredBoolean(this.#root, "core.sparseCheckout", false))) {
      return skipped;
    }
    const included = (
      await git(this.#root, ["sparse-checkout", "check-rules", "-z"], { input: `${paths.join("\0")}\0` })
    )
      .toString("utf8")
      .split("\0");
    return [...new Set([...skipped, ...paths.filter((path) => !included.includes(path))])];
  }

  /** Whether a file of a checkout holds a conflict marker. */
  async #marked(root: string, path: string): Promise<boolean> {
    // A link is no file that holds text: what it points to is not the checkout's own.
    const stat = await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (!unreadable.has(error.code ?? "")) {
        throw error;
      }
      return undefined;
    });
    return !!stat?.isFile() && markers.test(await readFile(join(root, path), "utf8"));
  }
}
