import { nothingIfMissing } from "./read-file.ts";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";

/** Write a file of the user alone, whole: a reader sees the file as it was or as it is. */
export async function replaceFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, path);
}

/** The last piece of work on each file, by its path. */
const working = new Map<string, Promise<unknown>>();

/**
 * Do pieces of work on one file one after the other: what each reads there is what the one before it wrote, whichever server of the user
 * does it.
 */
export function inTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
  const done = (working.get(path) ?? Promise.resolve()).then(() => alone(path, work));
  const tail = done.then(
    () => undefined,
    () => undefined,
  );
  working.set(path, tail);
  void tail.then(() => working.get(path) === tail && working.delete(path));
  return done;
}

/** How long a process may hold a file, in ms: a piece of work takes a few, so who holds it for longer has ended before it let go of it. */
const heldMs = 10_000;

/** Work on a file while no other process does: the one that makes the file `.lock` beside it holds it, until it removes that. */
async function alone<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  while (!(await takes(lock))) {
    const held = await stat(lock).catch(nothingIfMissing);
    if (held && held.mtimeMs < Date.now() - heldMs) {
      await rm(lock, { force: true });
    } else {
      await setTimeout(5);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

/** Whether this process is the one that made the lock. */
async function takes(lock: string): Promise<boolean> {
  try {
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
}
