import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** A `package.json` that cannot be read as the JSON object of a manifest. The workspace has something that Studio cannot go on without. */
class ManifestError extends Error {}

const missing = new Set(["ENOENT", "ENOTDIR"]);

/**
 * The manifest in a file: nothing where there is no such file, and an error that names the file for any other failure
 * (a file that cannot be read, or that is no JSON object).
 */
export function readManifest(file: string): Record<string, any> | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (missing.has((error as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    throw error;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ManifestError(`${file} is not valid JSON: ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new ManifestError(`${file} is not a JSON object.`);
  }
  return manifest;
}

/**
 * The nearest folder, from `dir` up, that has a package.json: the package that a file belongs to, or nothing for a file that no
 * manifest is above. `known` is what the caller has found already, so that each folder is looked up once for a snapshot.
 */
export function packageDirectory(dir: string, known: Map<string, string | undefined>): string | undefined {
  if (!known.has(dir)) {
    const parent = dirname(dir);
    known.set(
      dir,
      existsSync(join(dir, "package.json")) ? dir : dir === parent ? undefined : packageDirectory(parent, known),
    );
  }
  return known.get(dir);
}

/** Whether a package name, or a specifier that begins with one, is of the scope of OpenKnot. */
export const inOpenKnotScope = (name: unknown) => typeof name === "string" && name.startsWith("@openknot-ts/");

export const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** The name of a package that begins with `name@range`, a scoped one included: `@scope/name@range`, or a name alone. */
function nameOf(specifier: string): string {
  const at = specifier.indexOf("@", 1);
  return at === -1 ? specifier : specifier.slice(0, at);
}

/** What pnpm reads of a `workspace:` specifier: the alias that it may begin with (`name@`), and what is left of it. */
const workspaceSpecifier = /^workspace:(?:(?<alias>[^._/][^@]*)@)?(?<version>.*)$/;

/** What a dependency is on: a package by name (of the registry or of the checkout), or the folder of a package. */
export type Dependency = { name: string; registry: boolean } | { directory: string };

/**
 * What a dependency of a manifest in a folder is on. The key names the package, unless the specifier says another:
 * `npm:name@range` is the package of the registry that it names, `workspace:name@range` the package of the checkout
 * that it names, and `workspace:` followed by a relative path (`./`, `../`: pnpm sends only these to its local resolver)
 * the package in that folder, from the folder of the manifest. `workspace:*`, any other range and any other specifier are the package of the key.
 */
export function dependencyOn(key: string, specifier: unknown, folder: string): Dependency {
  if (typeof specifier === "string" && specifier.startsWith("npm:")) {
    return { name: nameOf(specifier.slice("npm:".length)), registry: true };
  }
  const workspace = typeof specifier === "string" ? workspaceSpecifier.exec(specifier)?.groups : undefined;
  if (workspace?.alias !== undefined) {
    return { name: workspace.alias, registry: false };
  }
  if (workspace && workspace.version!.startsWith(".")) {
    return { directory: resolve(folder, workspace.version!) };
  }
  return { name: key, registry: false };
}

/**
 * The packages of a checkout that each of these packages depends on, directly, by the folder of each. A dependency is on a package
 * of the checkout by the rules of `dependencyOn`, and on none when it is on the registry or on a package that is not among these.
 */
export function workspaceDependencies(
  manifests: ReadonlyMap<string, ReturnType<typeof readManifest>>,
): Map<string, Set<string>> {
  const named = new Map<string, string[]>();
  for (const [dir, manifest] of manifests) {
    if (typeof manifest?.name === "string") {
      named.set(manifest.name, [...(named.get(manifest.name) ?? []), dir]);
    }
  }
  return new Map(
    [...manifests].map(([dir, manifest]) => [
      dir,
      new Set(
        dependencyFields
          .flatMap((field) => Object.entries(manifest?.[field] ?? {}))
          .flatMap(([key, specifier]) => {
            const dependency = dependencyOn(key, specifier, dir);
            return "directory" in dependency
              ? manifests.has(dependency.directory)
                ? [dependency.directory]
                : []
              : dependency.registry
                ? []
                : (named.get(dependency.name) ?? []);
          })
          .filter((other) => other !== dir),
      ),
    ]),
  );
}
