import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Write a file of the user alone, whole: a reader sees the file as it was or as it is. */
export async function replaceFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, path);
}

/** The last piece of work on each file, by its path. */
const working = new Map<string, Promise<unknown>>();

/** Do pieces of work on one file one after the other: what each reads there is what the one before it wrote. */
export function inTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
  const done = (working.get(path) ?? Promise.resolve()).then(work);
  const tail = done.then(
    () => undefined,
    () => undefined,
  );
  working.set(path, tail);
  void tail.then(() => working.get(path) === tail && working.delete(path));
  return done;
}
