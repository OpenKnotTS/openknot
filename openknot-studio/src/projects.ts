import { inCheckout, worktrees } from "./git.ts";
import { isFolder } from "./plans.ts";
import { realpath } from "node:fs/promises";

/** The folders of a project, by their real paths: the one that its worktrees are of, and then each worktree. */
export type Project = string[];

/** The folders of the project that a folder is of: the checkouts of its repository that are still there, or itself alone. */
async function projectOf(directory: string): Promise<Project> {
  const listed = (await inCheckout(directory)) ? await worktrees(directory) : [];
  const there = await Promise.all(listed.map(async (path) => ((await isFolder(path)) ? [await realpath(path)] : [])));
  return there.flat();
}

/** The projects of some folders, each project once and in the order that its first folder has, with every folder that was named. */
export async function projectsOf(directories: string[]): Promise<Project[]> {
  const known = await Promise.all(directories.map(isFolder));
  const projects: Project[] = [];
  for (const directory of directories.filter((_, at) => known[at])) {
    if (projects.some((folders) => folders.includes(directory))) {
      continue;
    }
    const folders = await projectOf(directory);
    const same = projects.find(([first]) => first !== undefined && first === folders[0]);
    if (same) {
      same.push(directory);
    } else {
      projects.push(folders.includes(directory) ? folders : [...folders, directory]);
    }
  }
  return projects;
}
