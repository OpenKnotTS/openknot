import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * What decides how a folder is resolved without the compiler opening it: the configuration that could appear above the workspace,
 * and what each package manager writes when it installs. The compiler does not say what it looked for and did not find, as the types of
 * a package that has none.
 */
const ambient = [
  "tsconfig.json",
  "jsconfig.json",
  "package.json",
  "pnpm-lock.yaml",
  "bun.lock",
  ...[".modules.yaml", ".package-lock.json", ".yarn-state.yml", ".yarn-integrity"].map((name) =>
    join("node_modules", name),
  ),
];

/** Whether a file is a script by its name: what the compiler and the parser read. */
export const isScriptSource = (file: string) => /\.[cm]?[jt]sx?$/.test(file);

/** What a path is where there is nothing. */
const missing = "missing";

/** A path, and how it was when it was looked at. */
export type Stamp = [path: string, stamp: string];

/** What the stamp of a folder begins with: a folder is what it holds, which changes when something appears in it or is gone. */
const folder = "folder:";

/**
 * How a path is as far as an analysis is concerned: which file it is, how big and when it was written, which folder it is and when
 * something appeared in it or was gone, or that there is none.
 */
export function stampOf(path: string): string {
  try {
    const entry = statSync(path, { throwIfNoEntry: false });
    if (!entry) {
      return missing;
    }
    return entry.isDirectory()
      ? `${folder}${entry.ino}:${entry.mtimeMs}`
      : `${entry.ino}:${entry.size}:${entry.mtimeMs}`;
  } catch (error) {
    // What cannot be looked at (a folder that may not be searched) is a value of its own, and it is another one when it can be.
    return (error as NodeJS.ErrnoException).code ?? "unreadable";
  }
}

/** Whether a stamp is of a folder. */
export const isFolderStamp = (stamp: string) => stamp.startsWith(folder);

/** The paths that are not what they were when they were stamped, each with the stamp that it had, as they are looked at. */
export function* changes(stamps: Iterable<Readonly<Stamp>>): Generator<Readonly<Stamp>> {
  for (const stamped of stamps) {
    if (stampOf(stamped[0]) !== stamped[1]) {
      yield stamped;
    }
  }
}

/** Whether any path is not what it was when it was stamped. */
export const changed = (stamps: Iterable<Readonly<Stamp>>): boolean => !changes(stamps).next().done;

/**
 * The paths that an analysis read, each as it was when the analysis first read it: stamped before the read, so that a file that is
 * written while the analysis goes on is another file at the next check. A path that is missing is one too, as what appears there
 * changes the analysis. Nothing is read: a check looks at those paths and no others.
 */
export class Inputs {
  readonly #stamps = new Map<string, string>();

  /** Start with what the folder is resolved by, in it and in every folder above it. */
  constructor(root: string) {
    for (let dir = resolve(root); ; dir = dirname(dir)) {
      for (const name of ambient) {
        this.add(join(dir, name));
      }
      if (dirname(dir) === dir) {
        break;
      }
    }
  }

  add(path: string): void {
    if (!this.#stamps.has(path)) {
      this.#stamps.set(path, stampOf(path));
    }
  }

  /** Add a file that is looked for. Where there is none, the folder that it would be in is what changes when it appears. */
  seek(path: string): void {
    this.add(existsSync(path) ? path : dirname(path));
  }

  /** Whether any path is not what it was when the analysis read it. */
  changed(): boolean {
    return changed(this.#stamps);
  }

  /**
   * Whether an import may lead elsewhere than when the analysis read it: a path appeared or is gone, which its folder tells, or a
   * manifest or a configuration is another. What is written in a script that stays where it is leads no import elsewhere.
   */
  redirected(): boolean {
    return [...changes(this.#stamps)].some(([path]) => !isScriptSource(path) || stampOf(path) === missing);
  }

  /**
   * Take what another analysis read of the paths that this one did not look at, each as it was then: what is put together from
   * both is of both. A path that this one looked at is as this one saw it.
   */
  adopt(stamps: Iterable<Readonly<Stamp>>): void {
    for (const [path, stamp] of stamps) {
      if (!this.#stamps.has(path)) {
        this.#stamps.set(path, stamp);
      }
    }
  }

  /** What was read so far, to tell later, and in another process, whether it is what it was. */
  stamps(): Stamp[] {
    return [...this.#stamps];
  }
}
