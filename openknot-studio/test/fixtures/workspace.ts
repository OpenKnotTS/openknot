import type { Graph } from "../../src/graph.ts";
import { stopAnalyses } from "../../src/plan-analysis.ts";
import { discoveredKinds, withStaticTargets } from "../../src/static-graph.ts";
import { linkPackages, packageEntry } from "./packages.ts";
import { connectStudio, serverPath } from "./studio.ts";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryPath = fileURLToPath(new URL("../../..", import.meta.url));

/** The OpenKnot packages that a fixture workspace links: a package of it that uses them declares them, as pnpm requires. */
const openKnotDependencies = { "@openknot-ts/wire": "*", "@openknot-ts/flow": "*", "@openknot-ts/behavior": "*" };

/** The manifest of a package of a fixture workspace, with what it declares and the OpenKnot packages that it uses. */
export const packageManifest = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ dependencies: openKnotDependencies, ...fields });

/** The manifest of a package of a fixture workspace that depends on others of it, which is what makes them its own. */
export const packageUsing = (name: string, ...uses: string[]) =>
  packageManifest({
    name,
    dependencies: { ...openKnotDependencies, ...Object.fromEntries(uses.map((use) => [use, "workspace:*"])) },
  });

/** The manifest of a package of a fixture workspace that is an ES module. */
export const moduleManifest = packageManifest({ type: "module" });

/** A workspace in which the OpenKnot packages resolve to this checkout, in a new temporary folder. */
async function preparedWorkspace(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await linkPackages(root, "wire", "flow", "behavior");
  // The workspace is a package that declares what it links, and what is under it can use that.
  await writeFile(join(root, "package.json"), packageManifest());
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      extends: join(repositoryPath, "tsconfig.base.json"),
      compilerOptions: { types: [], incremental: false },
      include: ["**/*.ts"],
      exclude: ["node_modules"],
    }),
  );
  return root;
}

/** A temporary workspace in which the OpenKnot packages resolve to this checkout; it is removed after the test. */
export async function temporaryWorkspace(t: TestContext, prefix: string) {
  const root = await preparedWorkspace(prefix);
  t.after(() => {
    stopAnalyses();
    return rm(root, { recursive: true, force: true });
  });
  return root;
}

/** Workspaces that a file of tests makes once for each key, by `make` (a repository, say, and what is read of it), which no test changes. */
export function sharedWorkspaces<T>(prefix: string, make: (root: string, key: string) => Promise<T>) {
  const made = new Map<string, Promise<{ root: string; made: T }>>();
  after(async () => {
    for (const workspace of made.values()) {
      await rm((await workspace).root, { recursive: true, force: true });
    }
  });
  return (key: string) => {
    if (!made.has(key)) {
      made.set(
        key,
        preparedWorkspace(prefix).then(async (root) => ({ root, made: await make(root, key) })),
      );
    }
    return made.get(key)!;
  };
}

/** The same, with a copy of the workspace for every test that asks for it: the copy is the test's own, and is removed after the test. */
export function workspaceTemplates<T>(prefix: string, make: (root: string, key: string) => Promise<T>) {
  const templates = sharedWorkspaces(prefix, make);
  return async (t: TestContext, key: string) => {
    const template = await templates(key);
    const root = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => {
      stopAnalyses();
      return rm(root, { recursive: true, force: true });
    });
    await cp(template.root, root, { recursive: true, verbatimSymlinks: true });
    return { root, made: template.made };
  };
}

/** The real server, started in the directory that it describes. */
export const connectStudioIn = (cwd: string, capabilities?: object) =>
  connectStudio({ command: process.execPath, args: [serverPath], cwd }, capabilities);

/** Node can require these synchronous ESM files directly. The package exports are import-only. */
export function commonJsApi(name: "flow" | "wire"): string {
  return `require(${JSON.stringify(packageEntry(name))})`;
}

export function commonJsExportTypes(file: string): Record<string, string> {
  const types = execFileSync(
    process.execPath,
    [
      "-e",
      "const exports = require(process.argv[1]); console.log(JSON.stringify(Object.fromEntries(Object.entries(exports).map(([key, value]) => [key, typeof value]))));",
      file,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(types);
}

/** The declaration that a composition is, which its ID names: a composition is called by its package. */
export const declarationOf = ({ id }: { id: string }) => decodeURIComponent(id.split(":").at(-2)!);

/** The targets of a workspace, each with its graph: of the target with an ID, the first one (`null`), or all of them. */
export async function staticTargets(root: string, files?: string[], selection?: string | null) {
  return withStaticTargets(root, files, (targets, describe) => {
    const first = () =>
      discoveredKinds.map((kind) => targets.find((target) => target.application.kind === kind)).find(Boolean);
    const selected =
      selection === undefined
        ? targets
        : [selection === null ? first() : targets.find((target) => target.application.id === selection)];
    return targets.map((target) => ({
      ...target,
      graph: selected.includes(target) ? describe(target) : ({ definitions: [], problems: [] } satisfies Graph),
    }));
  });
}
