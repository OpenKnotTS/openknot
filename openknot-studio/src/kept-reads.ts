import { changed, changes, stampOf } from "./analysis-inputs.ts";
import type { Stamp } from "./analysis-inputs.ts";
import { keptReadsMs } from "./limits.ts";
import { isMissing } from "./missing.ts";
import { reasonOf } from "./reason.ts";
import { replaceFile } from "./replace-file.ts";
import { shortHash } from "./short-hash.ts";
import { readdirSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { constants, gunzip, gzip } from "node:zlib";

/**
 * What was read of a workspace, kept in the cache of the user: a read takes as long as the workspace is large, and the server of each
 * chat, and each start of one, would do it again. An answer is kept with the paths that it was read from, each as it was then, so
 * whether it still holds is known without the compiler, and with the targets that it is of, so that a change elsewhere in the
 * workspace leaves it as it is. Nothing here is the only copy of anything.
 */
type File<T> = { format: number; maker: string; inputs: Stamp[]; from: string[]; answer: T };
/** The form of what is kept, which goes up when an answer changes its form: one of another form cannot be drawn. */
const format = 3;
/** An answer as it was kept, and whether it holds: the workspace is still what it was read from, and this Studio is what read it. */
export type Kept<T> = {
  answer: T;
  /** The IDs of the targets that the answer was read from: none when it is of the workspace as a whole. */
  from: string[];
  /** The paths that it was read from, each as it was then. */
  inputs: Stamp[];
  current(): boolean;
  /** The paths that are not what they were when it was read, each as it was then, or nothing when another Studio read it. */
  changed(): Readonly<Stamp>[] | undefined;
};

/** The directory of what can be made again, in the home of the user: `$XDG_CACHE_HOME`, or where the platform keeps it. */
function cacheDirectory(): string {
  const { XDG_CACHE_HOME, LOCALAPPDATA } = process.env;
  if (XDG_CACHE_HOME) {
    return XDG_CACHE_HOME;
  }
  if (process.platform === "win32" && LOCALAPPDATA) {
    return LOCALAPPDATA;
  }
  return process.platform === "darwin" ? join(homedir(), "Library", "Caches") : join(homedir(), ".cache");
}
const readsDirectory = () => join(cacheDirectory(), "openknot-studio", "reads");

const pathOf = (root: string, name: string) => join(readsDirectory(), `${shortHash(root)}-${shortHash(name)}.json.gz`);

const source = fileURLToPath(new URL(".", import.meta.url));
/** The Studio that reads, as its files are now: its source without the page, the compiler and the parser. Another one may answer otherwise. */
function studioNow(): string {
  const own = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.startsWith(`ui${sep}`))
    .sort()
    .map((path) => join(source, path));
  const packages = ["typescript/unstable/sync", "oxc-parser"].map((name) => fileURLToPath(import.meta.resolve(name)));
  return shortHash(JSON.stringify([...own, ...packages].map((path) => [path, stampOf(path)])));
}
/** The Studio that this process has loaded, which is what makes its answers. */
const maker = studioNow();

const compress = promisify<Uint8Array, { level: number }, Buffer>(gzip);
const expand = promisify<Uint8Array, Buffer>(gunzip);

/**
 * An answer that was kept for a workspace, by its real path, or nothing: one that cannot be read is made again. What another Studio
 * read does not hold, as this one may answer otherwise, and is there to be shown until this one has read the workspace.
 */
export async function keptRead<T>(root: string, name: string): Promise<Kept<T> | undefined> {
  const path = pathOf(root, name);
  try {
    // The file is what `keep` wrote for the name: of the same format, it has this type.
    const kept = JSON.parse((await expand(await readFile(path))).toString()) as File<T>;
    if (kept.format !== format) {
      return undefined;
    }
    const made = () => kept.maker === studioNow();
    return {
      answer: kept.answer,
      from: kept.from,
      inputs: kept.inputs,
      current: () => made() && !changed(kept.inputs),
      changed: () => (made() ? [...changes(kept.inputs)] : undefined),
    };
  } catch (error) {
    if (!isMissing(error)) {
      console.error(`${path}: ${reasonOf(error)}`);
    }
    return undefined;
  }
}

/**
 * Keep an answer in place of the one that its name had, with the targets that it was read from. A cache that cannot be written
 * leaves the answer as good as it is.
 */
export async function keep(
  root: string,
  name: string,
  inputs: { stamps(): Stamp[] },
  answer: unknown,
  from: string[] = [],
): Promise<void> {
  const path = pathOf(root, name);
  try {
    const file: File<unknown> = { format, maker, inputs: inputs.stamps(), from, answer };
    await replaceFile(path, await compress(Buffer.from(JSON.stringify(file)), { level: constants.Z_BEST_SPEED }));
    await prune();
  } catch (error) {
    console.error(`${path}: ${reasonOf(error)}`);
  }
}

/** Remove what no read has replaced for `keptReadsMs`: its workspace is gone, or nobody reads it. */
async function prune(): Promise<void> {
  const directory = readsDirectory();
  const oldest = Date.now() - keptReadsMs;
  await Promise.all(
    (await readdir(directory)).map(async (name) => {
      const path = join(directory, name);
      // Another process may have removed it, or given a file that it was writing its name.
      const file = await stat(path).catch(() => undefined);
      if (file && file.mtimeMs < oldest) {
        await rm(path, { force: true });
      }
    }),
  );
}
