import type { Inputs } from "./analysis-inputs.ts";
import { isMissing } from "./missing.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** A `package.json` that cannot be read as the JSON object of a manifest. The workspace has something that Studio cannot go on without. */
class ManifestError extends Error {}

/**
 * The manifest in a file: nothing where there is no such file, and an error that names the file for any other failure
 * (a file that cannot be read, or that is no JSON object).
 */
export function readManifest(file: string): Record<string, any> | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isMissing(error)) {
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

/** Possible entry files for a package export. The checker confirms the active condition. */
function packagePaths(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(packagePaths) : [];
}

/** Select the exact export before the most specific matching pattern. */
function packageExportKey(table: Record<string, unknown>, subpath: string): string | undefined {
  if (Object.hasOwn(table, subpath) && !subpath.includes("*") && !subpath.endsWith("/")) {
    return subpath;
  }
  let best: { pattern: string; prefix: string; suffix: string } | undefined;
  for (const pattern of Object.keys(table)) {
    const [prefix, suffix, extra] = pattern.split("*");
    if (
      prefix !== undefined &&
      suffix !== undefined &&
      extra === undefined &&
      subpath.length > prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      (!best || prefix.length > best.prefix.length || (prefix === best.prefix && pattern.length > best.pattern.length))
    ) {
      best = { pattern, prefix, suffix };
    }
  }
  return best?.pattern;
}

function packageEntries(table: Record<string, unknown>, subpath: string): string[] {
  const key = packageExportKey(table, subpath);
  if (!key || key === subpath) {
    return key ? packagePaths(table[key]) : [];
  }
  const [prefix, suffix] = key.split("*");
  const wildcard = subpath.slice(prefix!.length, subpath.length - suffix!.length);
  return packagePaths(table[key]).map((path) => path.replaceAll("*", () => wildcard));
}

/** The packages that an analysis looks at: what is asked of a folder is looked up once. */
export class Packages {
  readonly #manifests = new Map<string, ReturnType<typeof readManifest>>();
  readonly #directories = new Map<string, string | undefined>();
  readonly #owners = new Map<string, string | undefined>();
  readonly #installed = new Map<string, string | undefined>();
  readonly #inputs: Inputs | undefined;

  constructor(inputs?: Inputs) {
    this.#inputs = inputs;
  }

  /** The manifest that is in a folder. */
  manifest(dir: string): ReturnType<typeof readManifest> {
    if (!this.#manifests.has(dir)) {
      const path = join(dir, "package.json");
      if (existsSync(path)) {
        this.#inputs?.add(path);
      }
      this.#manifests.set(dir, readManifest(path));
    }
    return this.#manifests.get(dir);
  }

  /**
   * The nearest folder, from `dir` up, that has a package.json: the package that a file belongs to, or nothing for a file that no
   * manifest is above.
   */
  directory(dir: string): string | undefined {
    return nearest(dir, this.#directories, (folder) => existsSync(join(folder, "package.json")));
  }

  /**
   * The nearest folder, from `dir` up, whose manifest has a name. One that has none is of no package of its own: it says how the files
   * below it are loaded (`{"type":"module"}` in the output of a build).
   */
  owner(dir: string): string | undefined {
    return nearest(dir, this.#owners, (folder) => this.manifest(folder)?.name !== undefined);
  }

  /** The name of the package that the files of a folder are of. */
  name(dir: string): string | undefined {
    const directory = this.owner(dir);
    const name = directory === undefined ? undefined : this.manifest(directory)?.name;
    return typeof name === "string" ? name : undefined;
  }

  /**
   * The package that a specifier names for the files of a folder, by its folder, and the paths in it that may be what the specifier
   * names, whatever the conditions of the import are.
   */
  named(dir: string, specifier: string): { directory: string; paths: string[] } | undefined {
    const own = this.directory(dir);
    const name = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
    const internal = specifier.startsWith("#");
    const directory = internal || (own && this.manifest(own)?.name === name) ? own : this.#installedAt(dir, name);
    if (directory === undefined) {
      return undefined;
    }
    const { exports, imports, types, main } = this.manifest(directory) ?? {};
    const subpath = `.${specifier.slice(name.length)}`;
    const paths = internal
      ? packageEntries(imports ?? {}, specifier)
      : exports && typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."))
        ? packageEntries(exports, subpath)
        : exports !== undefined
          ? subpath === "."
            ? packagePaths(exports)
            : []
          : subpath === "."
            ? [types, main, "./index.js"].filter((path) => typeof path === "string")
            : [subpath];
    return { directory, paths };
  }

  /** The real folder of the package that is installed under a name for the files of a folder. */
  #installedAt(dir: string, name: string): string | undefined {
    const known = this.#installed;
    const key = `${dir}\0${name}`;
    if (!known.has(key)) {
      const modules = join(dir, "node_modules");
      const path = join(modules, name);
      const parent = dirname(dir);
      const directory = existsSync(path)
        ? realpathSync(path)
        : dir === parent
          ? undefined
          : this.#installedAt(parent, name);
      if (directory === undefined) {
        // A package that is installed nowhere may be installed in any of these folders later.
        this.#inputs?.add(existsSync(modules) ? path : modules);
      }
      known.set(key, directory);
    }
    return known.get(key);
  }
}

/** The nearest folder, from `dir` up, that something is true of. `known` is what was found for the folders on the way. */
function nearest(
  dir: string,
  known: Map<string, string | undefined>,
  is: (dir: string) => boolean,
): string | undefined {
  if (!known.has(dir)) {
    const parent = dirname(dir);
    known.set(dir, is(dir) ? dir : dir === parent ? undefined : nearest(parent, known, is));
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
