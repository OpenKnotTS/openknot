import { inside } from "./inside.ts";
import { isMissing } from "./missing.ts";
import { texts } from "./texts/index.ts";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** A file as the page shows it whole: its real path, its `file:` URL and its text. */
export type SourceFile = { path: string; uri: string; text: string };

/**
 * The whole text of a file of the workspace that the graph is of (the first of `folders`), by the path that a knot says, which is from
 * the workspace, or by an absolute one. The others are the folders that the page is of besides, by their real paths. The real path of the
 * file, with the links resolved, is what is judged: a file that is under none of them is not read, whichever way it was named. The
 * answer has the real path, and its `file:` URL, by which a host opens it.
 */
export async function sourceFile(folders: readonly [string, ...string[]], path: string): Promise<SourceFile> {
  const named = resolve(folders[0], path);
  const real = await realpath(named).catch((error) => {
    if (isMissing(error)) {
      throw new Error(texts.server.sourceFileMissing(path));
    }
    throw error;
  });
  if (!folders.some((folder) => inside(folder, real))) {
    throw new Error(texts.server.sourceFileOutside(path));
  }
  if (!(await stat(real)).isFile()) {
    throw new Error(texts.server.sourceFileNotFile(path));
  }
  return { path: real, uri: pathToFileURL(real).href, text: await readFile(real, "utf8") };
}
