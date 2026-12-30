import { projectRoot } from "./plans.ts";
import { texts } from "./texts/index.ts";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * The whole text of a file of the workspace that the graph is of (`workspace`), by the path that a
 * knot says, which is from the workspace, or by an absolute one. The real path of the file, with the links resolved, is what is
 * judged: a file that is not under the real path of the workspace is not read, whichever way it was named.
 */
export async function sourceFile(workspace: string, path: string) {
  const root = await projectRoot(workspace);
  const named = resolve(root, path);
  const real = await realpath(named).catch((error) => {
    if (error.code === "ENOENT") {
      throw new Error(texts.server.sourceFileMissing(path));
    }
    throw error;
  });
  const inside = relative(root, real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(texts.server.sourceFileOutside(path));
  }
  if (!(await stat(real)).isFile()) {
    throw new Error(texts.server.sourceFileNotFile(path));
  }
  return { path: real, text: await readFile(real, "utf8") };
}
