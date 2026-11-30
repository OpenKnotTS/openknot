import { readManifest } from "./manifest.ts";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, findPackageJSON, isBuiltin, registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync, Visitor } from "oxc-parser";
import type {
  Argument,
  CallExpression,
  ExportAllDeclaration,
  ExportNamedDeclaration,
  ImportDeclaration,
  ImportExpression,
} from "oxc-parser";
import { isImportEqualsDeclaration, isExternalModuleReference, isStringLiteral } from "typescript/unstable/ast";
import type { StringLiteral } from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import type { Project, Snapshot, Symbol } from "typescript/unstable/sync";

type Module = { project: Project; symbol: Symbol; runtime: string };
const modules = new WeakMap<Project, Map<string, Module>>();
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
  const source = moduleSource(symbol);
  return (
    resolveRequire(specifier.getSourceFile().fileName, specifier.text) ??
    (source && !source.isDeclarationFile && /^\.\.?\//.test(specifier.text) && /\.[cm]?tsx?$/.test(source.fileName)
      ? source.fileName
      : undefined)
  );
}

export function runtimeProject(project: Project, file: string): Project | undefined {
  return runtimeProjects.get(project)?.(file);
}

/** Create the analysis snapshot with separate, in-memory CommonJS resolution probes. */
export function analysisSnapshot(files: string[]): {
  api: API;
  snapshot: Snapshot;
  projectForFile: (file: string) => Project | undefined;
  importRuntime: (file: string, specifier: string) => string | undefined;
} {
  const virtual = new Map<string, string>();
  const api = new API({
    fs: {
      readFile: (file) => virtual.get(file),
      fileExists: (file) => (virtual.has(file) ? true : undefined),
    },
  });
  const configs = new Map<string, Set<string>>();
  const configuration = (file: string): string | undefined => {
    let dir = dirname(file);
    for (;;) {
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        const config = join(dir, name);
        if (!existsSync(config)) {
          continue;
        }
        let members = configs.get(config);
        if (!members) {
          members = new Set(api.parseConfigFile(config).fileNames);
          configs.set(config, members);
        }
        if (members.has(file)) {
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
  const inspected = new Set<string>();
  const resolve = runtimeResolver();
  const importRuntime = (file: string, specifier: string) => resolve(file, specifier, "import");
  const indexImport = (file: string, specifier: string, mode: RuntimeMode = "import"): void => {
    const runtime = resolve(file, specifier, mode);
    if (runtime) {
      indexRuntime(runtime);
    }
  };
  const visitor = (file: string) => ({
    ImportDeclaration(node: ImportDeclaration) {
      if (node.importKind !== "type") {
        indexImport(file, node.source.value, staticImportMode(file));
      }
    },
    ImportExpression(node: ImportExpression) {
      const specifier = staticModuleSpecifier(node.source);
      if (specifier !== undefined) {
        indexImport(file, specifier);
      }
    },
    ExportAllDeclaration(node: ExportAllDeclaration) {
      if (node.exportKind !== "type") {
        indexImport(file, node.source.value, staticImportMode(file));
      }
    },
    ExportNamedDeclaration(node: ExportNamedDeclaration) {
      if (node.exportKind !== "type" && node.source) {
        indexImport(file, node.source.value, staticImportMode(file));
      }
    },
  });
  const registerRequire = (file: string, specifier: string): void => {
    const dir = dirname(file);
    const config = configuration(file);
    const groupKey = `${dir}\0${config ?? ""}`;
    const group = groups.get(groupKey) ?? { dir, config, specifiers: new Set<string>() };
    group.specifiers.add(specifier);
    groups.set(groupKey, group);
  };
  const indexRuntime = (file: string): void => {
    if (inspected.has(file) || !/\.[cm]?[jt]sx?$/.test(file)) {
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
      const parsed = parseSync(file, readFileSync(file, "utf8"));
      const indexRequire = (specifier: string) => indexImport(file, specifier, "require");
      new Visitor({
        ...visitor(file),
        TSImportEqualsDeclaration(node) {
          if (node.moduleReference.type === "TSExternalModuleReference" && node.importKind !== "type") {
            indexRequire(node.moduleReference.expression.value);
          }
        },
        CallExpression(node) {
          const specifier = requireSpecifier(node);
          if (specifier === undefined) {
            return;
          }
          indexRequire(specifier);
          registerRequire(file, specifier);
        },
      }).visit(parsed.program);
    } catch (error) {
      // Files can disappear between indexing and the snapshot.
      if (!fileGone(error)) {
        throw error;
      }
    }
  }
  const id = randomUUID().replaceAll("-", "");
  const probes: { dir: string; config: string | undefined; path: string; projectConfig: string | undefined }[] = [];
  for (const group of groups.values()) {
    const path = join(group.dir, `__openknot_${id}_${probes.length}.cts`);
    virtual.set(
      path,
      [...group.specifiers].map((value, i) => `import probe${i} = require(${JSON.stringify(value)});`).join("\n"),
    );
    const projectConfig = group.config && join(group.dir, `__openknot_${id}_${probes.length}.json`);
    if (projectConfig) {
      virtual.set(projectConfig, JSON.stringify({ extends: group.config, files: [path], include: [], exclude: [] }));
    }
    probes.push({ dir: group.dir, config: group.config, path, projectConfig });
  }
  const snapshot = api.updateSnapshot({
    openFiles: [...new Set([...files, ...runtimeFiles]), ...probes.map((probe) => probe.path)],
    openProjects: probes.flatMap((probe) => (probe.projectConfig ? [probe.projectConfig] : [])),
  });
  const projectsByFile = new Map<string, Project | undefined>();
  const projectForFile = (file: string): Project | undefined => {
    if (!projectsByFile.has(file)) {
      projectsByFile.set(file, snapshot.getDefaultProjectForFile(file));
    }
    return projectsByFile.get(file);
  };
  const found = new Map<string, Map<string, Module>>();
  for (const probe of probes) {
    const project = probe.projectConfig
      ? snapshot.getProject(probe.projectConfig)
      : snapshot.getDefaultProjectForFile(probe.path);
    const source = project?.program.getSourceFile(probe.path);
    if (!project || !source) {
      continue;
    }
    const byConfig = found.get(probe.config ?? "") ?? new Map<string, Module>();
    found.set(probe.config ?? "", byConfig);
    source.forEachChild((node) => {
      if (!isImportEqualsDeclaration(node) || !isExternalModuleReference(node.moduleReference)) {
        return;
      }
      const expression = node.moduleReference.expression;
      if (!expression || !isStringLiteral(expression)) {
        return;
      }
      const symbol = project.checker.getSymbolAtLocation(expression);
      const runtime = symbol && runtimeRequire(expression, symbol);
      if (symbol && runtime) {
        byConfig.set(`${probe.dir}\0${expression.text}`, { project, symbol, runtime });
      }
    });
  }
  for (const file of new Set([...files, ...runtimeFiles])) {
    const project = projectForFile(file);
    if (project) {
      if (!modules.has(project)) {
        modules.set(project, found.get(configuration(file) ?? "") ?? new Map());
      }
      runtimeProjects.set(project, projectForFile);
      runtimeResolvers.set(project, resolve);
    }
  }
  return { api, snapshot, projectForFile, importRuntime };
}

/** Relative ESM re-exports name an exact on-disk file. */
export function relativeRuntime(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return undefined;
  }
  return resolveImport(file, specifier);
}

export function commonjsModule(project: Project, file: string, specifier: string): Module | undefined {
  return modules.get(project)?.get(key(file, specifier));
}
