import { execFile } from "node:child_process";

/**
 * Settings of the user or of the project that change what Git writes or reads of a patch, a tree or a message. Every
 * command overrides them, so that what Studio gets of Git does not depend on them: no color, no fixing of whitespace,
 * no abbreviated names, one way to prefix and to quote paths. The settings that convert line ends are not here: they are
 * the user's own, where files are read and written (see `configured`).
 */
const neutral = [
  "core.quotePath=true",
  "core.fsmonitor=false",
  "apply.whitespace=nowarn",
  "color.ui=false",
  "color.diff=false",
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.algorithm=default",
  "diff.context=3",
  "diff.interHunkContext=0",
  "diff.relative=false",
  "diff.ignoreSubmodules=none",
  "init.templateDir=",
  "submodule.recurse=false",
].flatMap((setting) => ["-c", setting]);

/** The environment of Git: what Git writes of its failures is English, and nothing of another Git run steers it. */
const environment = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  LC_ALL: "C",
});

/** A failure of Git: its exit code (or the code of the system for a Git that cannot start) and what it wrote. */
export class GitFailure extends Error {
  readonly code: number | string | undefined;
  readonly stderr: string;
  constructor(args: string[], code: number | string | undefined, stderr: string, cause: unknown) {
    super(`git ${args.join(" ")} failed${stderr.trim() ? `: ${stderr.trim()}` : ""}`, { cause });
    this.code = code;
    this.stderr = stderr;
  }
}

/** Run Git in a directory, with what it reads from `input` and with `env` added to its environment; what it wrote. */
export function git(
  root: string,
  args: string[],
  options: { env?: Record<string, string>; input?: Buffer | string } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...neutral, "-C", root, ...args],
      { encoding: "buffer", maxBuffer: 1 << 30, env: { ...environment(), ...options.env } },
      (error, stdout, stderr) => {
        if (error) {
          const { code } = error as { code?: number | string };
          reject(new GitFailure(args, code, stderr.toString("utf8"), error));
        } else {
          resolve(stdout);
        }
      },
    );
    child.stdin?.end(options.input);
  });
}

/**
 * What a checkout's effective settings say of a key (its own, the user's and the system's), or nothing where none does.
 * Git exits with 1 for a key that is not set, and for nothing else.
 */
export async function configured(root: string, key: string, type?: "path" | "bool"): Promise<string | undefined> {
  try {
    return await gitText(root, ["config", ...(type ? ["--type", type] : []), "--get", key]);
  } catch (error) {
    if (error instanceof GitFailure && error.code === 1) {
      return undefined;
    }
    throw error;
  }
}

/** What a checkout's settings say of a boolean, as Git reads it (`yes`, `on`, `1` and `True` are true), or its default. */
export async function configuredBoolean(root: string, key: string, byDefault: boolean): Promise<boolean> {
  return ((await configured(root, key, "bool")) ?? String(byDefault)) === "true";
}

/** The paths that a patch names, before and after: the files that it changes, whatever it does to them. */
export async function patchPaths(root: string, patch: Buffer | string): Promise<string[]> {
  const listed = (await git(root, ["apply", "--numstat", "-z", "-"], { input: patch })).toString("utf8").split("\0");
  const paths: string[] = [];
  for (let at = 0; at < listed.length; at++) {
    const entry = listed[at]!;
    // A rename is the counts and an empty name, then the old path and the new one.
    const [, , name] = entry.split("\t");
    if (name === "") {
      paths.push(listed[at + 1]!, listed[at + 2]!);
      at += 2;
    } else if (name !== undefined) {
      paths.push(name);
    }
  }
  return paths;
}

/** What Git wrote, as one line of text. */
export async function gitText(root: string, args: string[], options?: Parameters<typeof git>[2]): Promise<string> {
  return (await git(root, args, options)).toString("utf8").trim();
}

/** Whether a directory is in a Git checkout. A machine without Git has none; any other failure of Git is its own. */
export async function inCheckout(root: string): Promise<boolean> {
  try {
    return (await gitText(root, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch (error) {
    if (
      error instanceof GitFailure &&
      (error.code === "ENOENT" || (error.code === 128 && /not a git repository/.test(error.stderr)))
    ) {
      return false;
    }
    throw error;
  }
}

/** The files of a Git checkout that Git sees: those it tracks, and those that it does not ignore. */
export async function checkoutFiles(root: string): Promise<string[]> {
  const listed = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return listed.toString("utf8").split("\0").filter(Boolean);
}
