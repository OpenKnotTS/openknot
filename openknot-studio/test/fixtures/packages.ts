import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type PackageName = "behavior" | "error-reporting" | "flow" | "logging" | "tracing" | "wire";

/** The packages of this checkout that an application installs, and the folder that each is in. */
const folders: Record<PackageName, string> = {
  behavior: "openknot-behavior",
  "error-reporting": "openknot-capabilities/error-reporting",
  flow: "openknot-flow",
  logging: "openknot-capabilities/logging",
  tracing: "openknot-capabilities/tracing",
  wire: "openknot-wire",
};

/**
 * The OpenKnot packages as an application has them installed: what each publishes, and nothing else of this checkout. A link to the
 * checkout itself would have the compiler open the whole project of each package, with its tests, in every analysis.
 */
const installed = join(mkdtempSync(join(realpathSync(tmpdir()), "studio-packages-")), "node_modules");
process.on("exit", () => rmSync(dirname(installed), { recursive: true, force: true }));
for (const [name, folder] of Object.entries(folders)) {
  const from = fileURLToPath(new URL(`../../../${folder}`, import.meta.url));
  const to = join(installed, "@openknot-ts", name);
  const { files } = JSON.parse(readFileSync(join(from, "package.json"), "utf8")) as { files: string[] };
  for (const file of ["package.json", ...files]) {
    cpSync(join(from, file), join(to, file), { recursive: true });
  }
}
mkdirSync(join(installed, "@standard-schema"));
symlinkSync(
  realpathSync(fileURLToPath(new URL("../../../openknot-wire/node_modules/@standard-schema/spec", import.meta.url))),
  join(installed, "@standard-schema/spec"),
);

/** Where an installed OpenKnot package is. */
export const packagePath = (name: PackageName) => join(installed, "@openknot-ts", name);

/** The module that an installed OpenKnot package is imported as. */
export const packageEntry = (name: PackageName) => join(packagePath(name), "dist/index.js");

/** Install OpenKnot packages in a folder, as a package manager links them there. */
export async function linkPackages(root: string, ...names: PackageName[]) {
  const scope = join(root, "node_modules/@openknot-ts");
  await mkdir(scope, { recursive: true });
  for (const name of names) {
    await symlink(packagePath(name), join(scope, name));
  }
}
