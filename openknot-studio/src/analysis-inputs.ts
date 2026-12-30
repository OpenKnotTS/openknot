import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * What decides how a folder is resolved without the compiler opening it: the configuration that could appear above the workspace,
 * and what the package manager records of what it installed. The lockfile is the one of pnpm, the manager of this repository.
 */
const ambient = [
  "tsconfig.json",
  "jsconfig.json",
  "package.json",
  "pnpm-lock.yaml",
  join("node_modules", ".modules.yaml"),
];

/** A path, and how it was when it was looked at. */
export type Stamp = [path: string, stamp: string];

/** How a path is as far as an analysis is concerned: which file it is, how big and when it was written, or that there is none. */
export function stampOf(path: string): string {
  try {
    const entry = statSync(path, { throwIfNoEntry: false });
    return entry ? `${entry.ino}:${entry.size}:${entry.mtimeMs}` : "missing";
  } catch (error) {
    // What cannot be looked at (a folder that may not be searched) is a value of its own, and it is another one when it can be.
    return (error as NodeJS.ErrnoException).code ?? "unreadable";
  }
}

/** Whether any path is not what it was when it was stamped. */
export function changed(stamps: Iterable<Readonly<Stamp>>): boolean {
  for (const [path, stamp] of stamps) {
    if (stampOf(path) !== stamp) {
      return true;
    }
  }
  return false;
}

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

  /** Whether any path is not what it was when the analysis read it. */
  changed(): boolean {
    return changed(this.#stamps);
  }

  /** What was read so far, to tell later, and in another process, whether it is what it was. */
  stamps(): Stamp[] {
    return [...this.#stamps];
  }
}
