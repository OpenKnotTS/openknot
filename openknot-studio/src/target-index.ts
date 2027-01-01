import { isScriptSource } from "./analysis-inputs.ts";
import type { Inputs } from "./analysis-inputs.ts";
import { rootApis } from "./api-symbols.ts";
import { importsOf, isPath, Runtime, scanImports } from "./commonjs-snapshot.ts";
import type { RuntimeImport, RuntimeIndex } from "./commonjs-snapshot.ts";
import { startCompiler } from "./compiler.ts";
import { inOpenKnotScope } from "./manifest.ts";
import { isMissing } from "./missing.ts";
import { keepsImports, projectConfigs } from "./project-config.ts";
import type { ProjectConfig } from "./project-config.ts";
import { generatedModules, sourceMapPath } from "./source-map.ts";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";

const defaultModuleSuffixes = [""];
type ResolutionConfig = {
  /** The file of the configuration, and the files that it lists: they are of one program, whatever they import. */
  path: string;
  listed: ReadonlySet<string>;
  base: string;
  paths: [string, string[]][];
  baseUrl?: string;
  moduleSuffixes: string[];
  bundled: boolean;
};

/** Use the compiler's merged options, including package-based and array-valued extends. */
function resolutionConfigs(files: readonly string[], configInputs: Set<string>, inputs?: Inputs) {
  const configs = new Map<ProjectConfig, ResolutionConfig>();
  const { api, close } = startCompiler({
    fs: {
      readFile(file) {
        configInputs.add(file);
        inputs?.add(file);
        return undefined;
      },
    },
  });
  const byFile = new Map<string, ResolutionConfig>();
  try {
    const configsOf = projectConfigs(api);
    for (const file of files) {
      const { listed, nearest } = configsOf(file);
      const config = listed ?? nearest;
      if (!config) {
        continue;
      }
      let current = configs.get(config);
      if (!current) {
        const { options } = config;
        const baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : undefined;
        const base =
          baseUrl ?? (typeof options.pathsBasePath === "string" ? options.pathsBasePath : dirname(config.path));
        current = {
          path: config.path,
          listed: config.files,
          base,
          paths: Object.entries((options.paths ?? {}) as Record<string, string[]>),
          ...(baseUrl ? { baseUrl } : {}),
          moduleSuffixes: (options.moduleSuffixes as string[] | undefined) ?? defaultModuleSuffixes,
          bundled: keepsImports(options),
        };
        configs.set(config, current);
      }
      byFile.set(file, current);
    }
  } finally {
    close();
  }
  return byFile;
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
    ...candidates.map((target) => resolve(config.base, best ? target.replace("*", () => best.wildcard) : target)),
    ...(config.baseUrl ? [resolve(config.baseUrl, specifier)] : []),
  ];
}

type ImportEdge = RuntimeImport & { rootApi: boolean };
type Entry = { source: string; imports: ImportEdge[]; module: boolean; uncertain: boolean; api: boolean };

const isOpenKnot = (specifier: string) => /^@openknot-ts\/(?:wire|flow|behavior|core)(?:\/|$)/.test(specifier);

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
  /** Runtime consumers of these paths, or every possible root when their impact cannot be determined. */
  importers: (changed: string[], outsideIndex?: (file: string) => boolean) => Set<string>;
  generatedModule: ReturnType<typeof generatedModules>;
  /**
   * Where the specifiers of each file lead, as they are written: the path that one names, the paths that the configuration gives
   * it, or the folder of the package that it names, whether or not a file is there. A file that is written there later is where
   * the file leads then, so what a file can be changed by is told without knowing what is there.
   */
  leads: ReadonlyMap<string, ReadonlySet<string>>;
  /** The configuration of each file that has one: its file, and the files that it lists. */
  configured: ReadonlyMap<string, Pick<ResolutionConfig, "path" | "listed">>;
} & RuntimeIndex {
  const configInputs = new Set<string>();
  const configs = resolutionConfigs(files, configInputs, inputs);
  const runtime = new Runtime(inputs, (file) => configs.get(file)?.bundled ?? false);
  const generatedModule = generatedModules(inputs);
  const { packages } = runtime;
  const entries = new Map<string, Entry>();
  for (const file of files) {
    try {
      inputs?.add(file);
      const source = readFileSync(file, "utf8");
      if (!source.trim()) {
        continue;
      }
      // A source with a syntax error is parsed all the same: its errors make its entry uncertain.
      const parsed = scanImports(file, source, runtime);
      const imports = new Map<string, ImportEdge>();
      let api = false;
      for (const { specifier, runtime: loaded, names, mode, form } of parsed.imports) {
        const key = `${form}\0${specifier}`;
        const previous = imports.get(key);
        const rootApi = loaded && (!names || names.some((name) => rootApis.has(name)));
        imports.set(key, {
          specifier,
          mode,
          form,
          runtime: loaded || !!previous?.runtime,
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
      if (!isMissing(error)) {
        throw error;
      }
    }
  }
  const leads = new Map<string, Set<string>>();
  for (const [file, { imports }] of entries) {
    const dir = dirname(file);
    const found = new Set<string>();
    for (const { specifier } of imports) {
      if (isPath(specifier)) {
        found.add(resolve(dir, specifier));
        continue;
      }
      for (const path of pathAliases(specifier, configs.get(file))) {
        found.add(path);
      }
      const named = isBuiltin(specifier) ? undefined : packages.named(dir, specifier);
      if (named) {
        found.add(named.directory);
      }
    }
    leads.set(file, found);
  }
  const dependencies = new Map<string, Set<string>>();
  const consumers = new Map<string, Set<string>>();
  const relevant = new Set<string>();
  const addEdge = (map: Map<string, Set<string>>, from: string, to: string) => {
    const list = map.get(from) ?? new Set<string>();
    list.add(to);
    map.set(from, list);
  };
  const connect = (consumer: string, dependency: string, loaded: boolean) => {
    addEdge(dependencies, consumer, dependency);
    if (loaded) {
      addEdge(consumers, dependency, consumer);
    }
  };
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
      const module = generatedModule(generated);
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
      const followLocal = ({ specifier, mode }: RuntimeImport) => {
        const path = resolve(dirname(generated), specifier);
        if (implementation && mode === "require") {
          const resolved = runtime.resolve(generated, specifier, mode);
          if (resolved && resolved !== path) {
            follow(resolved);
          }
        }
        return follow(path);
      };
      // An installed barrel can forward APIs without bringing their declarations into the workspace.
      const { imports, exportsNames } = importsOf(program, runtime.importMode(generated));
      result.reexports ||= implementation && exportsNames;
      for (const item of imports) {
        if (!item.runtime) {
          continue;
        }
        if (item.form === "re-export") {
          result.reexports ||= implementation;
          if (isPath(item.specifier)) {
            result.files.push(...followLocal(item));
          }
        } else if (implementation && item.form === "import" && isPath(item.specifier)) {
          followLocal(item);
        } else if (implementation && item.form === "require") {
          result.reexports ||= runtime.resolve(generated, item.specifier, "require") !== undefined;
        }
      }
    }
    return result;
  }
  function connectLocal(file: string, path: string, suffixes: string[], { runtime: loaded, rootApi }: ImportEdge) {
    const match = indexedPath(path, suffixes);
    if (loaded && match.generated && !match.files.length) {
      relevant.add(file);
    }
    for (const dependency of indexedDependencies(path, match)) {
      connect(file, dependency, loaded);
    }
    if (!rootApi) {
      return;
    }
    for (const dependency of match.files) {
      // The public APIs can also be imported from the framework package's local source.
      if (isOpenKnot(packages.name(dirname(dependency)) ?? "")) {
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
    const config = configs.get(file);
    const suffixes = config?.moduleSuffixes ?? defaultModuleSuffixes;
    for (const edge of entry.imports) {
      const { specifier, mode, runtime: loaded } = edge;
      if (isPath(specifier)) {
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
      const key = `${dir}\0${mode}\0${loaded}\0${suffixes.join()}\0${specifier}`;
      const cached = packageSources.get(key);
      if (cached) {
        if (loaded && cached.uncertain) {
          relevant.add(file);
        }
        for (const match of cached.files) {
          connect(file, match, loaded);
        }
        continue;
      }
      const matches: string[] = [];
      let uncertain = false;
      const implementation = loaded && runtime.resolve(file, specifier, mode);
      if (implementation) {
        const entry = indexedPath(implementation, suffixes);
        matches.push(...indexedDependencies(implementation, entry));
        uncertain = entry.reexports && !entry.files.length;
      }
      const named = packages.named(dir, specifier);
      if (named && workspaceDirectories.has(named.directory)) {
        for (const path of named.paths) {
          if (specifier.startsWith("#") && !path.startsWith("./")) {
            uncertain = true;
            continue;
          }
          const resolved = resolve(named.directory, path);
          const entry = indexedPath(resolved, suffixes);
          matches.push(...indexedDependencies(resolved, entry));
          uncertain ||= entry.generated && !entry.files.length;
        }
      }
      packageSources.set(key, { files: matches, uncertain });
      if (loaded && uncertain) {
        relevant.add(file);
      }
      for (const match of matches) {
        connect(file, match, loaded);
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
    if (imports.some(({ specifier, runtime: loaded }) => loaded && inOpenKnotScope(specifier))) {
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
  const imports = new Map(openFiles.map((file) => [file, entries.get(file)?.imports ?? []]));
  return {
    openFiles,
    possibleRoots,
    importers,
    imports,
    runtime,
    generatedModule,
    leads,
    configured: configs,
  };
}
