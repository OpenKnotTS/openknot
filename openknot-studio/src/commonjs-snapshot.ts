import type { Inputs } from "./analysis-inputs.ts";
import { readManifest } from "./manifest.ts";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, findPackageJSON, isBuiltin, registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync, Visitor } from "oxc-parser";
import type { Argument, CallExpression, ImportDeclaration } from "oxc-parser";
import { isImportEqualsDeclaration, isExternalModuleReference, isStringLiteral } from "typescript/unstable/ast";
import type { StringLiteral } from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import type { Project, Snapshot, Symbol } from "typescript/unstable/sync";

type Module = { project: Project; symbol: Symbol; runtime: string };
type Probe = { project: Project; path: string; index: number; result?: Module | null };
const probesByProject = new WeakMap<Project, Map<string, Probe>>();
const runtimeProjects = new WeakMap<Project, (file: string) => Project | undefined>();
const runtimeResolvers = new WeakMap<Project, ReturnType<typeof runtimeResolver>>();
const key = (file: string, specifier: string) => `${dirname(file)}\0${specifier}`;

export function staticModuleSpecifier(argument: Argument | undefined): string | undefined {
  if (argument?.type === "Literal" && typeof argument.value === "string") {
    return argument.value;
  }
  if (argument?.type === "TemplateLiteral" && !argument.expressions.length) {
    return argument.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

export function requireSpecifier(node: CallExpression): string | undefined {
  if (node.callee.type === "Identifier" && node.callee.name === "require") {
    return staticModuleSpecifier(node.arguments[0]);
  }
  return undefined;
}

/** What Node says of a specifier that names nothing it can load: any other failure (a package that is broken) is its own. */
const unresolvable = new Set([
  "MODULE_NOT_FOUND",
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "ERR_INVALID_MODULE_SPECIFIER",
]);

export function resolveRequire(file: string, specifier: string): string | undefined {
  try {
    const path = createRequire(file).resolve(specifier);
    return !/\.d\.[cm]?ts$/.test(path) ? path : undefined;
  } catch (error) {
    if (!unresolvable.has((error as NodeJS.ErrnoException).code ?? "")) {
      throw error;
    }
    return undefined;
  }
}

export type RuntimeMode = "import" | "require";

export const isScriptSource = (file: string) => /\.[cm]?[jt]sx?$/.test(file);

/**
 * Whether an error says that a file is gone: reading it fails with ENOENT, and finding the package of it, which
 * resolves the file first, with ERR_MODULE_NOT_FOUND. A workspace is scanned while it changes.
 */
export const fileGone = (error: unknown) =>
  ["ENOENT", "ERR_MODULE_NOT_FOUND"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * The format that the name of a file or its package says: `.cjs` and `.cts` are CommonJS, `.mjs` and `.mts` are ES
 * modules, any other file has the `type` of its package, if the package has one.
 */
export function explicitModuleFormat(file: string): "commonjs" | "module" | undefined {
  if (/\.c[jt]s$/.test(file)) {
    return "commonjs";
  }
  if (/\.m[jt]s$/.test(file)) {
    return "module";
  }
  const manifest = findPackageJSON(pathToFileURL(file));
  const type = manifest && readManifest(manifest)?.type;
  return type === "commonjs" || type === "module" ? type : undefined;
}

/** Static imports in a CommonJS source are emitted as requires. */
export function staticImportMode(file: string): RuntimeMode {
  // Without a package format, import syntax identifies a native module.
  return explicitModuleFormat(file) === "commonjs" ? "require" : "import";
}

function resolveImport(file: string, specifier: string): string | undefined {
  const parentURL = pathToFileURL(file).href;
  // Resolve as a native import from the workspace file without loading the module.
  const hook = registerHooks({
    resolve: (request, context, next) => next(request, { ...context, parentURL }),
  });
  try {
    const url = import.meta.resolve(specifier);
    if (url.startsWith("file:")) {
      const path = fileURLToPath(url);
      return !/\.d\.[cm]?ts$/.test(path) && existsSync(path) ? path : undefined;
    }
    return undefined;
  } catch (error) {
    if (!unresolvable.has((error as NodeJS.ErrnoException).code ?? "")) {
      throw error;
    }
    return undefined;
  } finally {
    hook.deregister();
  }
}

/**
 * Resolve Node's implementation entry without evaluating it. A built-in module is its name with the `node:` prefix,
 * whichever way it is spelled and whether it is imported or required: Node resolves `fs` and `node:fs` to one module,
 * and an import and a require do not say it alike.
 */
export function runtimeResolver() {
  const resolved = new Map<string, string | undefined>();
  return (file: string, specifier: string, mode: RuntimeMode): string | undefined => {
    const id = `${mode}\0${key(file, specifier)}`;
    if (!resolved.has(id)) {
      resolved.set(
        id,
        isBuiltin(specifier)
          ? `node:${specifier.replace(/^node:/, "")}`
          : mode === "require"
            ? resolveRequire(file, specifier)
            : resolveImport(file, specifier),
      );
    }
    return resolved.get(id);
  };
}

export function resolveRuntime(project: Project, file: string, specifier: string, mode: RuntimeMode) {
  return runtimeResolvers.get(project)?.(file, specifier, mode);
}

export function moduleSource(symbol: Symbol) {
  return (symbol.valueDeclaration?.resolve() ?? symbol.declarations[0]?.resolve())?.getSourceFile();
}

/** A local TypeScript source may stand for its yet-to-be-emitted JavaScript. */
export function runtimeRequire(specifier: StringLiteral, symbol: Symbol): string | undefined {
  const runtime = resolveRequire(specifier.getSourceFile().fileName, specifier.text);
  if (runtime || !/^\.\.?\//.test(specifier.text)) {
    return runtime;
  }
  const source = moduleSource(symbol);
  return source && !source.isDeclarationFile && /\.[cm]?tsx?$/.test(source.fileName) ? source.fileName : undefined;
}

export function runtimeProject(project: Project, file: string): Project | undefined {
  return runtimeProjects.get(project)?.(file);
}

export function runtimeImportSpecifiers(node: ImportDeclaration) {
  if (node.importKind === "type") {
    return undefined;
  }
  const values = node.specifiers.filter((item) => item.type !== "ImportSpecifier" || item.importKind !== "type");
  return values.length > 0 || !node.specifiers.length ? values : undefined;
}

export type RuntimeImport = {
  specifier: string;
  runtime: boolean;
  mode: RuntimeMode;
  probe: boolean;
};
export type RuntimeIndex = {
  imports: ReadonlyMap<string, readonly RuntimeImport[]>;
  resolve: ReturnType<typeof runtimeResolver>;
};

/** Discovery and runtime resolution read the same imports, without keeping the parsed trees. */
export function scanImports(file: string, source: string) {
  const parsed = parseSync(file, source, { preserveParens: false });
  const mode = staticImportMode(file);
  const imports: (RuntimeImport & { names: string[] | undefined })[] = [];
  const takes = (specifier: string, runtime: boolean, names?: string[], kind = mode, probe = false) => {
    imports.push({ specifier, runtime, names, mode: kind, probe });
  };
  new Visitor({
    TSImportEqualsDeclaration(node) {
      if (node.moduleReference.type !== "TSExternalModuleReference") {
        return;
      }
      const specifier = node.moduleReference.expression.value;
      if (typeof specifier === "string") {
        takes(specifier, node.importKind !== "type", undefined, "require", true);
      }
    },
    ImportDeclaration(node) {
      const values = runtimeImportSpecifiers(node);
      const names = values?.map((item) =>
        item.type === "ImportSpecifier"
          ? item.imported.type === "Identifier"
            ? item.imported.name
            : item.imported.value
          : "*",
      );
      takes(node.source.value, values !== undefined, names?.includes("*") ? undefined : names);
    },
    ExportNamedDeclaration(node) {
      if (!node.source) {
        return;
      }
      const names = node.specifiers
        .filter((item) => item.exportKind !== "type")
        .map((item) => (item.local.type === "Identifier" ? item.local.name : item.local.value));
      takes(node.source.value, node.exportKind !== "type" && (names.length > 0 || !node.specifiers.length), names);
    },
    ExportAllDeclaration(node) {
      takes(node.source.value, node.exportKind !== "type");
    },
    ImportExpression(node) {
      const specifier = staticModuleSpecifier(node.source);
      if (specifier !== undefined) {
        takes(specifier, true, undefined, "import");
      }
    },
    CallExpression(node) {
      const specifier = requireSpecifier(node);
      if (specifier !== undefined) {
        takes(specifier, true, undefined, "require", true);
      }
    },
  }).visit(parsed.program);
  const module = parsed.program.body.some(
    (node) =>
      node.type.startsWith("Import") || node.type.startsWith("Export") || node.type === "TSImportEqualsDeclaration",
  );

  return { imports, module, uncertain: parsed.errors.length > 0 };
}

/**
 * Start a compiler, and tell whether its process still runs. The compiler does not say when it has ended (the system may end it for
 * its memory), and it goes on writing to pipes that Node has closed, so Node is asked for the process that it starts.
 */
function startCompiler(options: ConstructorParameters<typeof API>[0]): { api: API; running: () => boolean } {
  const processes: ChildProcess[] = [];
  const started = (message: unknown) => processes.push((message as { process: ChildProcess }).process);
  subscribe("child_process", started);
  try {
    const api = new API(options);
    return {
      api,
      running: () => processes.every(({ exitCode, signalCode }) => exitCode === null && signalCode === null),
    };
  } finally {
    unsubscribe("child_process", started);
  }
}

/** Create the analysis snapshot with separate, in-memory CommonJS resolution probes. */
export function analysisSnapshot(
  files: string[],
  inputs?: Inputs,
  index?: RuntimeIndex,
): {
  api: API;
  /** Whether the process of the compiler runs: what is asked of the snapshot when it does not fails. */
  running: () => boolean;
  snapshot: Snapshot;
  projectForFile: (file: string) => Project | undefined;
  importRuntime: (file: string, specifier: string) => string | undefined;
} {
  const virtual = new Map<string, string>();
  const { api, running } = startCompiler({
    fs: {
      // What is not a probe is read by the compiler itself, which is told no more: the file is stamped before it is.
      readFile: (file) => {
        inputs?.add(file);
        return virtual.get(file);
      },
    },
  });
  const configs = new Map<string, Set<string> | undefined>();
  const configuration = (file: string): string | undefined => {
    let dir = dirname(file);
    for (;;) {
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        const config = join(dir, name);
        if (!configs.has(config)) {
          configs.set(config, existsSync(config) ? new Set(api.parseConfigFile(config).fileNames) : undefined);
        }
        if (configs.get(config)?.has(file)) {
          return config;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) {
        return undefined;
      }
      dir = parent;
    }
  };
  const groups = new Map<string, { dir: string; config: string | undefined; specifiers: Set<string> }>();
  const runtimeFiles = new Set<string>();
  // Workspace files are scanned below, including their imports and requires.
  const inspected = new Set(files);
  const resolve = index?.resolve ?? runtimeResolver();
  const importRuntime = (file: string, specifier: string) => resolve(file, specifier, "import");
  const indexImport = (file: string, specifier: string, mode: RuntimeMode = "import"): void => {
    const runtime = resolve(file, specifier, mode);
    if (runtime) {
      indexRuntime(runtime);
    }
  };
  const registerRequire = (file: string, specifier: string): void => {
    const dir = dirname(file);
    const config = configuration(file);
    const groupKey = `${dir}\0${config ?? ""}`;
    const group = groups.get(groupKey) ?? { dir, config, specifiers: new Set<string>() };
    group.specifiers.add(specifier);
    groups.set(groupKey, group);
  };
  const indexRuntime = (file: string): void => {
    if (inspected.has(file) || !isScriptSource(file)) {
      return;
    }
    inspected.add(file);
    try {
      const parsed = parseSync(file, readFileSync(file, "utf8"), { preserveParens: false });
      runtimeFiles.add(file);
      const mode = staticImportMode(file);
      let exportsLocals = false;
      for (const statement of parsed.program.body) {
        if (statement.type === "ExportAllDeclaration" && statement.exportKind !== "type") {
          indexImport(file, statement.source.value, mode);
        } else if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type") {
          if (statement.source) {
            indexImport(file, statement.source.value, mode);
          } else {
            exportsLocals ||= statement.specifiers.some((item) => item.exportKind !== "type");
          }
        }
      }
      for (const statement of parsed.program.body) {
        if (
          statement.type === "ImportDeclaration" &&
          statement.importKind !== "type" &&
          (/\.[cm]?tsx?$/.test(file) || exportsLocals)
        ) {
          indexImport(file, statement.source.value, mode);
        }
      }
      new Visitor({
        CallExpression(node) {
          const specifier = requireSpecifier(node);
          if (specifier !== undefined) {
            registerRequire(file, specifier);
          }
          const target = specifier && resolve(file, specifier, "require");
          if (target) {
            // The caller may read an aliased member from this module.
            indexRuntime(target);
          }
        },
      }).visit(parsed.program);
    } catch (error) {
      // A missing runtime module cannot confirm an export.
      if (!fileGone(error)) {
        throw error;
      }
    }
  };
  for (const file of files) {
    try {
      const imports = index?.imports.get(file) ?? scanImports(file, readFileSync(file, "utf8")).imports;
      for (const { specifier, runtime, mode, probe } of imports) {
        if (runtime) {
          indexImport(file, specifier, mode);
          if (probe) {
            registerRequire(file, specifier);
          }
        }
      }
    } catch (error) {
      // Files can disappear between indexing and the snapshot.
      if (!fileGone(error)) {
        throw error;
      }
    }
  }
  const id = randomUUID().replaceAll("-", "");
  const probes = Array.from(groups.values(), (group, i) => {
    const path = join(group.dir, `__openknot_${id}_${i}.cts`);
    const specifiers = [...group.specifiers];
    virtual.set(
      path,
      specifiers.map((value, index) => `import probe${index} = require(${JSON.stringify(value)});`).join("\n"),
    );
    const projectConfig = group.config && join(group.dir, `__openknot_${id}_${i}.json`);
    if (projectConfig) {
      virtual.set(projectConfig, JSON.stringify({ extends: group.config, files: [path], include: [], exclude: [] }));
    }
    return { dir: group.dir, config: group.config, path, projectConfig, specifiers };
  });
  // Explicit opens read virtual paths directly, so fileExists can stay native for the entire snapshot.
  const snapshot = api.updateSnapshot({
    openFiles: [...new Set(files), ...runtimeFiles, ...probes.map((probe) => probe.path)],
    openProjects: probes.flatMap((probe) => (probe.projectConfig ? [probe.projectConfig] : [])),
  });
  const probesByConfig = new Map<string, Map<string, Probe>>();
  const originalConfigs = new Map<Project, string>();
  const projectsByFile = new Map<string, Project | undefined>();
  const projectForFile = (file: string): Project | undefined => {
    if (!projectsByFile.has(file)) {
      projectsByFile.set(file, snapshot.getDefaultProjectForFile(file));
    }
    return projectsByFile.get(file);
  };
  for (const probe of probes) {
    const project = probe.projectConfig
      ? snapshot.getProject(probe.projectConfig)
      : snapshot.getDefaultProjectForFile(probe.path);
    if (!project) {
      continue;
    }
    const config = probe.config ?? project.configFileName;
    if (probe.projectConfig) {
      originalConfigs.set(project, config);
    }
    const byConfig = probesByConfig.get(config) ?? new Map<string, Probe>();
    probesByConfig.set(config, byConfig);
    // Each generated statement corresponds to one specifier. Ask the checker only for imports the graph follows.
    probe.specifiers.forEach((specifier, index) => {
      byConfig.set(`${probe.dir}\0${specifier}`, { project, path: probe.path, index });
    });
  }
  // Both snapshot project lookups return the same objects as getProjects().
  for (const project of snapshot.getProjects()) {
    const config = originalConfigs.get(project) ?? project.configFileName;
    const bySpecifier = probesByConfig.get(config);
    if (bySpecifier) {
      probesByProject.set(project, bySpecifier);
    }
    runtimeProjects.set(project, projectForFile);
    runtimeResolvers.set(project, resolve);
  }
  return { api, running, snapshot, projectForFile, importRuntime };
}

/** Relative ESM re-exports name an exact on-disk file. */
export function relativeRuntime(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return undefined;
  }
  return resolveImport(file, specifier);
}

export function commonjsModule(project: Project, file: string, specifier: string): Module | undefined {
  const probe = probesByProject.get(project)?.get(key(file, specifier));
  if (!probe) {
    return undefined;
  }
  if (probe.result === undefined) {
    probe.result = resolveProbe(probe) ?? null;
  }
  return probe.result ?? undefined;
}

function resolveProbe({ project, path, index }: Probe): Module | undefined {
  const node = project.program.getSourceFile(path)?.statements[index];
  if (!node || !isImportEqualsDeclaration(node) || !isExternalModuleReference(node.moduleReference)) {
    return undefined;
  }
  const expression = node.moduleReference.expression;
  if (!expression || !isStringLiteral(expression)) {
    return undefined;
  }
  const symbol = project.checker.getSymbolAtLocation(expression);
  const runtime = symbol && runtimeRequire(expression, symbol);
  return symbol && runtime ? { project, symbol, runtime } : undefined;
}
