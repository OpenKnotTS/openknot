import { isScriptSource } from "./analysis-inputs.ts";
import type { Inputs } from "./analysis-inputs.ts";
import { startCompiler } from "./compiler.ts";
import { Packages } from "./manifest.ts";
import { isMissing } from "./missing.ts";
import { projectConfigs } from "./project-config.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire, isBuiltin, registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync, Visitor } from "oxc-parser";
import type { Argument, CallExpression, Program } from "oxc-parser";
import { isImportEqualsDeclaration, isExternalModuleReference, isStringLiteral } from "typescript/unstable/ast";
import type { StringLiteral } from "typescript/unstable/ast";
import type { Project, Snapshot, Symbol } from "typescript/unstable/sync";

type Module = { project: Project; symbol: Symbol; runtime: string };
type Probe = { project: Project; path: string; index: number; result?: Module | null };
const probesByProject = new WeakMap<Project, Map<string, Probe>>();
/** What a snapshot answers of its own files and of what Node does with them, by each of its projects. */
const snapshots = new WeakMap<Project, { runtime: Runtime; projectForFile: (file: string) => Project | undefined }>();
const key = (file: string, specifier: string) => `${dirname(file)}\0${specifier}`;

/** The expression in the parentheses and the type assertions, which add nothing at runtime. */
function unwrapped(node: Argument | undefined): Argument | undefined {
  while (
    node?.type === "ParenthesizedExpression" ||
    node?.type === "TSAsExpression" ||
    node?.type === "TSSatisfiesExpression" ||
    node?.type === "TSNonNullExpression" ||
    node?.type === "TSTypeAssertion"
  ) {
    node = node.expression;
  }
  return node;
}

function staticModuleSpecifier(node: Argument | undefined): string | undefined {
  const argument = unwrapped(node);
  if (argument?.type === "Literal" && typeof argument.value === "string") {
    return argument.value;
  }
  if (argument?.type === "TemplateLiteral" && !argument.expressions.length) {
    return argument.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

function requireSpecifier(node: CallExpression): string | undefined {
  const callee = unwrapped(node.callee);
  return callee?.type === "Identifier" && callee.name === "require"
    ? staticModuleSpecifier(node.arguments[0])
    : undefined;
}

/** What Node says of a specifier that names nothing it can load: any other failure (a package that is broken) is its own. */
const unresolvable = new Set([
  "MODULE_NOT_FOUND",
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "ERR_INVALID_MODULE_SPECIFIER",
]);

function resolveRequire(file: string, specifier: string): string | undefined {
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
      // Node says where a path leads without looking whether it can load what is there, as it cannot load a folder.
      return !/\.d\.[cm]?ts$/.test(path) && statSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined;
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

/** How Node loads the files of a snapshot. No file is evaluated, and each question is answered once. */
export class Runtime {
  readonly packages: Packages;
  readonly #inputs: Inputs | undefined;
  readonly #bundled: (file: string) => boolean;
  readonly #resolved = new Map<string, string | undefined>();

  /** `bundled` says of which files the compiler leaves the imports as they are (see `keepsImports`). */
  constructor(inputs?: Inputs, bundled: (file: string) => boolean = () => false) {
    this.#inputs = inputs;
    this.#bundled = bundled;
    this.packages = new Packages(inputs);
  }

  /**
   * The format of a file: `.cjs` and `.cts` are CommonJS, `.mjs` and `.mts` are ES modules, and any other file has the
   * `type` of its package. Where the package has none, a file is what it is written as, as Node detects it, and so is one that a
   * bundler takes from the compiler as it is written, whatever its package is.
   */
  format(file: string, moduleSyntax: boolean): "commonjs" | "module" {
    if (/\.c[jt]s$/.test(file)) {
      return "commonjs";
    }
    if (/\.m[jt]s$/.test(file)) {
      return "module";
    }
    const type = this.packageType(file);
    return type === "module" || (moduleSyntax && (type !== "commonjs" || this.#bundled(file))) ? "module" : "commonjs";
  }

  /** The `type` that the package of a file says. */
  packageType(file: string): unknown {
    const directory = this.packages.directory(dirname(file));
    return directory === undefined ? undefined : this.packages.manifest(directory)?.type;
  }

  /** Static imports in a CommonJS source are emitted as requires. */
  importMode(file: string): RuntimeMode {
    return this.format(file, true) === "commonjs" ? "require" : "import";
  }

  /** What a static import or re-export of a file loads. */
  imported(file: string, specifier: string): string | undefined {
    return this.resolve(file, specifier, this.importMode(file));
  }

  /**
   * The implementation entry that a specifier leads to. A built-in module is its name with the `node:` prefix,
   * whichever way it is spelled and whether it is imported or required: Node resolves `fs` and `node:fs` to one module,
   * and an import and a require do not say it alike.
   */
  resolve(file: string, specifier: string, mode: RuntimeMode): string | undefined {
    const id = `${mode}\0${key(file, specifier)}`;
    if (!this.#resolved.has(id)) {
      const found = isBuiltin(specifier)
        ? `node:${specifier.replace(/^node:/, "")}`
        : mode === "require"
          ? resolveRequire(file, specifier)
          : resolveImport(file, specifier);
      if (found === undefined) {
        this.#missed(dirname(file), specifier);
      }
      this.#resolved.set(id, found);
    }
    return this.#resolved.get(id);
  }

  /** Add to the inputs where a specifier that leads nowhere would lead: a file may be written there later. */
  #missed(dir: string, specifier: string): void {
    const named = isPath(specifier) ? { directory: dir, paths: [specifier] } : this.packages.named(dir, specifier);
    for (const path of named?.paths ?? []) {
      const target = resolve(named!.directory, path);
      // The path may be written without its extension, or be of a folder that has no index yet.
      this.#inputs?.add(dirname(target));
      this.#inputs?.seek(target);
    }
  }
}

export const runtimeOf = (project: Project): Runtime => snapshots.get(project)!.runtime;

/** Whether a specifier is a path, which names a file by itself. Any other name may be one that the compiler gives another file. */
export const isPath = (specifier: string) => /^(?:\.\.?(?:\/|$)|\/)/.test(specifier);

/** The declaration that a symbol is read by: the one of its value, or its first where it has no value. */
export const declarationOf = (symbol: Symbol | undefined) =>
  symbol?.valueDeclaration?.resolve() ?? symbol?.declarations[0]?.resolve();

export const moduleSource = (symbol: Symbol) => declarationOf(symbol)?.getSourceFile();

/** The file that a static import or re-export of a path loads. */
export function importedPath(project: Project, specifier: StringLiteral): string | undefined {
  return isPath(specifier.text)
    ? runtimeOf(project).imported(specifier.getSourceFile().fileName, specifier.text)
    : undefined;
}

/** The file that a require loads. A local TypeScript source may stand for its yet-to-be-emitted JavaScript. */
export function requiredFile(
  project: Project,
  specifier: StringLiteral,
  symbol: Symbol | undefined,
): string | undefined {
  const runtime = runtimeOf(project).resolve(specifier.getSourceFile().fileName, specifier.text, "require");
  if (runtime || !symbol || !isPath(specifier.text)) {
    return runtime;
  }
  const source = moduleSource(symbol);
  return source && !source.isDeclarationFile && /\.[cm]?tsx?$/.test(source.fileName) ? source.fileName : undefined;
}

export function runtimeProject(project: Project, file: string): Project | undefined {
  return snapshots.get(project)?.projectForFile(file);
}

/** A module that a file names: how the file takes it, how Node resolves it there, and whether anything of it is left at runtime. */
export type RuntimeImport = {
  specifier: string;
  form: "import" | "re-export" | "require" | "dynamic";
  mode: RuntimeMode;
  runtime: boolean;
};
export type RuntimeIndex = {
  imports: ReadonlyMap<string, readonly RuntimeImport[]>;
  runtime: Runtime;
};

/** What a parsed file takes of other modules, with the names that it takes by name, and whether an `export { … }` of it hands out names. */
export function importsOf(program: Program, mode: RuntimeMode) {
  const imports: (RuntimeImport & { names: string[] | undefined })[] = [];
  let exportsNames = false;
  new Visitor({
    TSImportEqualsDeclaration(node) {
      if (node.moduleReference.type !== "TSExternalModuleReference") {
        return;
      }
      const specifier = node.moduleReference.expression.value;
      if (typeof specifier === "string") {
        const runtime = node.importKind !== "type";
        imports.push({ specifier, form: "require", mode: "require", runtime, names: undefined });
      }
    },
    ImportDeclaration(node) {
      const values = node.specifiers.filter((item) => item.type !== "ImportSpecifier" || item.importKind !== "type");
      const names = values.map((item) =>
        item.type === "ImportSpecifier"
          ? item.imported.type === "Identifier"
            ? item.imported.name
            : item.imported.value
          : "*",
      );
      const runtime = node.importKind !== "type" && (values.length > 0 || !node.specifiers.length);
      imports.push({
        specifier: node.source.value,
        form: "import",
        mode,
        runtime,
        names: names.includes("*") ? undefined : names,
      });
    },
    ExportNamedDeclaration(node) {
      const names = node.specifiers
        .filter((item) => item.exportKind !== "type")
        .map((item) => (item.local.type === "Identifier" ? item.local.name : item.local.value));
      if (!node.source) {
        exportsNames ||= node.exportKind !== "type" && names.length > 0;
        return;
      }
      const runtime = node.exportKind !== "type" && (names.length > 0 || !node.specifiers.length);
      imports.push({ specifier: node.source.value, form: "re-export", mode, runtime, names });
    },
    ExportAllDeclaration(node) {
      const runtime = node.exportKind !== "type";
      imports.push({ specifier: node.source.value, form: "re-export", mode, runtime, names: undefined });
    },
    ImportExpression(node) {
      const specifier = staticModuleSpecifier(node.source);
      if (specifier !== undefined) {
        imports.push({ specifier, form: "dynamic", mode: "import", runtime: true, names: undefined });
      }
    },
    CallExpression(node) {
      const specifier = requireSpecifier(node);
      if (specifier !== undefined) {
        imports.push({ specifier, form: "require", mode: "require", runtime: true, names: undefined });
      }
    },
  }).visit(program);
  return { imports, exportsNames };
}

/** Discovery and runtime resolution read the same imports, without keeping the parsed trees. */
export function scanImports(file: string, source: string, runtime: Runtime) {
  const { program, errors } = parseSync(file, source, { preserveParens: false });
  const module = program.body.some(
    (node) =>
      node.type.startsWith("Import") || node.type.startsWith("Export") || node.type === "TSImportEqualsDeclaration",
  );
  return { ...importsOf(program, runtime.importMode(file)), module, uncertain: errors.length > 0 };
}

/** Create the analysis snapshot with separate, in-memory CommonJS resolution probes. */
export function analysisSnapshot(
  files: string[],
  inputs?: Inputs,
  index?: RuntimeIndex,
): {
  /** Whether the process of the compiler runs: what is asked of the snapshot when it does not fails. */
  running: () => boolean;
  /** Dispose the snapshot and end its compiler. */
  close: () => void;
  snapshot: Snapshot;
  projectForFile: (file: string) => Project | undefined;
} {
  const virtual = new Map<string, string>();
  const { api, running, close } = startCompiler({
    fs: {
      // What is not a probe is read by the compiler itself, which is told no more: the file is stamped before it is.
      readFile: (file) => {
        inputs?.add(file);
        return virtual.get(file);
      },
    },
  });
  const configsOf = projectConfigs(api);
  const groups = new Map<string, { dir: string; config: string | undefined; specifiers: Set<string> }>();
  const runtimeFiles = new Set<string>();
  // Workspace files are scanned below, including their imports and requires.
  const inspected = new Set(files);
  const runtime = index?.runtime ?? new Runtime(inputs);
  const registerRequire = (file: string, specifier: string): void => {
    const dir = dirname(file);
    const config = configsOf(file).listed?.path;
    const groupKey = `${dir}\0${config ?? ""}`;
    const group = groups.get(groupKey) ?? { dir, config, specifiers: new Set<string>() };
    group.specifiers.add(specifier);
    groups.set(groupKey, group);
  };
  /** Index what an import loads: the caller may read an aliased member from that module. */
  const indexImport = (file: string, { specifier, form, mode }: RuntimeImport): void => {
    if (form === "require") {
      registerRequire(file, specifier);
    }
    const target = runtime.resolve(file, specifier, mode);
    if (target) {
      indexRuntime(target);
    }
  };
  const indexRuntime = (file: string): void => {
    if (inspected.has(file) || !isScriptSource(file)) {
      return;
    }
    inspected.add(file);
    inputs?.add(file);
    try {
      const { imports, exportsNames } = scanImports(file, readFileSync(file, "utf8"), runtime);
      runtimeFiles.add(file);
      const forwards = exportsNames || /\.[cm]?tsx?$/.test(file);
      for (const item of imports) {
        if (item.runtime && item.form !== "dynamic" && (item.form !== "import" || forwards)) {
          indexImport(file, item);
        }
      }
    } catch (error) {
      // A missing runtime module cannot confirm an export.
      if (!isMissing(error)) {
        throw error;
      }
    }
  };
  for (const file of files) {
    try {
      const imports = index?.imports.get(file) ?? scanImports(file, readFileSync(file, "utf8"), runtime).imports;
      for (const item of imports) {
        if (item.runtime) {
          indexImport(file, item);
        }
      }
    } catch (error) {
      // Files can disappear between indexing and the snapshot.
      if (!isMissing(error)) {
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
    snapshots.set(project, { runtime, projectForFile });
  }
  return {
    running,
    close() {
      snapshot.dispose();
      close();
    },
    snapshot,
    projectForFile,
  };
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
  const runtime = symbol && requiredFile(project, expression, symbol);
  return symbol && runtime ? { project, symbol, runtime } : undefined;
}
