import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../../openknot/skills/openknot", import.meta.url));

/** The file that a skill begins with: the others are named in it, by their path from it. */
export const skillEntry = "SKILL.md";

/** The OpenKnot skill of the package `openknot`: when to use it, in its own words, and the text of each of its files by its path. */
export async function readSkill() {
  const found = (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  const files = new Map(
    await Promise.all(
      found.map(async ({ parentPath, name }) => {
        const file = join(parentPath, name);
        return [relative(directory, file).split(sep).join("/"), await readFile(file, "utf8")] as const;
      }),
    ),
  );
  const description = /^description: (.+)$/m.exec(files.get(skillEntry) ?? "")?.[1];
  if (description === undefined) {
    throw new Error(`${join(directory, skillEntry)} has no description.`);
  }
  return { description, files };
}
