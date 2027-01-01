import { execFile } from "node:child_process";

/**
 * Settings of the user or of the project that change what Git writes or reads of a patch, a tree or a message. Every
 * command overrides them, so that what Studio gets of Git does not depend on them: no color, no fixing of whitespace,
 * no abbreviated names, one way to prefix and to quote paths, one form and one order of a patch, and one search for what
 * was renamed. The settings that convert line ends are not here: they are the user's own, where files are read and
 * written (see `configured`).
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
  "diff.submodule=short",
  "diff.suppressBlankEmpty=false",
  "diff.renameLimit=1000",
  "diff.orderFile=/dev/null",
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
    // Git may end before it has read its input, and the pipe says so. What Git ended with says the rest.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

/**
 * What a checkout's effective settings say of some keys (its own, the user's and the system's), without those that none sets. Git
 * lists each setting in the order that it reads them, where the last of a key is the one that holds, and one without a value is on.
 * It exits with 1 when none of the keys is set, and for nothing else.
 */
export async function configured(root: string, keys: readonly string[]): Promise<Map<string, string>> {
  const names = keys.map((key) => key.toLowerCase().replaceAll(".", "\\."));
  try {
    const listed = await git(root, ["config", "-z", "--get-regexp", `^(${names.join("|")})$`]);
    return new Map(
      listed
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .map((setting) => {
          const end = setting.indexOf("\n");
          return end < 0 ? [setting, "true"] : [setting.slice(0, end), setting.slice(end + 1)];
        }),
    );
  } catch (error) {
    if (error instanceof GitFailure && error.code === 1) {
      return new Map();
    }
    throw error;
  }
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

/**
 * The folders of the checkouts of a repository, the main one first. Git lists the main one by where the Git directory is, and that of a
 * submodule is not in its checkout, so Git is asked there for the checkout that it is of: a bare repository has none.
 */
export async function worktrees(root: string): Promise<string[]> {
  const listed = await gitText(root, ["worktree", "list", "--porcelain"]);
  const [main, ...linked] = listed.split("\n\n").map((entry) => entry.split("\n", 1)[0]!.slice("worktree ".length));
  try {
    return [await gitText(main!, ["rev-parse", "--show-toplevel"]), ...linked];
  } catch (error) {
    if (error instanceof GitFailure && error.code === 128) {
      return linked;
    }
    throw error;
  }
}

/**
 * The files of a Git checkout that Git sees: those it tracks, and those that it does not ignore. Git lists a file that a merge
 * left in conflict for each side of it.
 */
export async function checkoutFiles(root: string): Promise<string[]> {
  const listed = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return [...new Set(listed.toString("utf8").split("\0").filter(Boolean))];
}
