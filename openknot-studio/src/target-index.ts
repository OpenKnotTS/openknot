import type { Inputs } from "./analysis-inputs.ts";
import { rootApis } from "./api-symbols.ts";
import {
  fileGone,
  isScriptSource,
  requireSpecifier,
  runtimeResolver,
  staticImportMode,
  scanImports,
  runtimeImportSpecifiers,
} from "./commonjs-snapshot.ts";
import type { RuntimeMode, RuntimeIndex, RuntimeImport } from "./commonjs-snapshot.ts";
import { startCompiler } from "./compiler.ts";
import { inOpenKnotScope, packageDirectory, readManifest } from "./manifest.ts";
import { readGeneratedModule, sourceMapPath } from "./source-map.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Visitor } from "oxc-parser";

const defaultModuleSuffixes = [""];
type ResolutionConfig = { base: string; paths: [string, string[]][]; baseUrl?: string; moduleSuffixes: string[] };

/** Use the compiler's merged options, including package-based and array-valued extends. */
function resolutionConfigs(files: Iterable<string>, configInputs: Set<string>, inputs?: Inputs) {
  const configByDirectory = new Map<string, string | undefined>();
  const configs = new Map<string, ResolutionConfig>();
  const { api, close } = startCompiler({
    fs: {
      readFile(file) {
        configInputs.add(file);
        inputs?.add(file);
        return undefined;
      },
    },
  });
  function find(dir: string): string | undefined {
    if (!configByDirectory.has(dir)) {
      const config = ["tsconfig.json", "jsconfig.json"].map((name) => join(dir, name)).find(existsSync);
      const parent = dirname(dir);
      configByDirectory.set(dir, config ?? (parent === dir ? undefined : find(parent)));
    }
    return configByDirectory.get(dir);
  }
  const byDirectory = new Map<string, ResolutionConfig | undefined>();
  try {
    for (const file of files) {
      const dir = dirname(file);
      if (byDirectory.has(dir)) {
        continue;
      }
      const config = find(dir);
      if (!config) {
        byDirectory.set(dir, undefined);
        continue;
      }
      let current = configs.get(config);
      if (!current) {
        const { options } = api.parseConfigFile(config);
        const baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : undefined;
        const base = baseUrl ?? (typeof options.pathsBasePath === "string" ? options.pathsBasePath : dirname(config));
        current = {
          base,
          paths: Object.entries((options.paths ?? {}) as Record<string, string[]>),
          ...(baseUrl ? { baseUrl } : {}),
          moduleSuffixes: (options.moduleSuffixes as string[] | undefined) ?? defaultModuleSuffixes,
        };
        configs.set(config, current);
      }
      byDirectory.set(dir, current);
    }
  } finally {
    close();
  }
  return byDirectory;
}

function pathAliases(specifier: string, config: ResolutionConfig | undefined): string[] {
  if (!config) {
    return [];
  }
  const exact = config.paths.find(([pattern]) => pattern === specifier);
  let best: { length: number; wildcard: string; targets: string[] } | undefined;
  if (!exact) {
    for (const [pattern, targets] of config.paths) {
      const [prefix, suffix, extra] = pattern.split("*");
      if (
        prefix !== undefined &&
        suffix !== undefined &&
        extra === undefined &&
        specifier.length >= prefix.length + suffix.length &&
        specifier.startsWith(prefix) &&
        specifier.endsWith(suffix) &&
        (!best || prefix.length > best.length)
      ) {
        best = {
          length: prefix.length,
          wildcard: specifier.slice(prefix.length, specifier.length - suffix.length),
          targets,
        };
      }
    }
  }
  const candidates = exact?.[1] ?? best?.targets ?? [];
  return [
    ...candidates.map((target) => resolve(config.base, best ? target.replace("*", best.wildcard) : target)),
    ...(config.baseUrl ? [resolve(config.baseUrl, specifier)] : []),
  ];
}

type ImportEdge = RuntimeImport & { rootApi: boolean };
type Entry = { source: string; imports: ImportEdge[]; module: boolean; uncertain: boolean; api: boolean };

const isOpenKnot = (specifier: string) => /^@openknot-ts\/(?:wire|flow|behavior|core)(?:\/|$)/.test(specifier);
const isLocal = (specifier: string) => specifier.startsWith(".") || specifier.startsWith("/");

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
  return packagePaths(table[key]).map((path) =>
    path.replaceAll("*", subpath.slice(prefix!.length, subpath.length - suffix!.length)),
  );
}

/**
 * Pre-index of the files that can lead to a Flow or Behavior target, or a `runApplication` launch
 * (container): files that reference a root API of OpenKnot, and the files that import them. Everything
 * they import is opened too, so TypeScript can resolve it, but is no root. TypeScript remains responsible
 * for proving every API symbol.
 */
export function targetIndex(
  files: string[],
  inputs?: Inputs,
): {
  openFiles: string[];
  possibleRoots: string[];
  runtime: RuntimeIndex;
  /** Runtime consumers of these paths, or every possible root when their impact cannot be determined. */
  importers: (changed: string[], outsideIndex?: (file: string) => boolean) => Set<string>;
} {
  const entries = new Map<string, Entry>();
  for (const file of files) {
    try {
      inputs?.add(file);
      const source = readFileSync(file, "utf8");
      if (!source.trim()) {
        continue;
      }
      // A source with a syntax error is parsed all the same: its errors make its entry uncertain.
      const parsed = scanImports(file, source);
      const imports = new Map<string, ImportEdge>();
      let api = false;
      for (const { specifier, runtime, names, mode, probe } of parsed.imports) {
        const key = `${mode}\0${specifier}`;
        const previous = imports.get(key);
        const rootApi = runtime && (!names || names.some((name) => rootApis.has(name)));
        imports.set(key, {
          specifier,
          mode,
          probe: (runtime && probe) || !!previous?.probe,
          runtime: runtime || !!previous?.runtime,
          rootApi: rootApi || !!previous?.rootApi,
        });
        if (rootApi && isOpenKnot(specifier)) {
          api = true;
        }
      }
      entries.set(file, {
        source,
        imports: [...imports.values()],
        module: parsed.module,
        uncertain: parsed.uncertain,
        api,
      });
    } catch (error) {
      if (!fileGone(error)) {
        throw error;
      }
    }
  }
  const dependencies = new Map<string, Set<string>>();
  const consumers = new Map<string, Set<string>>();
  const relevant = new Set<string>();
  const addEdge = (map: Map<string, Set<string>>, from: string, to: string) => {
    const list = map.get(from) ?? new Set<string>();
    list.add(to);
    map.set(from, list);
  };
  const connect = (consumer: string, dependency: string, runtime: boolean) => {
    addEdge(dependencies, consumer, dependency);
    if (runtime) {
      addEdge(consumers, dependency, consumer);
    }
  };
  const installed = new Map<string, string | undefined>();
  function installedPackage(dir: string, name: string): string | undefined {
    const key = `${dir}\0${name}`;
    if (!installed.has(key)) {
      const path = join(dir, "node_modules", name);
      const parent = dirname(dir);
      installed.set(
        key,
        existsSync(path) ? realpathSync(path) : dir === parent ? undefined : installedPackage(parent, name),
      );
    }
    return installed.get(key);
  }
  const manifests = new Map<
    string,
    { name?: string; exports?: unknown; imports?: Record<string, unknown>; types?: string; main?: string }
  >();
  function manifest(dir: string) {
    if (!manifests.has(dir)) {
      manifests.set(dir, readManifest(join(dir, "package.json")) ?? {});
    }
    return manifests.get(dir)!;
  }
  const owners = new Map<string, string | undefined>();
  const workspaceDirectories = new Set<string>();
  for (const file of entries.keys()) {
    for (let dir = dirname(file); !workspaceDirectories.has(dir); dir = dirname(dir)) {
      workspaceDirectories.add(dir);
      if (dir === dirname(dir)) {
        break;
      }
    }
  }
  const packageSources = new Map<string, { files: string[]; uncertain: boolean }>();
  const resolveRuntime = runtimeResolver();
  const configInputs = new Set<string>();
  const configs = resolutionConfigs(entries.keys(), configInputs, inputs);
  const withSuffixes = (file: string, suffixes: string[]): string[] => {
    if (suffixes.length === 1 && suffixes[0] === "") {
      return [file];
    }
    const extension = file.match(/(?:\.d)?\.[cm]?[jt]sx?$/)?.[0] ?? "";
    const base = file.slice(0, file.length - extension.length);
    return suffixes.map((suffix) => base + suffix + extension);
  };
  const sourceMatches = (resolved: string, suffixes: string[]) => {
    const path = resolved.replace(/\.[cm]?jsx?$|\.d\.[cm]?ts$/, "");
    return [
      resolved,
      ...[".ts", ".tsx", ".mts", ".cts", "/index.ts", "/index.tsx", "/index.mts", "/index.cts"].map(
        (suffix) => path + suffix,
      ),
    ].flatMap((file) => withSuffixes(file, suffixes).find((candidate) => entries.has(candidate)) ?? []);
  };
  type IndexedPath = { files: string[]; generated: boolean; reexports: boolean };
  const indexedDependencies = (path: string, match: IndexedPath) =>
    match.generated ? [path, ...match.files] : match.files;
  const indexedPaths = new Map<string[], Map<string, IndexedPath>>();
  function indexedPath(path: string, suffixes: string[]): IndexedPath {
    const paths = indexedPaths.get(suffixes) ?? new Map<string, IndexedPath>();
    indexedPaths.set(suffixes, paths);
    const cached = paths.get(path);
    if (cached) {
      return cached;
    }
    const result = { files: sourceMatches(path, suffixes), generated: false, reexports: false };
    paths.set(path, result);
    const declaration = path.replace(/\.([cm]?)jsx?$/, ".d.$1ts");
    for (const generated of new Set([declaration, path].flatMap((file) => withSuffixes(file, suffixes)))) {
      if (!/\.d\.[cm]?ts$|\.[cm]?jsx?$/.test(generated)) {
        continue;
      }
      const module = readGeneratedModule(generated);
      if (!module) {
        continue;
      }
      result.generated = true;
      if (generated !== path) {
        connect(path, generated, true);
      }
      const {
        parsed: { program },
        map: mapping,
      } = module;
      if (mapping) {
        for (const source of mapping.data.sources) {
          const original = sourceMapPath(mapping.mapFile, mapping.data.sourceRoot, source);
          if (original && entries.has(original)) {
            result.files.push(original);
            connect(generated, original, true);
          }
        }
      }
      const implementation = !/\.d\.[cm]?ts$/.test(generated);
      const follow = (path: string) => {
        const match = indexedPath(path, suffixes);
        // Keep the module itself in the graph even if a cycle leaves its workspace matches incomplete here.
        for (const dependency of indexedDependencies(path, match)) {
          connect(generated, dependency, true);
        }
        return match.files;
      };
      const directory = dirname(generated);
      let mode: RuntimeMode | undefined;
      const followLocal = (specifier: string) => {
        const path = resolve(directory, specifier);
        if (implementation && (mode ??= staticImportMode(generated)) === "require") {
          const resolved = resolveRuntime(generated, specifier, mode);
          if (resolved && resolved !== path) {
            follow(resolved);
          }
        }
        return follow(path);
      };
      // An installed barrel can forward APIs without bringing their declarations into the workspace.
      for (const statement of program.body) {
        if (
          implementation &&
          statement.type === "ImportDeclaration" &&
          isLocal(statement.source.value) &&
          runtimeImportSpecifiers(statement) !== undefined
        ) {
          followLocal(statement.source.value);
        }
        if (statement.type !== "ExportNamedDeclaration" && statement.type !== "ExportAllDeclaration") {
          continue;
        }
        if (statement.exportKind === "type") {
          continue;
        }
        if (
          statement.type === "ExportAllDeclaration" ||
          statement.specifiers.some((item) => item.exportKind !== "type")
        ) {
          result.reexports ||= implementation;
        }
        if (statement.source && isLocal(statement.source.value)) {
          result.files.push(...followLocal(statement.source.value));
        }
      }
      if (implementation) {
        new Visitor({
          CallExpression(node) {
            const specifier = requireSpecifier(node);
            if (specifier !== undefined && resolveRuntime(generated, specifier, "require")) {
              result.reexports = true;
            }
          },
        }).visit(program);
      }
    }
    return result;
  }
  function connectLocal(file: string, path: string, suffixes: string[], { runtime, rootApi }: ImportEdge) {
    const match = indexedPath(path, suffixes);
    if (runtime && match.generated && !match.files.length) {
      relevant.add(file);
    }
    for (const dependency of indexedDependencies(path, match)) {
      connect(file, dependency, runtime);
    }
    if (!rootApi) {
      return;
    }
    for (const dependency of match.files) {
      // The public APIs can also be imported from the framework package's local source.
      const owner = packageDirectory(dirname(dependency), owners);
      if (owner && isOpenKnot(manifest(owner).name ?? "")) {
        relevant.add(file);
      }
    }
  }
  for (const [file, entry] of entries) {
    // Scripts and ambiguous syntax may depend on project globals.
    if (
      entry.api ||
      entry.uncertain ||
      !entry.module ||
      /\bdeclare\s+(?:global|module)\b|\/\/\/\s*<reference\b/.test(entry.source)
    ) {
      relevant.add(file);
    }
    const dir = dirname(file);
    const config = configs.get(dir);
    const suffixes = config?.moduleSuffixes ?? defaultModuleSuffixes;
    for (const edge of entry.imports) {
      const { specifier, mode, runtime } = edge;
      if (isLocal(specifier)) {
        connectLocal(file, resolve(dir, specifier), suffixes, edge);
        continue;
      }
      for (const path of pathAliases(specifier, config)) {
        connectLocal(file, path, suffixes, edge);
      }
      if (isOpenKnot(specifier)) {
        continue;
      }
      if (isBuiltin(specifier)) {
        continue;
      }
      // Link the entry that the specifier names so that a package with several subpaths
      // does not make every importer a consumer of every root API in the package.
      const key = `${dir}\0${mode}\0${specifier}`;
      const cached = packageSources.get(key);
      if (cached) {
        if (runtime && cached.uncertain) {
          relevant.add(file);
        }
        for (const match of cached.files) {
          connect(file, match, runtime);
        }
        continue;
      }
      const owner = packageDirectory(dir, owners);
      const name = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
      const internal = specifier.startsWith("#");
      const directory = internal || (owner && manifest(owner).name === name) ? owner : installedPackage(dir, name);
      const matches: string[] = [];
      let uncertain = false;
      const implementation = runtime && resolveRuntime(file, specifier, mode);
      if (implementation) {
        const entry = indexedPath(implementation, suffixes);
        matches.push(...indexedDependencies(implementation, entry));
        uncertain = entry.reexports && !entry.files.length;
      }
      if (directory && workspaceDirectories.has(directory)) {
        const pkg = manifest(directory);
        const subpath = `.${specifier.slice(name.length)}`;
        const exports = pkg.exports;
        const paths = internal
          ? packageEntries(pkg.imports ?? {}, specifier)
          : exports && typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."))
            ? packageEntries(exports as Record<string, unknown>, subpath)
            : exports !== undefined
              ? subpath === "."
                ? packagePaths(exports)
                : []
              : subpath === "."
                ? [pkg.types, pkg.main, "./index.js"].filter((path) => typeof path === "string")
                : [subpath];
        for (const path of paths) {
          if (internal && !path.startsWith("./")) {
            uncertain = true;
            continue;
          }
          const resolved = resolve(directory, path);
          const entry = indexedPath(resolved, suffixes);
          matches.push(...indexedDependencies(resolved, entry));
          uncertain ||= entry.generated && !entry.files.length;
        }
      }
      packageSources.set(key, { files: matches, uncertain });
      if (runtime && uncertain) {
        relevant.add(file);
      }
      for (const match of matches) {
        connect(file, match, runtime);
      }
    }
  }
  // Only files that consume an API-bearing module can introduce more roots. Dependencies
  // reached below are needed for resolution, but must not pull in their other consumers.
  const roots = [...relevant];
  for (let i = 0; i < roots.length; i++) {
    for (const next of consumers.get(roots[i]!) ?? []) {
      if (!relevant.has(next)) {
        relevant.add(next);
        roots.push(next);
      }
    }
  }
  const possibleRoots = files.filter((file) => relevant.has(file));
  // A file that loads a package of the OpenKnot scope at run time is opened, whatever it holds: its primitives are nodes,
  // though it is no root.
  for (const [file, { imports }] of entries) {
    if (imports.some(({ specifier, runtime }) => runtime && inOpenKnotScope(specifier))) {
      relevant.add(file);
    }
  }
  const queue = [...relevant];
  for (let i = 0; i < queue.length; i++) {
    for (const next of dependencies.get(queue[i]!) ?? []) {
      if (!relevant.has(next)) {
        relevant.add(next);
        queue.push(next);
      }
    }
  }
  const importers = (changed: string[], outsideIndex?: (file: string) => boolean) => {
    // Resolution changes can redirect imports, and the index cannot rule out consumers of sources it did not inspect.
    if (
      changed.some(
        (file) =>
          /(?:^|\/)(?:[jt]sconfig|package)\.json$/.test(file) ||
          configInputs.has(file) ||
          (isScriptSource(file) && outsideIndex?.(file)),
      )
    ) {
      return new Set([...changed, ...possibleRoots]);
    }
    const found = new Set(changed.filter(isScriptSource));
    for (const file of found) {
      for (const consumer of consumers.get(file) ?? []) {
        found.add(consumer);
      }
    }
    return found;
  };
  const openFiles = files.filter((file) => relevant.has(file));
  const runtimeImports = new Map(openFiles.map((file) => [file, entries.get(file)?.imports ?? []]));
  return {
    openFiles,
    possibleRoots,
    importers,
    runtime: { imports: runtimeImports, resolve: resolveRuntime },
  };
}
