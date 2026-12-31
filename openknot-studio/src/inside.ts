import { isAbsolute, relative, sep } from "node:path";

/** The path of what is in a folder, from that folder: "" for the folder itself, and nothing for what is outside it. */
export function inside(root: string, path: string): string | undefined {
  const within = relative(root, path);
  return within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) ? undefined : within;
}
