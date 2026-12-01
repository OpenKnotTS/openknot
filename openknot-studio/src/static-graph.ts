import {
  bindingIsUnchanged,
  commonJsState,
  commonJsObjectExports,
  commonJsEntryValue,
  commonJsObjectKey,
  commonJsReference,
  commonJsShadowsExport,
  declaredApi,
  isObjectKeysRead,
  isCommonJs,
  localObjectAt,
  moduleExports,
  openKnotApi,
  reachableModules,
  runtimeExport,
  runtimeModuleEdge,
  runtimeBinding,
  symbolAt,
  unwrapExpression,
} from "./api-symbols.ts";
import { declaredExpected, errorDefinitions, operationErrors, operationEvents } from "./behavior-relations.ts";
import { analysisSnapshot, moduleSource as symbolSource } from "./commonjs-snapshot.ts";
import { checkoutFiles, gitText, inCheckout } from "./git.ts";
import { nodeName } from "./graph.ts";
import type { Graph, GraphNode, Instance, Launch, TargetKind } from "./graph.ts";
import { readManifest } from "./manifest.ts";
import { mappedSourceFile, readGeneratedModule } from "./source-map.ts";
import { declarationIdentity, forEachWriteTarget, isPrototypeSetter, singleReturn, writeTarget } from "./syntax.ts";
import { packageExportKey, targetIndex } from "./target-index.ts";
import { texts } from "./texts/index.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AssignmentTargetMaybeDefault,
  AssignmentTargetRest,
  BindingPattern,
  BindingRestElement,
  Expression,
} from "oxc-parser";
import type { SwitchStatement } from "typescript/unstable/ast";
import {
  isArrayBindingPattern,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isBlock,
  isBinaryExpression,
  isBindingElement,
  isObjectBindingPattern,
  isCallExpression,
  isConditionalExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionLikeDeclaration,
  isIfStatement,
  isForStatement,
  isGetAccessorDeclaration,
  isTryStatement,
  isSwitchStatement,
  isCaseClause,
  isAwaitExpression,
  isIdentifier,
  isImportClause,
  isImportDeclaration,
  isNamespaceImport,
  isNamespaceExport,
  isImportSpecifier,
  isMethodDeclaration,
  isNonNullExpression,
  isPropertyAccessExpression,
  isElementAccessExpression,
  isExpressionStatement,
  isExportAssignment,
  isExportDeclaration,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  isStringLiteral,
  isNumericLiteral,
  isNoSubstitutionTemplateLiteral,
  isBigIntLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isParameterDeclaration,
  isPropertyAssignment,
  isReturnStatement,
  isThrowStatement,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isSpreadElement,
  isTypeAssertion,
  isVariableDeclaration,
  isVariableDeclarationList,
  isComputedPropertyName,
  isVariableStatement,
  isVoidExpression,
  isWhileStatement,
  isForOfStatement,
  isBreakStatement,
  isContinueStatement,
  isSetAccessorDeclaration,
  NodeFlags,
  SyntaxKind,
} from "typescript/unstable/ast";
import type {
  BindingName,
  ExportAssignment,
  Expression as TypeScriptExpression,
  Node,
  SourceFile,
} from "typescript/unstable/ast";
import { SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import type { Project, Symbol as TypeScriptSymbol } from "typescript/unstable/sync";

type Environment = Map<Node, { node: Node; env: Environment }>;
type ObjectProperty = {
  node: Node;
  env: Environment;
  captured?: { key: string; value?: Node };
};
type MemberValue = { node: Node; env: Environment; binding?: Node; key?: string };
type Application = {
  id: string;
  kind: TargetKind;
  name: string;
  file: string;
  line: number;
  ambiguous?: true;
  launch?: Launch;
};

export type Target = {
  application: Application;
  startupBody?: string;
  startupSource?: string;
  /** Where the launch is: the lines and the characters of its statement. */
  startupRange?: {
    endLine: number;
    offset: number;
    endOffset: number;
    definition?: { offset: number; endOffset: number };
  };
  position?: number;
};
const targetOrder = (a: Target, b: Target) =>
  a.application.file.localeCompare(b.application.file) ||
  (a.position ?? 0) - (b.position ?? 0) ||
  a.application.id.localeCompare(b.application.id);
const flow = new Set([
  "command",
  "query",
  "guard",
  "hook",
  "expose",
  "listener",
  "scheduler",
  "publisher",
  "topic",
  "broadcast",
  "unitOfWork",
  "writer",
]);
const flowSourceKinds = new Set([
  "expose",
  "listener",
  "scheduler",
  "topic",
  "broadcast",
  "publisher",
  "reader",
  "writer",
  "unit",
]);
const behavior = new Set(["operation", "reader", "capability", "model"]);
const builders = new Set([
  "command",
  "query",
  "guard",
  "hook",
  "expose",
  "listener",
  "operation",
  "model",
  "capability",
  "topic",
  "broadcast",
]);
const wire = new Set(["unit", "resource", "hook", "config", "plug"]);
const sourceExtensions = new Map([
  [".mjs", /\.mts$/],
  [".d.mts", /\.mts$/],
  [".cjs", /\.cts$/],
  [".d.cts", /\.cts$/],
  [".js", /\.tsx?$/],
  [".d.ts", /\.tsx?$/],
  [".jsx", /\.tsx$/],
]);
const compositions = new Map([
  ["@openknot-ts/flow", new Set(["expose", "writer"])],
  ["@openknot-ts/behavior", new Set(["operation", "reader"])],
]);

/** The declaration that initializes a leaf of a destructuring pattern. */
function bindingVariable(element: Node) {
  let current = element;
  while (isBindingElement(current)) {
    const pattern = current.parent;
    if (!isArrayBindingPattern(pattern) && !isObjectBindingPattern(pattern)) {
      return undefined;
    }
    current = pattern.parent;
  }
  return isVariableDeclaration(current) ? current : undefined;
}

const skippedNames = ["node_modules", "dist", "build", "coverage", "test", "tests"];
const isSourceName = (name: string) => /\.[cm]?tsx?$/.test(name) && !/\.d\.[cm]?ts$/.test(name);
const isSkippedName = (name: string) => name.startsWith(".") || skippedNames.includes(name);

const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** The name of a package that begins with `name@range`, a scoped one included: `@scope/name@range`, or a name alone. */
function nameOf(specifier: string): string {
  const at = specifier.indexOf("@", 1);
  return at === -1 ? specifier : specifier.slice(0, at);
}

/** What pnpm reads of a `workspace:` specifier: the alias that it may begin with (`name@`), and what is left of it. */
const workspaceSpecifier = /^workspace:(?:(?<alias>[^._/][^@]*)@)?(?<version>.*)$/;

/** What a dependency is on: a package by name (of the registry or of the checkout), or the folder of a package. */
type Dependency = { name: string; registry: boolean } | { directory: string };

/**
 * What a dependency of a manifest in a folder is on. The key names the package, unless the specifier says another:
 * `npm:name@range` is the package of the registry that it names, `workspace:name@range` the package of the checkout
 * that it names, and `workspace:` followed by a relative path (`./`, `../`: pnpm sends only these to its local resolver)
 * the package in that folder, from the folder of the manifest. `workspace:*`, any other range and any other specifier are the package of the key.
 */
function dependencyOn(key: string, specifier: unknown, folder: string): Dependency {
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
 * The files that can involve OpenKnot. A manifest declares OpenKnot when it is the manifest of a package of OpenKnot, or
 * a dependency of it is one, or is a package of the checkout whose manifest declares OpenKnot: it may use OpenKnot
 * through what that package exports. A file is in scope when a manifest above it declares OpenKnot, from its own folder
 * up to the folder that Studio analyses and, in a Git checkout, on up to the top of the checkout: the checkout is the
 * boundary of the project, and where there is none the folder is, so that a manifest of another project (one in the
 * home folder, say) neither throws nor excludes anything. That is a choice, and not what module resolution does, which
 * goes on to the root of the file system. A linked worktree has its own top, and so is not bounded by the folder that it
 * is in. A file that has no manifest in that chain is in scope too, since nothing says that it cannot involve OpenKnot.
 * Only the manifests in the chains of source files are read: the packages that are named are those of these manifests,
 * and not the packages that lie beside the folder, whose files are not analysed. A manifest without a name can declare
 * OpenKnot and cannot be depended on, and where several manifests have one name, a dependency on it is on whichever of
 * them declares OpenKnot. `real` is the folder as the file system has it, `ceiling` the folder where the chain ends, and
 * every folder in the chains is kept in that real form.
 */
function involvingOpenKnot(
  root: string,
  real: string,
  ceiling: string,
  files: string[],
  manifestFiles: string[],
): string[] {
  // One form of path is used for every folder: the real one, in which the folders above the root are, and in which a
  // path of a dependency is resolved. A folder under the root is given as the root is, which may be reached through a
  // link, so it is mapped to the real folder (the root's own folder is the one that is looked up, and not each file).
  const canonical = (path: string) =>
    path === root || path.startsWith(root + sep) ? real + path.slice(root.length) : path;
  const listed = new Set(manifestFiles.map((file) => dirname(canonical(file))));
  const under = (dir: string) => dir === real || dir.startsWith(real + sep);
  // What Git lists is under the folder; what is above it is looked for in the folders of the checkout.
  const hasManifest = (dir: string) => (under(dir) ? listed.has(dir) : existsSync(join(dir, "package.json")));
  const manifests = new Map<string, { name: string | undefined; dependencies: Dependency[] }>();
  const visited = new Set<string>();
  for (const file of files) {
    for (let dir = dirname(canonical(file)); !visited.has(dir); dir = dirname(dir)) {
      visited.add(dir);
      const manifest = hasManifest(dir) ? readManifest(join(dir, "package.json")) : undefined;
      if (manifest) {
        manifests.set(dir, {
          name: typeof manifest.name === "string" ? manifest.name : undefined,
          dependencies: dependencyFields.flatMap((field) =>
            Object.entries(manifest[field] ?? {}).map(([key, specifier]) => dependencyOn(key, specifier, dir)),
          ),
        });
      }
      if (dir === ceiling) {
        break;
      }
    }
  }
  const named = new Map<string, string[]>();
  for (const [dir, { name }] of manifests) {
    if (name !== undefined) {
      named.set(name, [...(named.get(name) ?? []), dir]);
    }
  }
  const declaring = new Set<string>();
  const isOpenKnot = (name: string | undefined) => !!name?.startsWith("@openknot-ts/");
  // A package of the registry is not a package of the checkout, whatever the name is.
  const involves = (dependency: Dependency) =>
    "directory" in dependency
      ? declaring.has(dependency.directory)
      : isOpenKnot(dependency.name) ||
        (!dependency.registry && !!named.get(dependency.name)?.some((dir) => declaring.has(dir)));
  for (let grown = true; grown;) {
    grown = false;
    for (const [dir, { name, dependencies }] of manifests) {
      if (!declaring.has(dir) && (isOpenKnot(name) || dependencies.some(involves))) {
        declaring.add(dir);
        grown = true;
      }
    }
  }
  const above = new Map<string, { declares: boolean; manifested: boolean }>();
  const stateOf = (dir: string): { declares: boolean; manifested: boolean } => {
    let state = above.get(dir);
    if (!state) {
      const outer = dir === ceiling ? { declares: false, manifested: false } : stateOf(dirname(dir));
      state = {
        declares: outer.declares || declaring.has(dir),
        manifested: outer.manifested || manifests.has(dir),
      };
      above.set(dir, state);
    }
    return state;
  };
  return files.filter((file) => {
    const { declares, manifested } = stateOf(dirname(canonical(file)));
    return declares || !manifested;
  });
}

/**
 * The source files of a workspace that can involve OpenKnot. In a Git checkout they are the files that Git sees, which
 * are the files of its snapshots, so that a card names the path of a patch. Elsewhere they are the files below the
 * directory.
 */
export async function sourceFiles(root: string): Promise<string[]> {
  root = resolve(root);
  const result: string[] = [];
  const manifests: string[] = [];
  let real = root;
  let ceiling = root;
  if (await inCheckout(root)) {
    // The folder may be in the checkout, and not its top. Git counts the folders from the top to where the folder really is.
    real = await realpath(root);
    ceiling = real;
    for (const _ of (await gitText(root, ["rev-parse", "--show-prefix"])).split("/").filter(Boolean)) {
      ceiling = dirname(ceiling);
    }
    for (const file of await checkoutFiles(root)) {
      const path = join(root, file);
      if (file.split("/").some(isSkippedName)) {
        continue;
      }
      if (basename(file) === "package.json") {
        manifests.push(path);
        continue;
      }
      if (!isSourceName(file)) {
        continue;
      }
      // What Git tracks may be deleted from the directory, and a link is not followed.
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
        return undefined;
      });
      if (stat?.isFile()) {
        result.push(path);
      }
    }
    return involvingOpenKnot(root, real, ceiling, result, manifests);
  }
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && dir !== root) {
        return [];
      }
      throw error;
    });
    for (const entry of entries) {
      if (isSkippedName(entry.name)) {
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile() && entry.name === "package.json") {
        manifests.push(path);
      } else if (entry.isFile() && isSourceName(entry.name)) {
        result.push(path);
      }
    }
  }
  await walk(root);
  return involvingOpenKnot(root, root, root, result, manifests);
}

/** Analyze declarations only. No workspace module is imported or evaluated. */
/** The name that a default export goes by: a declaration file calls it `_default`, CommonJS assigns `exports.default`. */
const exportedAs = (property: string) => (property === "default" ? "_default" : property);

/** What the compiler says of the source files of a snapshot while it is open. */
export type SourceInspection = {
  /** The parsed source file of the snapshot at a path, when the snapshot has one. */
  sourceFile(file: string): SourceFile | undefined;
  /**
   * What an identifier is bound to: the declarations that it names; where it names an alias (an import), the
   * declarations that the alias names in the module that it imports (`immediate`), and those that it finally is. The
   * value that a shorthand property takes is what its name is bound to.
   */
  binding(identifier: Node): { declared: Node[]; immediate: Node[]; resolved: Node[] };
  /**
   * What a module exports as the compiler sees it: for each name, the declarations that it finally is (an alias is
   * followed, and a namespace export is the module that it names). A name that is exported twice is told by the binder of the file, as a conflict.
   */
  exports(file: SourceFile): { names: Map<string, Node[]>; conflicts: string[] };
  /** Whether a declaration is in a source file of the workspace, and not in a package that it uses. */
  inWorkspace(declaration: Node): boolean;
  /** Whether the type that an object literal is given by where it stands declares a property of a name, or has an index signature that the name is a key of. */
  declares(literal: Node, name: string): boolean;
};

/** Discover targets, then describe whichever ones the caller needs while the snapshot is open. */
export async function withStaticTargets<T>(
  root: string,
  files: string[] | undefined,
  use: (
    targets: Target[],
    describe: (target: Target) => Graph,
    importers: (paths: string[]) => Set<string>,
    inspect: SourceInspection,
  ) => T | Promise<T>,
): Promise<T> {
  files = [...(files ?? (await sourceFiles(root)))].sort();
  const { openFiles: snapshotFiles, possibleRoots, importers } = targetIndex(files);
  if (!possibleRoots.length) {
    return use(
      [],
      () => {
        throw new Error("No static target to describe");
      },
      importers,
      {
        sourceFile: () => undefined,
        binding: () => ({ declared: [], immediate: [], resolved: [] }),
        exports: () => ({ names: new Map(), conflicts: [] }),
        inWorkspace: () => false,
        declares: () => false,
      },
    );
  }
  const { api, snapshot, projectForFile, importRuntime } = analysisSnapshot(snapshotFiles);
  const inspect: SourceInspection = {
    sourceFile: (file) => projectForFile(file)?.program.getSourceFile(file),
    binding(identifier) {
      const project = projectForFile(identifier.getSourceFile().fileName);
      const shorthand =
        isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier
          ? identifier.parent
          : undefined;
      const symbol =
        project &&
        (shorthand ? project.checker.getShorthandAssignmentValueSymbol(shorthand) : symbolAt(project, identifier));
      if (!project || !symbol) {
        return { declared: [], immediate: [], resolved: [] };
      }
      const declarations = (of: typeof symbol | undefined) =>
        of ? of.declarations.flatMap((handle) => handle.resolve() ?? []) : [];
      const alias = symbol.flags & SymbolFlags.Alias;
      return {
        declared: declarations(symbol),
        immediate: alias ? declarations(project.checker.getImmediateAliasedSymbol(symbol)) : [],
        resolved: declarations(alias ? project.checker.getAliasedSymbol(symbol) : symbol),
      };
    },
    exports(file) {
      const project = projectForFile(file.fileName);
      const symbol = project?.checker.getSymbolAtLocation(file);
      const names = new Map<string, Node[]>();
      for (const exported of project && symbol ? project.checker.getExportsOfModule(symbol) : []) {
        const final = exported.flags & SymbolFlags.Alias ? project!.checker.getAliasedSymbol(exported) : exported;
        names.set(
          exported.name,
          final.declarations.flatMap((handle) => handle.resolve() ?? []),
        );
      }
      return { names, conflicts: project?.program.getBindDiagnostics(file.fileName).map(({ text }) => text) ?? [] };
    },
    inWorkspace: (declaration) => workspaceFiles.has(declaration.getSourceFile().fileName),
    declares(literal, name) {
      const { checker } = projectForFile(literal.getSourceFile().fileName) ?? {};
      const type = checker?.getContextualType(literal as TypeScriptExpression);
      if (!checker || !type) {
        return false;
      }
      const numeric = String(Number(name)) === name;
      return (
        checker
          .getPropertiesOfType(type)
          .some((property) => property.name === name && property.declarations.length > 0) ||
        checker
          .getIndexInfosOfType(type)
          .some(({ keyType }) => keyType.flags & TypeFlags.String || (numeric && keyType.flags & TypeFlags.Number))
      );
    },
  };
  const workspaceFiles = new Set(files);
  let indexedErrors: ReturnType<typeof errorDefinitions> | undefined;
  /** The `error()` definitions of the workspace files, by type, indexed once when the first operation needs them. */
  const errorIndex = () =>
    (indexedErrors ??= errorDefinitions(
      [...workspaceFiles].flatMap((file) => {
        const project = projectForFile(file);
        const source = project?.program.getSourceFile(file);
        return project && source ? [{ source, project }] : [];
      }),
    ));
  const mappedDeclarations = new Map<Node, Node | undefined>();
  /** A generated file, with the declarations that the workspace module named by its source map has. */
  const generatedModules = new Map<string, ReturnType<typeof readGeneratedModule>>();
  const readGenerated = (generated: string, code?: string) => {
    if (!generatedModules.has(generated)) {
      generatedModules.set(generated, readGeneratedModule(generated, code));
    }
    const module = generatedModules.get(generated);
    if (module) {
      const origin = module.map && mappedSourceFile(module.map.mapFile, module.map.data);
      return {
        ...module,
        origin,
        declaration: (name: string) => (origin ? declarationNamed(origin, name) : undefined),
      };
    }
    return undefined;
  };
  /**
   * The one export of a generated module with this name: where the module defines it, and the declaration of that
   * name in the workspace source that the module's map names.
   */
  const generatedExport = (generated: string, name: string) => {
    const module = readGenerated(generated);
    if (!module) {
      return undefined;
    }
    const { parsed, declaration: declared } = module;
    const declaration = declared(name);
    if (!declaration) {
      return undefined;
    }
    const starts: number[] = [];
    const bindingStarts = (
      pattern: BindingPattern | BindingRestElement | AssignmentTargetMaybeDefault | AssignmentTargetRest | null,
      exportsOnly = false,
    ): number[] => {
      const nested = (child: typeof pattern) => bindingStarts(child, exportsOnly);
      switch (pattern?.type) {
        case "Identifier":
          return !exportsOnly && pattern.name === name ? [pattern.start] : [];
        case "MemberExpression":
          return !pattern.computed &&
            pattern.object.type === "Identifier" &&
            pattern.object.name === "exports" &&
            pattern.property.type === "Identifier" &&
            exportedAs(pattern.property.name) === name
            ? [pattern.property.start]
            : [];
        case "ArrayPattern":
          return pattern.elements.flatMap(nested);
        case "ObjectPattern":
          return pattern.properties.flatMap((item) => nested(item.type === "Property" ? item.value : item));
        case "AssignmentPattern":
          return nested(pattern.left);
        case "RestElement":
          return nested(pattern.argument);
        default:
          return [];
      }
    };
    // A binding that the module exports under another name or by assignment: `export { name }`, `exports.any = name`.
    const exportedLocally = parsed.program.body.some((statement) => {
      if (statement.type === "ExportNamedDeclaration" && !statement.source) {
        return statement.specifiers.some(
          (specifier) => specifier.local.type === "Identifier" && specifier.local.name === name,
        );
      }
      if (statement.type !== "ExpressionStatement" || statement.expression.type !== "AssignmentExpression") {
        return false;
      }
      const { left, right, operator } = statement.expression;
      return (
        operator === "=" &&
        left.type === "MemberExpression" &&
        !left.computed &&
        left.object.type === "Identifier" &&
        left.object.name === "exports" &&
        left.property.type === "Identifier" &&
        right.type === "Identifier" &&
        right.name === name
      );
    });
    for (const statement of parsed.program.body) {
      const variable =
        statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
          ? statement.declaration
          : statement;
      if (name === "_default" && statement.type === "ExportDefaultDeclaration") {
        starts.push(statement.start);
      }
      if (
        variable?.type === "VariableDeclaration" &&
        (statement.type === "ExportNamedDeclaration" || exportedLocally)
      ) {
        for (const entry of variable.declarations) {
          starts.push(...bindingStarts(entry.id));
        }
      } else if (
        (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration") &&
        variable?.type === "FunctionDeclaration" &&
        variable.id?.name === name
      ) {
        starts.push(variable.id.start);
      } else if (variable?.type === "FunctionDeclaration" && variable.id?.name === name && exportedLocally) {
        starts.push(variable.start);
      } else if (
        variable?.type === "ExpressionStatement" &&
        variable.expression.type === "AssignmentExpression" &&
        variable.expression.operator === "="
      ) {
        // TypeScript first declares each export as `void 0`; the assignment that follows defines it.
        let value: Expression = variable.expression;
        while (value.type === "AssignmentExpression") {
          value = value.right;
        }
        if (!(value.type === "UnaryExpression" && value.operator === "void")) {
          starts.push(...bindingStarts(variable.expression.left, true));
        }
      }
    }
    return starts.length === 1 ? { generatedStart: starts[0]!, declaration } : undefined;
  };
  /** What a workspace module declares at its top level under a name, read from the module as it is now. */
  const declarationNamed = (file: string, name: string): Node | undefined => {
    const source = workspaceFiles.has(file) ? projectForFile(file)?.program.getSourceFile(file) : undefined;
    const named = (binding: BindingName, owner: Node): Node | undefined => {
      if (isIdentifier(binding)) {
        return binding.text === name ? owner : undefined;
      }
      for (const element of binding.elements) {
        const found = isBindingElement(element) && element.name ? named(element.name, element) : undefined;
        if (found) {
          return found;
        }
      }
      return undefined;
    };
    for (const statement of source?.statements ?? []) {
      if (name === "_default" && isExportAssignment(statement) && !statement.isExportEquals) {
        return statement;
      }
      if (
        isFunctionDeclaration(statement) &&
        (statement.name?.text === name ||
          (name === "_default" && statement.modifiers?.some(({ kind }) => kind === SyntaxKind.DefaultKeyword)))
      ) {
        return statement;
      }
      // A CommonJS module declares an export by assigning it.
      if (
        isExpressionStatement(statement) &&
        isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === SyntaxKind.EqualsToken &&
        isPropertyAccessExpression(statement.expression.left) &&
        isIdentifier(statement.expression.left.expression) &&
        statement.expression.left.expression.text === "exports" &&
        exportedAs(statement.expression.left.name.text) === name
      ) {
        return statement.expression;
      }
      if (isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const found = named(declaration.name, declaration);
          if (found) {
            return found;
          }
        }
      }
    }
    return undefined;
  };
  // A map only locates the workspace module a generated one came from; its declaration is read there by name. A generated
  // module that cannot be mapped names no declaration, whereas a module without a source map is its own source.
  const sourceDeclaration = (decl: Node, exactExport = false): Node | undefined => {
    const file = decl.getSourceFile();
    const declarationFile = /\.d\.[cm]?ts$/.test(file.fileName);
    if (!exactExport && mappedDeclarations.has(decl)) {
      return mappedDeclarations.get(decl);
    }
    const generated =
      declarationFile || /\.[cm]?js$/.test(file.fileName) ? readGenerated(file.fileName, file.text) : undefined;
    const named =
      (isVariableDeclaration(decl) || isFunctionDeclaration(decl) || isBindingElement(decl)) &&
      decl.name &&
      isIdentifier(decl.name)
        ? decl.name
        : undefined;
    // TypeScript reads `exports.name = value` in generated CommonJS as the declaration of that export.
    const access = isBinaryExpression(decl) ? decl.left : decl;
    const exportAccess =
      generated?.hasMap &&
      isPropertyAccessExpression(access) &&
      isIdentifier(access.expression) &&
      access.expression.text === "exports"
        ? access
        : undefined;
    if (exactExport && !exportAccess) {
      return undefined;
    }
    if ((!declarationFile && !generated?.hasMap) || (!named && !exportAccess)) {
      return decl;
    }
    let result: Node | undefined;
    if (exportAccess) {
      const entry = generatedExport(file.fileName, exportedAs(exportAccess.name.text));
      if (entry && (!exactExport || entry.generatedStart === exportAccess.name.getStart(file))) {
        result = entry.declaration;
      }
    } else if (declarationFile && !generated?.hasMap) {
      // Declaration maps may be disabled while the JavaScript has a source map.
      result = generatedExport(
        file.fileName.replace(/\.d\.(c|m)?ts$/, (_, prefix: string | undefined) => `.${prefix ?? ""}js`),
        named!.text,
      )?.declaration;
    } else {
      result = generated?.declaration(named!.text);
    }
    if (!exactExport) {
      mappedDeclarations.set(decl, result);
    }
    return result;
  };
  /** An import that TypeScript cannot type still names a workspace module: follow its export through a source map. */
  const untypedImport = (symbol: TypeScriptSymbol, declarationOf: (node: Node) => Node | undefined) => {
    const spec = symbol.declarations[0]?.resolve();
    const clause = spec && isImportSpecifier(spec) ? spec.parent.parent : spec;
    const statement =
      clause && isImportClause(clause) && isImportDeclaration(clause.parent) ? clause.parent : undefined;
    if (
      !spec ||
      !statement ||
      !isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(".")
    ) {
      return undefined;
    }
    const target = resolve(dirname(spec.getSourceFile().fileName), statement.moduleSpecifier.text);
    if (isImportSpecifier(spec)) {
      const name = (spec.propertyName ?? spec.name).text;
      return /\.[cm]?js$/.test(target) ? generatedExport(target, name)?.declaration : undefined;
    }
    // A CommonJS module hands out the value that it assigns to module.exports.
    const module = projectForFile(target)?.program.getSourceFile(target);
    for (const item of module?.statements ?? []) {
      if (
        isExpressionStatement(item) &&
        isBinaryExpression(item.expression) &&
        item.expression.operatorToken.getText() === "=" &&
        item.expression.left.getText() === "module.exports" &&
        isIdentifier(unwrapExpression(item.expression.right))
      ) {
        return declarationOf(unwrapExpression(item.expression.right));
      }
    }
    return undefined;
  };
  const targets: Target[] = [];
  const descriptions = new Map<Target, () => Graph>();
  const describe = (target: Target): Graph => descriptions.get(target)!();
  type Standalone = {
    target: Target;
    kind: "flow" | "behavior";
    explicit: boolean;
    publicExport: boolean;
    declaration: Node;
    origin: Node;
    value: MemberValue;
    label: string;
    relations: () => Node[];
    analyzeGroup: (entries: Standalone[]) => Graph;
    claimed?: boolean;
  };
  const candidates: Standalone[] = [];
  const candidateKey = (node: Node) => `${node.getSourceFile().fileName}:${node.getStart()}`;
  const byDeclaration = new Map<string, Standalone>();
  const fileGroups: Standalone[][] = [];
  try {
    for (const file of possibleRoots) {
      const project = projectForFile(file);
      const source = project?.program.getSourceFile(file);
      if (!project || !source) {
        continue;
      }
      const ordinalsBySource = new Map<Node, Map<Node, number>>();
      let fileExports: { module: TypeScriptSymbol | undefined; exports: readonly TypeScriptSymbol[] } | undefined;
      // Preserve syntax and literal contents while ignoring trivia between tokens.
      const declarationBody = (node: Node, source: Node): string => {
        const tokens: [number, string][] = [];
        const visit = (current: Node): void => {
          const index = tokens.length;
          tokens.push([current.kind, ""]);
          if (
            isObjectLiteralExpression(current) &&
            isPropertyAssignment(current.parent) &&
            isIdentifier(current.parent.name) &&
            current.parent.name.text === "requirements" &&
            current.properties.every(
              (property) =>
                isPropertyAssignment(property) && isIdentifier(property.name) && isIdentifier(property.initializer),
            ) &&
            new Set(
              current.properties.map((property) => (isPropertyAssignment(property) ? property.name.getText() : "")),
            ).size === current.properties.length
          ) {
            for (const property of [...current.properties].sort((a, b) =>
              (isPropertyAssignment(a) ? a.name.getText() : "").localeCompare(
                isPropertyAssignment(b) ? b.name.getText() : "",
              ),
            )) {
              visit(property);
            }
          } else {
            current.forEachChild(visit);
          }
          if (tokens.length === index + 1 && current.kind <= SyntaxKind.LastToken) {
            tokens[index]![1] = current.getText(source.getSourceFile());
          }
        };
        visit(node);
        return JSON.stringify(tokens);
      };
      const commonJsAssignmentName = (node: Node): string | undefined =>
        isBinaryExpression(node) &&
        node.operatorToken.kind === SyntaxKind.EqualsToken &&
        isExpressionStatement(node.parent) &&
        isPropertyAccessExpression(node.left) &&
        isIdentifier(node.left.expression) &&
        node.left.expression.text === "exports" &&
        commonJsState(node.getSourceFile(), projectFor(node)).exports.get(node.left.name.text)?.anchor === node
          ? node.left.name.text
          : undefined;
      // A declaration is identified by its own name, not by the functions around it, so moving or renaming them keeps
      // it. Declarations of one name in a file are interchangeable and told apart by their order in the source.
      const ordinalsFor = (src: Node) => {
        let ordinals = ordinalsBySource.get(src);
        if (!ordinals) {
          const found = new Map<Node, number>();
          const seen = new Map<string, number>();
          const declare = (node: Node, names: string[]) => {
            const key = declarationIdentity(names);
            const ordinal = seen.get(key) ?? 0;
            seen.set(key, ordinal + 1);
            found.set(node, ordinal);
          };
          const visit = (node: Node): void => {
            const assigned = commonJsAssignmentName(node);
            if (assigned !== undefined) {
              declare(node, ["exports", assigned]);
            }
            if (isExportAssignment(node) && !node.isExportEquals && node.parent === src) {
              declare(node, ["default"]);
            }
            if (isVariableDeclaration(node) && isIdentifier(node.name)) {
              declare(node, [node.name.text]);
            }
            if (isBindingElement(node) && node.name && isIdentifier(node.name)) {
              declare(node, [node.name.text]);
            }
            node.forEachChild(visit);
          };
          visit(src);
          ordinals = found;
          ordinalsBySource.set(src, ordinals);
        }
        return ordinals;
      };
      const sourcePreview = (node: Node, end = node.end) => {
        const src = node.getSourceFile();
        const start = node.getStart(src);
        return src.text.slice(start, Math.min(end, start + 10000));
      };
      /**
       * Where a declaration is, in characters: from where it starts to where it ends, with the statement that holds
       * only it (`export const`, the `;` after it), and the line where it ends.
       */
      const declarationRange = (node: Node, anchor: Node, call: Node | undefined = undefined) => {
        const src = node.getSourceFile();
        const declaration = isVariableDeclaration(node.parent) ? node.parent : undefined;
        const statement =
          declaration &&
          isVariableDeclarationList(declaration.parent) &&
          declaration.parent.declarations.length === 1 &&
          isVariableStatement(declaration.parent.parent)
            ? declaration.parent.parent
            : isExpressionStatement(node.parent)
              ? node.parent
              : undefined;
        const offset = (statement ?? anchor).getStart(src);
        const endOffset = statement ? statement.end : (declaration ?? node).end;
        return {
          endLine: src.getLineAndCharacterOfPosition(endOffset).line + 1,
          offset,
          endOffset,
          // The call of the API that defines the node: what a card may be wired into is in its arguments.
          ...(call ? { definition: { offset: call.getStart(src), endOffset: call.end } } : {}),
        };
      };
      const location = (
        node: Node,
        withSource = false,
        guardSite = false,
        call?: Node,
      ): NonNullable<GraphNode["location"]> => {
        const src = node.getSourceFile();
        let current = node;
        const names: string[] = [];
        const tuplePath: number[] = [];
        let anchor = node;
        let variable: Node | undefined;
        while (current.parent) {
          const parent = current.parent;
          const assigned = commonJsAssignmentName(parent);
          if (assigned !== undefined && isBinaryExpression(parent) && parent.right === current && !tuplePath.length) {
            names.unshift("exports", assigned);
            variable = parent;
            anchor = parent.left;
            break;
          }
          if (isExportAssignment(parent) && !parent.isExportEquals && parent.parent === src) {
            if (tuplePath.length) {
              break;
            }
            names.unshift("default");
            variable = parent;
            anchor = parent;
            break;
          }
          if (isVariableDeclaration(parent) && tuplePath.length) {
            let pattern: Node = parent.name;
            for (const [depth, index] of tuplePath.entries()) {
              const binding = isArrayBindingPattern(pattern) ? pattern.elements[index] : undefined;
              if (
                !binding ||
                !isBindingElement(binding) ||
                !binding.name ||
                binding.dotDotDotToken ||
                binding.initializer
              ) {
                break;
              }
              pattern = binding.name;
              if (depth === tuplePath.length - 1 && isIdentifier(pattern) && names.length === 0) {
                names.push(pattern.text);
                variable = binding;
                anchor = pattern;
              }
            }
            break;
          }
          if (isVariableDeclaration(parent) && isIdentifier(parent.name)) {
            names.unshift(parent.name.text);
            variable = parent;
            if (names.length === 1) {
              anchor = parent.name;
            }
            break;
          }
          if (isVariableDeclaration(parent) && isObjectBindingPattern(parent.name) && names.length === 1) {
            const binding = parent.name.elements.find(
              (item) =>
                isBindingElement(item) &&
                item.name &&
                isIdentifier(item.name) &&
                propertyKey(item.propertyName ?? item.name) === names[0],
            );
            if (binding?.name && isIdentifier(binding.name)) {
              names[0] = binding.name.text;
              variable = binding;
              anchor = binding.name;
            }
            break;
          }
          if (isArrayLiteralExpression(parent)) {
            const index = parent.elements.findIndex((item) => item === current);
            if (index < 0 || tupleElement(parent, index) !== current) {
              break;
            }
            tuplePath.unshift(index);
          } else if (isPropertyAssignment(parent) && parent.initializer === current) {
            if (tuplePath.length) {
              break;
            }
            const key = propertyKey(parent.name);
            if (key === undefined) {
              break;
            }
            names.unshift(key);
            if (names.length === 1) {
              anchor = parent.name;
            }
          } else if (
            !isObjectLiteralExpression(parent) &&
            !isSpreadAssignment(parent) &&
            !isParenthesizedExpression(parent) &&
            !isAsExpression(parent) &&
            !isSatisfiesExpression(parent) &&
            !isNonNullExpression(parent) &&
            !isTypeAssertion(parent)
          ) {
            break;
          }
          current = parent;
        }
        const ordinal = variable && ordinalsFor(src).get(variable);
        const identity =
          ordinal === undefined
            ? undefined
            : declarationIdentity([
                JSON.stringify(ordinal ? [ordinal] : []),
                ...(tuplePath.length ? [JSON.stringify(tuplePath), ...names] : names),
              ]);
        const position = src.getLineAndCharacterOfPosition(anchor.getStart(src));
        const line = position.line + 1;
        return {
          file: src.fileName,
          line,
          uri: `${pathToFileURL(src.fileName)}#L${line}`,
          ...(guardSite ? { column: position.character } : {}),
          ...(withSource
            ? {
                source: sourcePreview(anchor, isVariableDeclaration(node.parent) ? node.parent.end : node.end),
                ...declarationRange(node, anchor, call),
              }
            : {}),
          ...(identity
            ? {
                declaration: identity,
                name: names.at(-1)!,
                body: declarationBody(
                  variable && isVariableDeclaration(variable) && variable.name === node && variable.initializer
                    ? variable.initializer
                    : node,
                  src,
                ),
              }
            : {}),
        };
      };
      // A call is identified by its own text, not by the functions around it, so moving or renaming them keeps it.
      // Identical calls are interchangeable and told apart by their order in the source.
      const callSitesBySource = new WeakMap<Node, WeakMap<Node, string>>();
      const callSite = (call: Node): string => {
        const src = call.getSourceFile();
        let sites = callSitesBySource.get(src);
        if (!sites) {
          const identities = new WeakMap<Node, string>();
          const seen = new Map<string, number>();
          const visit = (node: Node): void => {
            if (isCallExpression(node)) {
              const loc = location(node);
              const text = declarationIdentity([loc.declaration ?? "", loc.body ?? declarationBody(node, src)]);
              const ordinal = seen.get(text) ?? 0;
              seen.set(text, ordinal + 1);
              identities.set(
                node,
                createHash("sha256")
                  .update(declarationIdentity([text, String(ordinal)]))
                  .digest("hex"),
              );
            }
            node.forEachChild(visit);
          };
          visit(src);
          sites = identities;
          callSitesBySource.set(src, sites);
        }
        return sites.get(call)!;
      };
      const projectFor = (node: Node) => projectForFile(node.getSourceFile().fileName) ?? project;
      const declaration = (node: Node, shorthand = false): Node | undefined => {
        const checker = projectFor(node).checker;
        const shorthandProperty = shorthand
          ? node
          : isIdentifier(node) && isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? node.parent
            : undefined;
        let symbol = shorthandProperty
          ? checker.getShorthandAssignmentValueSymbol(shorthandProperty)
          : symbolAt(projectFor(node), node);
        if (!symbol) {
          return undefined;
        }
        if (!runtimeBinding(projectFor(node), symbol)) {
          return undefined;
        }
        const imported = symbol;
        if (symbol.flags & SymbolFlags.Alias) {
          symbol = checker.getAliasedSymbol(symbol);
        }
        const decl = symbol.valueDeclaration?.resolve();
        if (!decl && imported.flags & SymbolFlags.Alias) {
          return untypedImport(imported, declaration);
        }
        return decl && sourceDeclaration(decl);
      };
      const written = new Map<Node, boolean>();
      /** A binding that is never written after its declaration holds one value, whether it is const or not. */
      const constantBinding = (decl: Node): boolean => {
        const variable = isVariableDeclaration(decl)
          ? decl
          : isBindingElement(decl)
            ? bindingVariable(decl)
            : undefined;
        if (
          !variable ||
          !isVariableDeclarationList(variable.parent) ||
          !(isVariableDeclaration(decl) || isBindingElement(decl))
        ) {
          return false;
        }
        if (variable.parent.flags & NodeFlags.Const) {
          return true;
        }
        if (!variable.initializer || !decl.name || !isIdentifier(decl.name)) {
          return false;
        }
        const cached = written.get(decl);
        if (cached !== undefined) {
          return !cached;
        }
        const unchanged = bindingIsUnchanged(decl, decl.name.text, (target) =>
          declaration(target, isShorthandPropertyAssignment(target)),
        );
        written.set(decl, !unchanged);
        return unchanged;
      };
      const propertyKey = (name: Node, seen = new Set<Node>()): string | undefined => {
        const node = isComputedPropertyName(name) ? unwrapExpression(name.expression) : name;
        if (isIdentifier(node) && !isComputedPropertyName(name)) {
          return node.getText();
        }
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
          return node.text;
        }
        if (isNumericLiteral(node)) {
          return String(Number(node.text.replaceAll("_", "")));
        }
        if (isIdentifier(node) && isComputedPropertyName(name) && !seen.has(node)) {
          seen.add(node);
          const decl = declaration(node);
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            const value = unwrapExpression(decl.initializer);
            if (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value)) {
              return value.text;
            }
            if (isNumericLiteral(value)) {
              return String(Number(value.text.replaceAll("_", "")));
            }
          }
        }
        return undefined;
      };
      const elementKey = (node: Node): string | undefined => {
        if (isIdentifier(node)) {
          const decl = declaration(node);
          return decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)
            ? propertyKey(unwrapExpression(decl.initializer))
            : undefined;
        }
        return propertyKey(node);
      };
      const ownPropertyKey = (prop: Node): string | undefined =>
        isPropertyAssignment(prop) ||
        isShorthandPropertyAssignment(prop) ||
        isMethodDeclaration(prop) ||
        isGetAccessorDeclaration(prop) ||
        isSetAccessorDeclaration(prop)
          ? propertyKey(prop.name)
          : undefined;
      const itemKey = (item: ObjectProperty): string | undefined => item.captured?.key ?? ownPropertyKey(item.node);
      // Properties are already expanded in source order. A spread or computed key whose
      // name is unknown can shadow any earlier property.
      const finalProperty = (properties: ObjectProperty[], key: string) => {
        for (const item of [...properties].reverse()) {
          const name = itemKey(item);
          if (name === undefined || name === key) {
            return item;
          }
        }
        return undefined;
      };
      const tuplePosition = (input: Node, index: number): { node?: Node } | undefined => {
        const values: (Node | undefined)[] = [];
        const append = (input: Node): boolean => {
          const array = unwrapExpression(input);
          if (!isArrayLiteralExpression(array)) {
            return false;
          }
          for (const element of array.elements) {
            if (isSpreadElement(element)) {
              if (!append(element.expression)) {
                return false;
              }
            } else {
              values.push(element.kind === SyntaxKind.OmittedExpression ? undefined : element);
            }
            if (values.length > index) {
              break;
            }
          }
          return true;
        };
        const known = append(input);
        if (known || values.length > index) {
          const node = values[index];
          return node ? { node } : {};
        }
        return undefined;
      };
      const tupleElement = (array: Node, index: number): Node | undefined => tuplePosition(array, index)?.node;
      const bindingIsUndefined = (input: Node, env: Environment, seen = new Set<Node>()): boolean => {
        const node = unwrapExpression(input);
        if (isVoidExpression(node)) {
          return true;
        }
        if (!isIdentifier(node) || seen.has(node)) {
          return false;
        }
        seen.add(node);
        const decl = declaration(node);
        if (!decl) {
          return node.text === "undefined";
        }
        const bound = env.get(decl);
        if (bound) {
          return bindingIsUndefined(bound.node, bound.env, seen);
        }
        return !!(
          isVariableDeclaration(decl) &&
          decl.initializer &&
          constantBinding(decl) &&
          bindingIsUndefined(decl.initializer, env, seen)
        );
      };
      const bindParameter = (
        parameter: Node,
        arg: Node | undefined,
        callEnv: Environment,
        next: Environment,
        resolveCall: (node: Node, env: Environment) => MemberValue | undefined,
      ): void => {
        const { name, initializer } = parameter as Node & { name?: Node; initializer?: Node };
        const useDefault =
          isParameterDeclaration(parameter) && (!arg || bindingIsUndefined(arg, callEnv)) && initializer;
        const argument = useDefault || arg;
        const env = useDefault ? next : callEnv;
        if (!argument) {
          return;
        }
        if (!name || (!isObjectBindingPattern(name) && !isArrayBindingPattern(name))) {
          next.set(parameter, { node: argument, env });
          return;
        }
        const bind = (binding: Node & { initializer?: Node }, position: { node?: Node; env: Environment }) => {
          if ((!position.node || bindingIsUndefined(position.node, position.env)) && binding.initializer) {
            bindParameter(binding, binding.initializer, next, next, resolveCall);
          } else if (position.node) {
            bindParameter(binding, position.node, position.env, next, resolveCall);
          }
        };
        if (isArrayBindingPattern(name)) {
          const tuple = localObjectAt(projectFor(argument), argument);
          if (tuple?.tupleLength !== undefined) {
            for (const [index, element] of name.elements.entries()) {
              if (!isBindingElement(element) || element.dotDotDotToken) {
                continue;
              }
              if (tuple.uncertain && index >= tuple.tupleLength) {
                break;
              }
              const { entry, missing } = tuple.read(String(index));
              if (missing || entry?.undefinedValue) {
                bind(element, { env });
              } else if (entry && !entry.unreadable) {
                bind(element, { node: entry.captured ?? entry.value, env });
              }
            }
            return;
          }
        }
        if (isObjectBindingPattern(name)) {
          const object = localObjectAt(projectFor(argument), argument);
          if (object && (object.changed || !object.uncertain)) {
            for (const element of name.elements) {
              if (!isBindingElement(element) || element.dotDotDotToken) {
                continue;
              }
              const name = element.propertyName ?? element.name;
              const key = name && propertyKey(name);
              if (key === undefined) {
                continue;
              }
              const read = object.read(key);
              const entry = read.entry;
              if (read.missing || entry?.undefinedValue) {
                bind(element, { env });
              } else if (entry && !entry.unreadable) {
                bind(element, { node: entry.captured ?? entry.value, env });
              }
            }
            return;
          }
        }
        let value = unwrapExpression(argument);
        let context = env;
        const visited = new Set<Node>();
        while (isIdentifier(value) || isCallExpression(value)) {
          if (visited.has(value)) {
            return;
          }
          visited.add(value);
          if (isCallExpression(value)) {
            const returned = resolveCall(value, context);
            if (!returned) {
              return;
            }
            value = unwrapExpression(returned.node);
            context = returned.env;
            continue;
          }
          const decl = declaration(value);
          if (decl && isVariableDeclaration(decl)) {
            const aliases = new Set<Node>([decl]);
            let changed = false;
            const scan = (node: Node): void => {
              if (node.getSourceFile() === argument.getSourceFile() && node.getStart() >= argument.getStart()) {
                return;
              }
              if (
                isFunctionLikeDeclaration(node) &&
                !(
                  node.getSourceFile() === argument.getSourceFile() &&
                  node.getStart() <= argument.getStart() &&
                  node.getEnd() >= argument.getEnd()
                )
              ) {
                return;
              }
              if (isVariableDeclaration(node) && node.initializer && isIdentifier(unwrapExpression(node.initializer))) {
                const source = declaration(unwrapExpression(node.initializer));
                if (source && aliases.has(source)) {
                  aliases.add(node);
                }
              }
              if (
                isBinaryExpression(node) &&
                node.operatorToken.kind === SyntaxKind.EqualsToken &&
                (isPropertyAccessExpression(node.left) || isElementAccessExpression(node.left)) &&
                isIdentifier(node.left.expression)
              ) {
                const owner = declaration(node.left.expression);
                if (owner && aliases.has(owner)) {
                  changed = true;
                }
              }
              if (!changed) {
                node.forEachChild(scan);
              }
            };
            scan(decl.getSourceFile());
            if (changed) {
              return;
            }
          }
          const bound = decl && context.get(decl);
          if (bound) {
            value = unwrapExpression(bound.node);
            context = bound.env;
          } else if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            value = unwrapExpression(decl.initializer);
          } else {
            return;
          }
        }
        if (isArrayBindingPattern(name)) {
          for (const [index, binding] of name.elements.entries()) {
            if (isBindingElement(binding) && !binding.dotDotDotToken) {
              const position = tuplePosition(value, index);
              if (position) {
                bind(binding, { ...position, env: context });
              }
            }
          }
          return;
        }
        if (!isObjectLiteralExpression(value)) {
          return;
        }
        const expand = (
          object: Node,
          objectEnv: Environment,
          seen = new Set<Node>(),
        ): { node: Node; env: Environment }[] | undefined => {
          const node = unwrapExpression(object);
          if (seen.has(node)) {
            return undefined;
          }
          seen.add(node);
          if (isIdentifier(node)) {
            const decl = declaration(node);
            const bound = decl && objectEnv.get(decl);
            if (bound) {
              return expand(bound.node, bound.env, seen);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
              return expand(decl.initializer, objectEnv, seen);
            }
          }
          if (!isObjectLiteralExpression(node)) {
            return undefined;
          }
          return node.properties
            .filter((prop) => !isPrototypeSetter(prop))
            .flatMap((prop) =>
              isSpreadAssignment(prop)
                ? (expand(prop.expression, objectEnv, new Set(seen)) ?? [{ node: prop, env: objectEnv }])
                : [{ node: prop, env: objectEnv }],
            );
        };
        const read = (
          input: Node,
          env: Environment,
          key: string,
          seen = new Set<Node>(),
        ): { node?: Node; env: Environment } | undefined => {
          const object = unwrapExpression(input);
          if (seen.has(object)) {
            return undefined;
          }
          seen.add(object);
          if (isIdentifier(object)) {
            const decl = declaration(object);
            const bound = decl && env.get(decl);
            if (bound) {
              return read(bound.node, bound.env, key, seen);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
              return read(decl.initializer, env, key, seen);
            }
          }
          if (!isObjectLiteralExpression(object)) {
            return undefined;
          }
          const item = finalProperty(expand(object, env)!, key);
          if (!item) {
            const prototype = object.properties.find(isPrototypeSetter);
            if (prototype && isPropertyAssignment(prototype)) {
              const proto = unwrapExpression(prototype.initializer);
              if (proto.kind === SyntaxKind.NullKeyword) {
                return { env };
              }
              if (!literalState(proto) && !bindingIsUndefined(proto, env)) {
                return read(prototype.initializer, env, key, seen);
              }
            }
            return key in Object.prototype ? undefined : { env };
          }
          const prop = item.node;
          if (isPropertyAssignment(prop) && propertyKey(prop.name) === key) {
            return { node: prop.initializer, env: item.env };
          }
          if (isShorthandPropertyAssignment(prop) && propertyKey(prop.name) === key) {
            const decl = declaration(prop, true);
            const value =
              decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)
                ? decl.initializer
                : prop.name;
            return { node: value, env: item.env };
          }
          return undefined;
        };
        for (const element of name.elements) {
          if (!isBindingElement(element) || element.dotDotDotToken) {
            continue;
          }
          const name = element.propertyName ?? element.name;
          const key = name && propertyKey(name);
          const valueAtKey = key !== undefined ? read(value, context, key) : undefined;
          if (valueAtKey) {
            bind(element, valueAtKey);
          }
        }
      };
      const apiCall = (
        input: Node,
      ): { name: string; package: string; named?: string; call: Node; complete: boolean } | undefined => {
        let current = unwrapExpression(input);
        let outer = false;
        const visited = new Set<Node>();
        while (!visited.has(current)) {
          visited.add(current);
          if (isCallExpression(current)) {
            const match = openKnotApi(projectFor(current), current.expression);
            if (match) {
              return {
                ...match,
                call: current,
                complete: outer || !builders.has(match.name) || current.arguments.length > 0,
              };
            }
            // A call that no source explains makes a definition, when its type declares one.
            const declared = declaredApi(projectFor(current), current);
            if (declared) {
              return { ...declared, call: current, complete: true };
            }
            outer = true;
            current = unwrapExpression(current.expression);
          } else if (isIdentifier(current)) {
            const decl = declaration(current);
            if (!decl || !isVariableDeclaration(decl) || !decl.initializer || !constantBinding(decl)) {
              break;
            }
            const initial = unwrapExpression(decl.initializer);
            // Only an unfinished builder can be called to create a definition.
            if (isCallExpression(initial)) {
              const match = openKnotApi(projectFor(initial), initial.expression);
              if (!match || !builders.has(match.name) || initial.arguments.length) {
                break;
              }
            }
            current = initial;
          } else {
            break;
          }
        }
        return undefined;
      };
      /** The compositions that group declarations of one kind: `expose.compose` and the like. */
      const composedApi = (node: Node): { package: string; name: string } | undefined => {
        if (
          !isCallExpression(node) ||
          !isPropertyAccessExpression(node.expression) ||
          node.expression.name.text !== "compose"
        ) {
          return undefined;
        }
        const api = openKnotApi(projectFor(node), node.expression.expression);
        return api && compositions.get(api.package)?.has(api.name) ? api : undefined;
      };
      const moduleSelector = (node: Node) => {
        const value = unwrapExpression(node);
        if (!isCallExpression(value)) {
          return undefined;
        }
        const callee = value.expression;
        if (isPropertyAccessExpression(callee) || isElementAccessExpression(callee)) {
          const name = isPropertyAccessExpression(callee) ? callee.name.text : elementKey(callee.argumentExpression);
          if (name === "includeOnly" || name === "exclude" || name === "when") {
            return { name, source: callee.expression };
          }
        }
        return undefined;
      };
      const selectionSource = (node: Node) => moduleSelector(node)?.source;
      const createAnalysis = (
        rootNode: Node,
        rootEnv: Environment,
        overrides?: Node,
        rootLabel?: string,
        isApp = false,
        roots?: (MemberValue & { label: string })[],
        relationResults?: Node[],
      ): {
        describe: () => Graph;
        memberValue: (node: Node, env?: Environment) => MemberValue | undefined;
        followCall: (node: Node, env: Environment, synchronous?: boolean) => MemberValue | undefined;
      } => {
        const graph: Graph = {
          definitions: [],
          problems: [],
          ...(isApp ? { inputs: [] } : {}),
        };
        type ProviderSelection = { available: Set<number>; roots: Set<number> };
        const providers: ProviderSelection = { available: new Set(), roots: new Set() };
        const providerCatalogs: ProviderSelection[] = [];
        const unavailableProviders = new Set<number>();
        const inactiveSelectionNodes = new Set<number>();
        const recordProvider = (id: number, root = true): void => {
          const selection = providerCatalogs.at(-1) ?? providers;
          selection.available.add(id);
          if (root) {
            selection.roots.add(id);
          }
        };
        const captureProviders = (visit: () => void): ProviderSelection => {
          const selection: ProviderSelection = { available: new Set(), roots: new Set() };
          providerCatalogs.push(selection);
          try {
            visit();
          } finally {
            providerCatalogs.pop();
          }
          return selection;
        };
        const markProvisional = (start: number): void => {
          for (const entry of graph.definitions.slice(start)) {
            inactiveSelectionNodes.add(entry.id);
          }
        };
        const addInput = (id: number): void => {
          recordProvider(id);
          if (graph.inputs && !graph.inputs.includes(id)) {
            graph.inputs.push(id);
          }
        };
        const seen = new Map<Node, Map<Environment, number>>();
        const owners = new Map<Environment, { fn: Node; parent: Environment; call: Node }>();
        /** The factory calls that made what is walked in an environment, as the node that it makes says. */
        const instanceOf = (env: Environment): { instance?: string } => {
          const context: Instance = [];
          for (let current: Environment | undefined = env; current;) {
            const owner = owners.get(current);
            if (!owner) {
              break;
            }
            context.push([relative(root, owner.call.getSourceFile().fileName), callSite(owner.call)]);
            current = owner.parent;
          }
          return context.length ? { instance: JSON.stringify(context.reverse()) } : {};
        };
        /** The node of each composition call, by the environment that it is walked in. */
        const composed = new Map<Node, Map<Environment, number>>();
        const calls = new Map<Environment, Map<Node, Environment>>();
        let instanceRoot: Environment | undefined;
        let allowNew = true;
        let plugSource = false;
        let compositionObservation: Node | undefined;
        let sourcePolicy: { name: string; allowed: Set<string> } | undefined;
        let defaultUowId: number | undefined;
        const defaultUow = (observation: Node): number | undefined => {
          if (defaultUowId) {
            return defaultUowId;
          }
          const project = projectFor(observation);
          const modules = [
            ...observation
              .getSourceFile()
              .statements.flatMap((statement) => (isImportDeclaration(statement) ? [statement.moduleSpecifier] : [])),
            ...project.program.getSourceFileNames().flatMap((name) => {
              const file = project.program.getSourceFile(name);
              return file ? [file] : [];
            }),
          ];
          for (const moduleNode of modules) {
            const module = symbolAt(project, moduleNode);
            if (!module) {
              continue;
            }
            const exported = moduleExports(project, module).find((item) => item.name === "defaultUnitOfWork");
            if (!exported) {
              continue;
            }
            const symbol = exported.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(exported) : exported;
            const decl = symbol.valueDeclaration?.resolve();
            if (!decl || !isVariableDeclaration(decl) || !decl.name || !isIdentifier(decl.name)) {
              continue;
            }
            const match = openKnotApi(projectFor(decl), decl.name);
            if (match?.package !== "@openknot-ts/flow" || match.name !== "defaultUnitOfWork") {
              continue;
            }
            const original = sourceDeclaration(decl);
            const loc =
              original && isVariableDeclaration(original) && original.name ? location(original.name) : undefined;
            defaultUowId = graph.definitions.length + 1;
            graph.definitions.push({
              id: defaultUowId,
              kind: "unit-of-work",
              names: ["defaultUnitOfWork"],
              binding: "unknown",
              lifetime: "unknown",
              dependencies: [],
              references: [],
              decorations: [],
              ...(loc ? { location: loc } : {}),
            });
            return defaultUowId;
          }
          return undefined;
        };
        const scope = (decl: Node, env: Environment): Environment => {
          for (let current: Node | undefined = decl.parent; current; current = current.parent) {
            if (isArrowFunction(current) || isFunctionExpression(current) || isFunctionDeclaration(current)) {
              for (let context: Environment | undefined = env; context;) {
                const owner = owners.get(context);
                if (owner?.fn === current) {
                  return context;
                }
                context = owner?.parent;
              }
              break;
            }
          }
          return instanceRoot ?? rootEnv;
        };
        const outerCall = (env: Environment, fallback: Node): Node => {
          let result = fallback;
          for (let current: Environment | undefined = env; current;) {
            const owner = owners.get(current);
            if (!owner) {
              break;
            }
            result = owner.call;
            current = owner.parent;
          }
          return result;
        };
        const active = new Set<Node>();
        const mutations = new Map<Node, Map<string, boolean>>();
        let mutationObservation: Node | undefined;
        let selectionObservation: Node | undefined;
        const topLevelObservation = (node: Node): boolean => {
          for (let parent = node.parent; parent && parent !== node.getSourceFile(); parent = parent.parent) {
            if (isFunctionLikeDeclaration(parent)) {
              return false;
            }
          }
          return true;
        };
        /** Whether the object a declaration holds may change; with a key, only changes that can reach that key count. */
        const mutated = (decl: Node, key?: string): boolean => {
          if (!isVariableDeclaration(decl) || !decl.initializer || !isIdentifier(decl.name)) {
            return false;
          }
          const initial = unwrapExpression(decl.initializer);
          if (!isObjectLiteralExpression(initial) && !isArrayLiteralExpression(initial)) {
            return false;
          }
          const results = mutations.get(decl) ?? new Map<string, boolean>();
          mutations.set(decl, results);
          const cacheKey = `${key === undefined ? "*" : `.${key}`}@${mutationObservation?.getSourceFile().fileName ?? ""}:${mutationObservation?.pos ?? ""}:${selectionObservation?.getSourceFile().fileName ?? ""}:${selectionObservation?.pos ?? ""}`;
          const cached = results.get(cacheKey);
          if (cached !== undefined) {
            return cached;
          }
          let changed = false;
          /** The first key taken from the declared object (undefined: unknown) when a value belongs to it. */
          const owned = (value: Node): { key: string | undefined } | undefined => {
            let current = unwrapExpression(value);
            let first: string | undefined;
            const visited = new Set<Node>();
            while (true) {
              if (isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
                const accessed = declaration(
                  isPropertyAccessExpression(current) ? current.name : current.argumentExpression,
                );
                if (accessed === decl) {
                  return { key: first };
                }
                first = isPropertyAccessExpression(current)
                  ? current.name.text
                  : isStringLiteral(current.argumentExpression) ||
                      isNoSubstitutionTemplateLiteral(current.argumentExpression)
                    ? current.argumentExpression.text
                    : isNumericLiteral(current.argumentExpression)
                      ? String(Number(current.argumentExpression.text.replaceAll("_", "")))
                      : undefined;
                current = unwrapExpression(current.expression);
                continue;
              }
              if (!isIdentifier(current)) {
                return undefined;
              }
              const target = declaration(current);
              if (target === decl) {
                return { key: first };
              }
              if (
                target &&
                isBindingElement(target) &&
                isObjectBindingPattern(target.parent) &&
                isVariableDeclaration(target.parent.parent) &&
                target.parent.parent.initializer &&
                !visited.has(target)
              ) {
                visited.add(target);
                const name = target.propertyName ?? target.name;
                first = name && (isIdentifier(name) || isStringLiteral(name)) ? name.text : undefined;
                current = unwrapExpression(target.parent.parent.initializer);
                continue;
              }
              if (!target || visited.has(target) || !isVariableDeclaration(target) || !target.initializer) {
                return undefined;
              }
              visited.add(target);
              current = unwrapExpression(target.initializer);
            }
          };
          const reaches = (value: Node): boolean => {
            const found = owned(value);
            return !!found && (key === undefined || found.key === undefined || found.key === key);
          };
          const scan = (node: Node): void => {
            if (
              mutationObservation &&
              topLevelObservation(mutationObservation) &&
              node.getSourceFile() === mutationObservation.getSourceFile() &&
              node.parent === node.getSourceFile() &&
              node.getStart() > mutationObservation.getStart() &&
              !isFunctionDeclaration(node)
            ) {
              return;
            }
            let target = writeTarget(node);
            if (
              !target &&
              isCallExpression(node) &&
              isPropertyAccessExpression(node.expression) &&
              isIdentifier(node.expression.expression) &&
              node.expression.expression.text === "Object" &&
              node.expression.name.getText() === "assign" &&
              node.arguments[0]
            ) {
              // Object.assign writes keys that the sources decide.
              if (owned(node.arguments[0])) {
                changed = true;
              }
            } else if (
              !target &&
              isCallExpression(node) &&
              isPropertyAccessExpression(node.expression) &&
              ["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"].includes(
                node.expression.name.getText(),
              )
            ) {
              target = node.expression.expression;
            }
            if (target) {
              // TypeScript emits an export placeholder followed by its mapped initialization.
              // Neither writes the original object after its declaration; all other writes count.
              if (
                isBinaryExpression(node) &&
                node.operatorToken.getText() === "=" &&
                isPropertyAccessExpression(target) &&
                isIdentifier(target.expression) &&
                target.expression.text === "exports" &&
                /\.[cm]?js$/.test(node.getSourceFile().fileName)
              ) {
                // Without proof from a fresh map the write remains uncertain.
                const mapped = generatedExport(node.getSourceFile().fileName, target.name.text);
                const start = target.name.getStart();
                const placeholder =
                  isVoidExpression(node.right) &&
                  isNumericLiteral(node.right.expression) &&
                  node.right.expression.text === "0" &&
                  start < (mapped?.generatedStart ?? -1);
                if (mapped && mapped.declaration === decl && (start === mapped.generatedStart || placeholder)) {
                  target = undefined;
                }
              }
            }
            if (target) {
              const inspectTarget = (candidate: Node): void => {
                const value = unwrapExpression(isShorthandPropertyAssignment(candidate) ? candidate.name : candidate);
                if (isPropertyAccessExpression(value) || isElementAccessExpression(value) || isIdentifier(value)) {
                  if (reaches(value)) {
                    changed = true;
                  }
                  return;
                }
              };
              forEachWriteTarget(target, inspectTarget);
            }
            if (
              !changed &&
              isCallExpression(node) &&
              node !== mutationObservation &&
              node !== selectionObservation &&
              !isObjectKeysRead(projectFor(node), node) &&
              node.arguments.some((argument) => reaches(argument))
            ) {
              const callee = apiCall(node);
              const composed =
                isPropertyAccessExpression(node.expression) && node.expression.name.getText() === "compose"
                  ? openKnotApi(projectFor(node), node.expression.expression)
                  : undefined;
              if (!callee && !composed) {
                changed = true;
              }
            }
            if (!changed) {
              node.forEachChild(scan);
            }
          };
          scan(decl.getSourceFile());
          for (const file of reachableModules(projectFor(source), source)) {
            if (changed || file === decl.getSourceFile().fileName) {
              continue;
            }
            const source = projectForFile(file)?.program.getSourceFile(file);
            if (source) {
              scan(source);
            }
          }
          results.set(cacheKey, changed);
          return changed;
        };
        const unknown = (node: Node) => {
          const loc = location(node);
          const message = texts.analysis.runtimeBinding(`${relative(root, loc.file)}:${loc.line}`, node.getText());
          if (!graph.problems.includes(message)) {
            graph.problems.push(message);
          }
        };
        const destructuredValue = (
          decl: Node | undefined,
          env: Environment,
        ): { node: Node; env: Environment } | undefined => {
          if (!decl || !isBindingElement(decl)) {
            return undefined;
          }
          const variable = bindingVariable(decl);
          if (!variable?.initializer || !constantBinding(decl)) {
            return undefined;
          }
          const source = unwrapExpression(variable.initializer);
          const owner = isIdentifier(source) ? declaration(source) : undefined;
          if (
            owner &&
            isVariableDeclaration(owner) &&
            mutated(owner) &&
            owner.getSourceFile() !== variable.getSourceFile()
          ) {
            return undefined;
          }
          const bindings = new Map(env);
          bindParameter(variable, variable.initializer, scope(variable, env), bindings, followCall);
          return bindings.get(decl);
        };
        const unwrap = (node: Node): Node => {
          while (
            isParenthesizedExpression(node) ||
            isAsExpression(node) ||
            isSatisfiesExpression(node) ||
            isNonNullExpression(node) ||
            isTypeAssertion(node)
          ) {
            node = node.expression;
          }
          return node;
        };
        /** The expression a call to a local function returns, with the arguments bound to its parameters. */
        const bindingCalls = new Set<Node>();
        const followCall = (node: Node, env: Environment, synchronous = false): MemberValue | undefined => {
          if (!isCallExpression(node) || bindingCalls.has(node)) {
            return undefined;
          }
          bindingCalls.add(node);
          try {
            let fn: Node | undefined = unwrap(node.expression);
            let closure = env;
            const aliases = new Set<Node>();
            while (fn && !aliases.has(fn)) {
              aliases.add(fn);
              if (isVariableDeclaration(fn) && fn.initializer && constantBinding(fn)) {
                fn = unwrap(fn.initializer);
              } else if (isIdentifier(fn)) {
                const decl = declaration(fn);
                const bound = decl && closure.get(decl);
                fn = bound ? unwrap(bound.node) : decl;
                if (bound) {
                  closure = bound.env;
                }
              } else {
                const member = isCallExpression(fn) ? followCall(fn, closure, true) : memberValue(fn, closure);
                if (!member) {
                  break;
                }
                fn = unwrap(member.node);
                closure = member.env;
              }
            }
            if (
              !fn ||
              !(
                isArrowFunction(fn) ||
                isFunctionExpression(fn) ||
                isFunctionDeclaration(fn) ||
                isMethodDeclaration(fn)
              ) ||
              !fn.body ||
              (synchronous &&
                (fn.asteriskToken || fn.modifiers?.some((modifier) => modifier.kind === SyntaxKind.AsyncKeyword)))
            ) {
              return undefined;
            }
            const byCall = calls.get(env) ?? new Map<Node, Environment>();
            calls.set(env, byCall);
            const next = byCall.get(node) ?? new Map(closure);
            byCall.set(node, next);
            owners.set(next, { fn, parent: env, call: node });
            fn.parameters.forEach((parameter, index) => {
              bindParameter(parameter, node.arguments[index], env, next, followCall);
            });
            if (!isBlock(fn.body)) {
              return { node: fn.body, env: next };
            }
            const returns = fn.body.statements.filter(isReturnStatement);
            if (
              returns.length === 1 &&
              returns[0]?.expression &&
              fn.body.statements.at(-1) === returns[0] &&
              fn.body.statements.every(
                (statement) =>
                  isReturnStatement(statement) ||
                  (isVariableStatement(statement) && statement.declarationList.flags & NodeFlags.Const),
              )
            ) {
              return { node: returns[0].expression, env: next };
            }
            return undefined;
          } finally {
            bindingCalls.delete(node);
          }
        };
        const objectProperties = (
          input: Node,
          env: Environment,
          visited = new Set<Node>(),
          accessKey?: string,
        ): ObjectProperty[] | undefined => {
          const node = unwrap(input);
          if (visited.has(node)) {
            return undefined;
          }
          visited.add(node);
          if (isIdentifier(node)) {
            const decl = declaration(node);
            if (!decl) {
              return undefined;
            }
            const argument = env.get(decl);
            if (argument) {
              return objectProperties(argument.node, argument.env, visited);
            }
            const destructured = destructuredValue(decl, env);
            if (destructured) {
              return objectProperties(destructured.node, destructured.env, visited, accessKey);
            }
            if (isVariableDeclaration(decl) && decl.initializer && !mutated(decl, accessKey) && constantBinding(decl)) {
              return objectProperties(decl.initializer, scope(decl, env), visited);
            }
            return undefined;
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            const exported = declaration(isPropertyAccessExpression(node) ? node.name : node.argumentExpression);
            if (
              moduleSymbol(node.expression) &&
              exported &&
              isVariableDeclaration(exported) &&
              exported.initializer &&
              constantBinding(exported) &&
              !mutated(exported, accessKey)
            ) {
              return objectProperties(exported.initializer, scope(exported, env), visited, accessKey);
            }
            const key = isPropertyAccessExpression(node)
              ? node.name.text
              : isStringLiteral(node.argumentExpression) || isNumericLiteral(node.argumentExpression)
                ? node.argumentExpression.text
                : undefined;
            const properties = key === undefined ? undefined : objectProperties(node.expression, env, visited, key);
            if (!properties) {
              return undefined;
            }
            const selected = finalProperty(properties, key!);
            const value = selected && finalPropertyValue(selected, key!);
            if (value) {
              return objectProperties(value.node, value.env, visited);
            }
            return undefined;
          }
          if (isCallExpression(node)) {
            const target = followCall(node, env);
            return target && objectProperties(target.node, target.env, visited);
          }
          if (isBinaryExpression(node) && node.operatorToken.getText() === "=") {
            return objectProperties(node.right, env, visited);
          }
          if (!isObjectLiteralExpression(node)) {
            return undefined;
          }
          const properties: ObjectProperty[] = [];
          const getters = new Set<string>();
          for (const prop of node.properties) {
            if (isPrototypeSetter(prop)) {
              continue;
            }
            if (isSpreadAssignment(prop)) {
              const snapshot = localObjectAt(projectFor(prop.expression), prop.expression);
              const expanded =
                snapshot?.changed && !snapshot.uncertain
                  ? [...snapshot.entries]
                      .filter(([, entry]) => entry.enumerable !== false)
                      .map(([key, entry]): ObjectProperty => ({
                        node: entry.anchor,
                        env,
                        captured: { key, ...(!entry.unreadable && { value: entry.captured ?? entry.value }) },
                      }))
                  : (objectProperties(prop.expression, env, new Set(visited)) ?? [{ node: prop, env }]);
              for (const item of expanded) {
                const name = itemKey(item);
                if (name === undefined) {
                  getters.clear();
                } else {
                  getters.delete(name);
                }
              }
              properties.push(...expanded);
              continue;
            }
            const name = ownPropertyKey(prop);
            if (name === undefined) {
              getters.clear();
            } else if (isGetAccessorDeclaration(prop)) {
              getters.add(name);
            } else if (isSetAccessorDeclaration(prop) && getters.has(name)) {
              // Replacing an accessor's setter keeps its getter.
              continue;
            } else {
              getters.delete(name);
            }
            properties.push({ node: prop, env });
          }
          return properties;
        };
        const literalValue = (input: Node, visited = new Set<Node>()): boolean => {
          const node = unwrap(input);
          if (visited.has(node)) {
            return false;
          }
          visited.add(node);
          if (isStringLiteral(node) || isNumericLiteral(node) || ["true", "false", "null"].includes(node.getText())) {
            return true;
          }
          if (isIdentifier(node)) {
            const decl = declaration(node);
            return !!(
              decl &&
              isVariableDeclaration(decl) &&
              decl.initializer &&
              constantBinding(decl) &&
              literalValue(decl.initializer, visited)
            );
          }
          if (isArrayLiteralExpression(node)) {
            return node.elements.every((item) => !isSpreadElement(item) && literalValue(item, new Set(visited)));
          }
          if (isObjectLiteralExpression(node)) {
            return node.properties.every(
              (prop) => isPropertyAssignment(prop) && literalValue(prop.initializer, new Set(visited)),
            );
          }
          return false;
        };
        /** The value of a property of an options object, through a shorthand's binding or argument. */
        const propertyValue = (
          prop: Node,
          propEnv: Environment,
        ): { node: Node; env: Environment; binding?: Node } | undefined => {
          if (isPropertyAssignment(prop)) {
            return { node: prop.initializer, env: propEnv };
          }
          if (!isShorthandPropertyAssignment(prop)) {
            return undefined;
          }
          if (commonJsReference(projectFor(prop), prop.name, undefined, source)) {
            return { node: prop.name, env: propEnv };
          }
          const decl = declaration(prop, true);
          const argument = decl && propEnv.get(decl);
          if (argument) {
            return argument;
          }
          const destructured = destructuredValue(decl, propEnv);
          if (destructured && decl) {
            return { ...destructured, binding: decl };
          }
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
            return { node: decl.initializer, env: scope(decl, propEnv), binding: decl };
          }
          return undefined;
        };
        const finalPropertyValue = (item: ObjectProperty, key: string): MemberValue | undefined => {
          if (item.captured) {
            return item.captured.value && { node: item.captured.value, env: item.env };
          }
          const prop = item.node;
          if (isGetAccessorDeclaration(prop) && propertyKey(prop.name) === key) {
            const returned = singleReturn(prop.body);
            return returned && { node: returned, env: item.env };
          }
          if (isMethodDeclaration(prop) && propertyKey(prop.name) === key) {
            return { node: prop, env: item.env };
          }
          return (isPropertyAssignment(prop) || isShorthandPropertyAssignment(prop)) && propertyKey(prop.name) === key
            ? propertyValue(prop, item.env)
            : undefined;
        };
        const isUndefinedValue = (input: Node, env: Environment, seen = new Set<Node>()): boolean => {
          const node = unwrap(input);
          if (seen.has(node)) {
            return false;
          }
          seen.add(node);
          if (isVoidExpression(node)) {
            return true;
          }
          const imported = isIdentifier(node) && commonJsReference(projectFor(node), node, undefined, source);
          if (imported && typeof imported.member === "string") {
            const entry = commonJsMember(imported, node);
            return (
              entry?.undefinedValue === true ||
              !!(entry?.value && isUndefinedValue(entry.value.node, entry.value.env, seen))
            );
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            const key = isPropertyAccessExpression(node)
              ? node.name.text
              : isStringLiteral(node.argumentExpression)
                ? node.argumentExpression.text
                : undefined;
            const properties = key === undefined ? undefined : objectProperties(node.expression, env, new Set(), key);
            const item = properties && key !== undefined ? finalProperty(properties, key) : undefined;
            const value = item && key !== undefined ? finalPropertyValue(item, key) : undefined;
            return !!value && isUndefinedValue(value.node, value.env, seen);
          }
          if (!isIdentifier(node)) {
            return false;
          }
          const decl = declaration(node);
          if (!decl) {
            return node.text === "undefined";
          }
          const argument = env.get(decl);
          if (argument) {
            return isUndefinedValue(argument.node, argument.env, seen);
          }
          return !!(
            isVariableDeclaration(decl) &&
            decl.initializer &&
            constantBinding(decl) &&
            !mutated(decl) &&
            isUndefinedValue(decl.initializer, scope(decl, env), seen)
          );
        };
        const declaredName = (input: Node, environment: Environment): string | undefined => {
          let current = unwrap(input);
          let env = environment;
          let result: string | undefined;
          const visited = new Set<Node>();
          while (isIdentifier(current) && !visited.has(current)) {
            visited.add(current);
            const decl = declaration(current);
            if (!decl) {
              break;
            }
            const argument = env.get(decl);
            if (argument) {
              current = unwrap(argument.node);
              env = argument.env;
              continue;
            }
            if (
              !isVariableDeclaration(decl) ||
              !decl.initializer ||
              !constantBinding(decl) ||
              !isIdentifier(decl.name)
            ) {
              break;
            }
            result = decl.name.text;
            current = unwrap(decl.initializer);
            env = scope(decl, env);
          }
          return result;
        };
        /** The composition call that an expression evaluates to, through bindings and arguments. */
        const compositionCall = (
          input: Node,
          env: Environment,
          visited = new Set<Node>(),
        ): { call: Node; env: Environment } | undefined => {
          const node = unwrap(input);
          if (visited.has(node)) {
            return undefined;
          }
          visited.add(node);
          if (isCallExpression(node)) {
            if (composedApi(node)) {
              return { call: node, env };
            }
            const target = followCall(node, env);
            return target ? compositionCall(target.node, target.env, visited) : undefined;
          }
          if (!isIdentifier(node)) {
            return undefined;
          }
          const decl = declaration(node);
          const argument = decl && env.get(decl);
          if (argument) {
            return compositionCall(argument.node, argument.env, visited);
          }
          return decl && isVariableDeclaration(decl) && decl.initializer && !mutated(decl) && constantBinding(decl)
            ? compositionCall(decl.initializer, scope(decl, env), visited)
            : undefined;
        };
        const loaderSpecifier = (node: Node): Node | undefined => {
          if (isArrowFunction(node) || isFunctionExpression(node)) {
            let body: Node | undefined = node.body;
            if (body && isBlock(body)) {
              const only = body.statements.length === 1 ? body.statements[0] : undefined;
              body = only && isReturnStatement(only) ? only.expression : undefined;
            }
            body = body && unwrap(body);
            body = body && isAwaitExpression(body) ? unwrap(body.expression) : body;
            return body && isCallExpression(body) && body.expression.kind === SyntaxKind.ImportKeyword
              ? body.arguments[0]
              : undefined;
          }
          return undefined;
        };
        /** The module that an expression names, as a namespace import or a loader of a fixed specifier does. */
        const moduleSymbol = (node: Node): TypeScriptSymbol | undefined => {
          const checker = projectFor(node).checker;
          const value = unwrap(node);
          const target = isArrowFunction(value) || isFunctionExpression(value) ? loaderSpecifier(value) : value;
          let symbol = target && symbolAt(projectFor(node), target);
          if (symbol && symbol.flags & SymbolFlags.Alias) {
            symbol = checker.getAliasedSymbol(symbol);
          }
          return symbol && symbol.flags & SymbolFlags.ValueModule ? symbol : undefined;
        };
        function namespaceSpecifier(input: Node): Node | undefined {
          const owner = projectFor(input);
          let symbol = symbolAt(owner, input);
          const visited = new Set<TypeScriptSymbol>();
          while (symbol && symbol.flags & SymbolFlags.Alias && !visited.has(symbol)) {
            visited.add(symbol);
            if (!runtimeBinding(owner, symbol)) {
              return undefined;
            }
            const decl = symbol.declarations[0]?.resolve();
            if (
              decl &&
              isNamespaceImport(decl) &&
              isImportClause(decl.parent) &&
              isImportDeclaration(decl.parent.parent) &&
              !isCommonJs(owner, decl.getSourceFile())
            ) {
              return decl.parent.parent.moduleSpecifier;
            }
            if (
              decl &&
              isNamespaceExport(decl) &&
              isExportDeclaration(decl.parent) &&
              !isCommonJs(owner, decl.getSourceFile())
            ) {
              return decl.parent.moduleSpecifier;
            }
            symbol = owner.checker.getImmediateAliasedSymbol(symbol);
          }
          return undefined;
        }
        /** Node adds the exports object as a default member of a CommonJS ESM namespace. */
        const nodeCommonJsNamespace = (
          input: Node,
          env: Environment,
          seen = new Set<Node>(),
        ): ExportEntry[] | undefined => {
          const node = unwrap(input);
          if (seen.has(node)) {
            return undefined;
          }
          seen.add(node);
          let specifier = loaderSpecifier(node);
          if (!specifier && isIdentifier(node)) {
            specifier = namespaceSpecifier(node);
            if (!specifier) {
              const decl = declaration(node);
              const bound = decl && (env.get(decl) ?? destructuredValue(decl, env));
              if (bound) {
                return nodeCommonJsNamespace(bound.node, bound.env, seen);
              }
              if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
                return nodeCommonJsNamespace(decl.initializer, scope(decl, env), seen);
              }
            }
          }
          if (!specifier || !isStringLiteral(specifier)) {
            return undefined;
          }
          const runtime = importRuntime(specifier.getSourceFile().fileName, specifier.text);
          // The checker can resolve a future .cjs path to .cts source. Node's namespace
          // keys belong to the emitted runtime file.
          if (!runtime) {
            return undefined;
          }
          const project = projectForFile(runtime) ?? projectFor(specifier);
          const file = project.program.getSourceFile(runtime);
          const module = file && symbolAt(project, file);
          if (!module || !file || !isCommonJs(project, file)) {
            return undefined;
          }
          const entries = commonJsNamedEntries({ source: file, project, module }, node);
          const replacement = entries.find(({ name }) => name === "module.exports")!;
          return [...entries, { ...replacement, name: "default" }].sort((a, b) => (a.name < b.name ? -1 : 1));
        };
        const resolveSources = (
          input: Node,
          context: Environment,
          visited = new Set<Node>(),
        ): { node: Node; env: Environment } | undefined => {
          const value = unwrap(input);
          if (visited.has(value)) {
            return undefined;
          }
          visited.add(value);
          if (isArrayLiteralExpression(value)) {
            return { node: value, env: context };
          }
          if (isIdentifier(value)) {
            const decl = declaration(value);
            const argument = decl && context.get(decl);
            if (argument) {
              return resolveSources(argument.node, argument.env, visited);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
              return resolveSources(decl.initializer, scope(decl, context), visited);
            }
          }
          const called = followCall(value, context);
          return called ? resolveSources(called.node, called.env, visited) : undefined;
        };
        /** Follow local bindings before resolving the import's CommonJS value. */
        function commonJsObject(
          input: Node,
          env: Environment,
          seen = new Set<Node>(),
        ): ReturnType<typeof commonJsReference> {
          const node = unwrap(input);
          if (seen.has(node)) {
            return undefined;
          }
          seen.add(node);
          const imported = commonJsReference(projectFor(node), node, undefined, source);
          if (imported || !isIdentifier(node)) {
            return imported;
          }
          const decl = declaration(node);
          const bound = decl && (env.get(decl) ?? destructuredValue(decl, env));
          if (bound) {
            return commonJsObject(bound.node, bound.env, seen);
          }
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
            return commonJsObject(decl.initializer, scope(decl, env), seen);
          }
          return undefined;
        }
        function commonJsMember(
          reference: NonNullable<ReturnType<typeof commonJsObject>>,
          at: Node,
        ): ExportEntry | undefined {
          const { member, module, project, source, esmNamed } = reference;
          if (typeof member !== "string") {
            return undefined;
          }
          if (!esmNamed) {
            return moduleEntries(module, at, project).entries.find((entry) => entry.name === member);
          }
          const state = commonJsState(source, project);
          const raw = commonJsObjectExports(source, project);
          const entry = raw.get(member);
          if (entry) {
            return commonJsValue(project, member, entry);
          }
          if (state.uncertain) {
            return commonJsValue(project, member, undefined);
          }
          // Node's named CommonJS exports survive deletion as undefined namespace values.
          return { name: member, value: undefined, declaration: source, undefinedValue: true };
        }
        function commonJsSelected(reference: NonNullable<ReturnType<typeof commonJsObject>>, at: Node) {
          return commonJsMember(reference, at)?.value;
        }
        const memberValue = (
          node: Node,
          env = rootEnv,
          exportedObject?: ReturnType<typeof commonJsObject>,
        ): MemberValue | undefined => {
          if (!isPropertyAccessExpression(node) && !isElementAccessExpression(node)) {
            return undefined;
          }
          const key = isPropertyAccessExpression(node) ? node.name.text : elementKey(node.argumentExpression);
          if (key === undefined) {
            return undefined;
          }
          const commonJs = exportedObject ?? commonJsObject(node.expression, env);
          if (commonJs?.member !== undefined) {
            const namespace = commonJsNamespace(commonJs, node);
            if (namespace) {
              const member = namespace.entries.find((entry) => entry.name === key)?.value;
              return member && { ...member, key };
            }
            const selected = commonJsSelected(commonJs, node);
            const properties = selected && objectProperties(selected.node, selected.env, new Set(), key);
            const item = properties && finalProperty(properties, key);
            const value = item && finalPropertyValue(item, key);
            return value && { ...value, key };
          }
          if (commonJs) {
            const member = moduleEntries(commonJs.module, node, commonJs.project).entries.find(
              (entry) => entry.name === key,
            );
            return member?.value && { ...member.value, key };
          }
          const properties = objectProperties(node.expression, env, new Set(), key);
          if (properties) {
            const item = finalProperty(properties, key);
            const value = item && finalPropertyValue(item, key);
            return value && { ...value, key };
          }
          if (isElementAccessExpression(node) && /^(0|[1-9]\d*)$/.test(key)) {
            const array = resolveSources(node.expression, env);
            const element = array && tupleElement(array.node, Number(key));
            if (array && element) {
              return { node: element, env: array.env };
            }
          }
          return undefined;
        };
        const moduleSource = (input: Node, context: Environment, visited = new Set<Node>()): Node | undefined => {
          const value = unwrap(input);
          if (visited.has(value)) {
            return undefined;
          }
          visited.add(value);
          if (isIdentifier(value)) {
            const decl = declaration(value);
            const argument = decl && context.get(decl);
            if (argument) {
              return moduleSource(argument.node, argument.env, visited);
            }
            return decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)
              ? moduleSource(decl.initializer, scope(decl, context), visited)
              : undefined;
          }
          if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
            const selected = memberValue(value, context);
            return selected && moduleSource(selected.node, selected.env, visited);
          }
          const selector = moduleSelector(value);
          if (selector) {
            return moduleSource(selector.source, context, visited);
          }
          if (isCallExpression(value)) {
            const returned = followCall(value, context);
            if (returned) {
              return moduleSource(returned.node, returned.env, visited);
            }
          }
          return value;
        };
        const isModuleSelection = (input: Node, env: Environment): boolean => {
          const origin = moduleSource(input, env);
          const module = origin && isCallExpression(origin) && apiCall(origin);
          return (
            !!module &&
            ((module.package === "@openknot-ts/wire" && module.name === "composeModule") ||
              (module.package === "@openknot-ts/flow" && module.name === "provideFlow") ||
              (module.package === "@openknot-ts/behavior" && module.name === "provideBehavior"))
          );
        };
        const walk = (input: Node, env: Environment, label?: string, providerMember = false): number | undefined => {
          const node = unwrap(input);
          if (active.has(node)) {
            unknown(node);
            return undefined;
          }
          active.add(node);
          const previousPlugSource = plugSource;
          try {
            if (sourcePolicy) {
              const namespace = nodeCommonJsNamespace(node, env);
              if (namespace) {
                walkModuleEntries({ entries: namespace, uncertain: undefined }, node, false);
                return undefined;
              }
              const raw = commonJsObject(node, env);
              if (raw) {
                const namespace = commonJsNamespace(raw, node);
                if (namespace) {
                  walkModuleEntries(namespace, node, true);
                } else if (raw.member === undefined) {
                  walkModule(raw.module, node, raw.project, true);
                } else {
                  const selected = commonJsSelected(raw, node);
                  if (selected) {
                    walk(selected.node, selected.env);
                    if (sourcePolicy.name === "provideFlow" && graph.inputs) {
                      collectInputs(selected.node, selected.env);
                    }
                  } else {
                    unknown(node);
                  }
                }
                return undefined;
              }
            }
            if (isIdentifier(node)) {
              const api = openKnotApi(projectFor(node), node);
              if (api?.package === "@openknot-ts/flow" && api.name === "defaultUnitOfWork") {
                const id = defaultUow(node);
                if (!id) {
                  unknown(node);
                }
                return id;
              }
              const loaded = moduleSymbol(node);
              if (loaded) {
                if (!providerMember) {
                  walkModule(loaded, node);
                }
                return undefined;
              }
              const decl = declaration(node);
              if (!decl) {
                unknown(node);
                return undefined;
              }
              if (isExportAssignment(decl)) {
                return walk(decl.expression, env, label, providerMember);
              }
              const argument = env.get(decl);
              if (argument) {
                return walk(argument.node, argument.env, label ?? node.getText(), providerMember);
              }
              const destructured = destructuredValue(decl, env);
              if (destructured) {
                return walk(destructured.node, destructured.env, label ?? node.getText(), providerMember);
              }
              if (isVariableDeclaration(decl) && decl.initializer && !mutated(decl) && constantBinding(decl)) {
                return walk(decl.initializer, scope(decl, env), label ?? node.getText(), providerMember);
              }
              unknown(node);
              return undefined;
            }
            if (isArrowFunction(node) || isFunctionExpression(node)) {
              if (providerMember) {
                return undefined;
              }
              // A loader of a fixed module provides what the module exports.
              const loaded = moduleSymbol(node);
              if (loaded) {
                walkModule(loaded, node);
              } else {
                unknown(node);
              }
              return undefined;
            }
            if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
              const exportedObject = commonJsObject(node.expression, env);
              if (exportedObject) {
                const member = memberValue(node, env, exportedObject);
                if (member) {
                  return walk(member.node, member.env, label ?? member.key, providerMember);
                }
                unknown(node);
                return undefined;
              }
              const decl =
                declaration(node) ??
                (moduleSymbol(node.expression)
                  ? declaration(isPropertyAccessExpression(node) ? node.name : node.argumentExpression)
                  : undefined);
              if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
                return walk(decl.initializer, scope(decl, env), label ?? node.getText(), providerMember);
              }
              const destructured = destructuredValue(decl, env);
              if (destructured) {
                return walk(destructured.node, destructured.env, label ?? node.getText(), providerMember);
              }
              const value = memberValue(node, env);
              if (value) {
                return walk(value.node, value.env, label ?? value.key, providerMember);
              }
              unknown(node);
              return undefined;
            }
            if (isBinaryExpression(node) && node.operatorToken.getText() === "=") {
              // An assignment evaluates to the value that it assigns.
              return walk(node.right, env, label, providerMember);
            }
            if (
              isBinaryExpression(node) &&
              node.operatorToken.kind === SyntaxKind.CommaToken &&
              isIdentifier(unwrap(node.left))
            ) {
              return walk(node.right, env, label, providerMember);
            }
            if (isBinaryExpression(node) && ["||", "??", "&&"].includes(node.operatorToken.getText())) {
              // A definition is always an object, so the first operand decides: `||` and `??` yield it, `&&` yields the second.
              const left = walk(node.left, env, label, providerMember);
              if (left === undefined) {
                unknown(node);
                return undefined;
              }
              return node.operatorToken.getText() === "&&" ? walk(node.right, env, label, providerMember) : left;
            }
            if (providerMember && (isArrayLiteralExpression(node) || isObjectLiteralExpression(node))) {
              return undefined;
            }
            if (isArrayLiteralExpression(node)) {
              for (const item of node.elements) {
                walk(isSpreadElement(item) ? item.expression : item, env);
              }
              return undefined;
            }
            if (isObjectLiteralExpression(node)) {
              const properties = new Set<string>();
              // Later properties replace earlier ones. An unresolved spread can replace every earlier key.
              for (const item of [...objectProperties(node, env)!].reverse()) {
                const { node: prop } = item;
                if (isSpreadAssignment(prop)) {
                  unknown(prop);
                  break;
                }
                if (isGetAccessorDeclaration(prop)) {
                  const key = propertyKey(prop.name);
                  if (key === undefined) {
                    unknown(prop);
                    break;
                  }
                  if (!properties.has(key)) {
                    properties.add(key);
                    unknown(prop);
                  }
                  continue;
                }
                if (item.captured || isPropertyAssignment(prop) || isShorthandPropertyAssignment(prop)) {
                  const key = itemKey(item);
                  if (key === undefined) {
                    unknown(prop);
                    break;
                  }
                  if (properties.has(key)) {
                    continue;
                  }
                  properties.add(key);
                  const value = finalPropertyValue(item, key);
                  if (value) {
                    walk(value.node, value.env, key);
                  } else {
                    unknown(prop);
                  }
                }
              }
              return undefined;
            }
            if (isCallExpression(node)) {
              const match = apiCall(node);
              const selector = moduleSelector(node);
              if (providerMember && (selector || isModuleSelection(node, env))) {
                return undefined;
              }
              if (selector) {
                const previousObservation = mutationObservation;
                const previousSelectionObservation = selectionObservation;
                mutationObservation = outerCall(env, node);
                try {
                  if (isModuleSelection(selector.source, env)) {
                    const argument = node.arguments[0];
                    const enabled = argument && selector.name === "when" ? switchValue(argument, env) : undefined;
                    if (!argument || (selector.name === "when" && typeof enabled !== "boolean")) {
                      unknown(argument ?? node);
                      return undefined;
                    }
                    if (enabled === true) {
                      return walk(selector.source, env);
                    }

                    selectionObservation = node;
                    const beforeGraph = structuredClone(graph);
                    const beforeSeen = new Map([...seen].map(([key, value]) => [key, new Map(value)]));
                    const beforeComposed = new Map([...composed].map(([key, value]) => [key, new Map(value)]));
                    const beforeInactive = new Set(inactiveSelectionNodes);
                    const beforeUnavailable = new Set(unavailableProviders);
                    const beforeDefaultUow = defaultUowId;
                    const previousInputs = graph.inputs;

                    graph.inputs = [];
                    const selection = captureProviders(() => walk(selector.source, env));
                    const moduleInputs = graph.inputs;
                    graph.inputs = [];
                    let invalid = false;
                    const { available: selected } = captureProviders(() => {
                      if (selector.name === "includeOnly") {
                        collectInputs(argument, env);
                      } else if (selector.name === "exclude") {
                        const excludeList = (input: Node, context: Environment, seen = new Set<Node>()): void => {
                          const resolved = resolveSources(input, context);
                          if (!resolved || !isArrayLiteralExpression(resolved.node) || seen.has(resolved.node)) {
                            invalid = true;
                            return;
                          }
                          seen.add(resolved.node);
                          for (const item of resolved.node.elements) {
                            if (isSpreadElement(item)) {
                              excludeList(item.expression, resolved.env, new Set(seen));
                            } else if (isModuleSelection(item, resolved.env)) {
                              walk(item, resolved.env);
                            } else {
                              const id = walk(item, resolved.env);
                              if (id === undefined) {
                                invalid = true;
                              } else {
                                recordProvider(id);
                              }
                            }
                          }
                        };
                        excludeList(argument, env);
                      }
                    });

                    if (selector.name === "includeOnly") {
                      invalid = [...selected].some(
                        (id) => !selection.available.has(id) || unavailableProviders.has(id),
                      );
                    }
                    if (invalid) {
                      Object.assign(graph, beforeGraph);
                      if (!previousInputs) {
                        delete graph.inputs;
                      }
                      seen.clear();
                      for (const [key, value] of beforeSeen) {
                        seen.set(key, value);
                      }
                      composed.clear();
                      for (const [key, value] of beforeComposed) {
                        composed.set(key, value);
                      }
                      for (const [current, before] of [
                        [inactiveSelectionNodes, beforeInactive],
                        [unavailableProviders, beforeUnavailable],
                      ] as const) {
                        current.clear();
                        for (const id of before) {
                          current.add(id);
                        }
                      }
                      defaultUowId = beforeDefaultUow;
                      unknown(argument);
                      return undefined;
                    }

                    if (selector.name !== "includeOnly") {
                      // Wire carries exclusions through composed modules, including a disabled selection.
                      for (const id of selector.name === "exclude" ? selected : selection.available) {
                        unavailableProviders.add(id);
                      }
                    }

                    markProvisional(beforeGraph.definitions.length);
                    const selectedRoots = selector.name === "includeOnly" ? selected : selection.roots;
                    for (const id of selection.available) {
                      if (!unavailableProviders.has(id)) {
                        recordProvider(id, selectedRoots.has(id));
                      }
                    }
                    if (previousInputs) {
                      const inputs = selector.name === "includeOnly" ? graph.inputs : moduleInputs;
                      graph.inputs = [
                        ...new Set([
                          ...previousInputs,
                          ...inputs.filter((id) => selectedRoots.has(id) && !unavailableProviders.has(id)),
                        ]),
                      ];
                    } else {
                      delete graph.inputs;
                    }
                    return undefined;
                  }
                } finally {
                  selectionObservation = previousSelectionObservation;
                  mutationObservation = previousObservation;
                }
              }
              if (composedApi(node)) {
                memberIds(node, env);
                return undefined;
              }
              // providePlugs also accepts implemented units and resources, not only plug definitions.
              const listedPlug =
                plugSource &&
                match?.package === "@openknot-ts/wire" &&
                ["plug", "unit", "resource"].includes(match.name);
              if (listedPlug) {
                plugSource = false;
              }
              if (match && match.name === "defineApplication" && match.package === "@openknot-ts/wire") {
                if (isCallExpression(match.call) && match.call.arguments[0]) {
                  const priorObservation = mutationObservation;
                  mutationObservation = match.call;
                  const options = match.call.arguments[0];
                  try {
                    const properties = objectProperties(options, env);
                    if (!properties) {
                      unknown(options);
                      return undefined;
                    }
                    for (const key of ["inputs", "modules", "resourceOrder", "startupTasks", "shutdownTasks"]) {
                      const item = finalProperty(properties, key);
                      if (!item) {
                        continue;
                      }
                      const value = finalPropertyValue(item, key);
                      if (!value) {
                        unknown(item.node);
                        continue;
                      }
                      if (graph.inputs && key !== "inputs" && key !== "modules") {
                        const entries: NonNullable<GraphNode["sections"]>[number]["entries"] = [];
                        const collect = (node: Node, context: Environment, visited: Set<Node>) => {
                          const array = resolveSources(node, context);
                          if (array && isArrayLiteralExpression(array.node) && !visited.has(array.node)) {
                            const next = new Set(visited).add(array.node);
                            for (const item of array.node.elements) {
                              collect(isSpreadElement(item) ? item.expression : item, array.env, next);
                            }
                            return;
                          }
                          const id = array ? undefined : walk(node, context);
                          entries.push({ name: node.getText().slice(0, 160), ...(id === undefined ? {} : { id }) });
                        };
                        collect(value.node, value.env, new Set());
                        (graph.composition ??= []).push({ name: key, entries });
                        continue;
                      }
                      walk(value.node, value.env, key);
                      if (graph.inputs && key === "inputs") {
                        collectInputs(value.node, value.env);
                      } else if (graph.inputs && key === "modules") {
                        collectListedProviders(value.node, value.env);
                      }
                    }
                  } finally {
                    mutationObservation = priorObservation;
                  }
                }
                return undefined;
              }
              if (match?.package === "@openknot-ts/behavior" && match.name === "standalone") {
                // Each standalone call is a separate use of the operation, even when both
                // calls resolve to the same operation declaration.
                const instanceEnv = new Map(env);
                const owner = owners.get(env);
                if (owner) {
                  owners.set(instanceEnv, owner);
                }
                const previousRoot = instanceRoot;
                instanceRoot = instanceEnv;
                try {
                  const id = node.arguments[0] ? walk(node.arguments[0], instanceEnv, label) : undefined;
                  const instance = graph.definitions.find((entry) => entry.id === id);
                  if (instance) {
                    let call: Node = node;
                    for (let context: Environment | undefined = env; context;) {
                      const frame = owners.get(context);
                      if (!frame) {
                        break;
                      }
                      call = frame.call;
                      context = frame.parent;
                    }
                    instance.location = location(call, true);
                  }
                  if (id === undefined) {
                    unknown(node);
                  }
                  if (node.arguments[1]) {
                    // Overrides replace what the operation reaches; they add no definition.
                    const before = allowNew;
                    allowNew = false;
                    try {
                      applyOverrides(node.arguments[1], instanceEnv);
                    } finally {
                      allowNew = before;
                    }
                  }
                  return id;
                } finally {
                  instanceRoot = previousRoot;
                }
              }
              if (
                match &&
                ((match.package === "@openknot-ts/flow" && match.name === "provideFlow") ||
                  (match.package === "@openknot-ts/behavior" && match.name === "provideBehavior"))
              ) {
                if (node.arguments[0]) {
                  const resolvedSources = resolveSources(node.arguments[0], env);
                  const sources = resolvedSources?.node;
                  const sourceEnv = resolvedSources?.env ?? env;
                  const previousComposition = compositionObservation;
                  compositionObservation = outerCall(env, node);
                  const allowed = match.name === "provideFlow" ? flowSourceKinds : new Set(["operation", "unit"]);
                  try {
                    if (sources && isArrayLiteralExpression(sources)) {
                      const invalid = invalidCompositionSource(sources, sourceEnv, match.name);
                      if (invalid !== undefined) {
                        if (!graph.problems.includes(invalid)) {
                          graph.problems.push(invalid);
                        }
                        return undefined;
                      }
                      for (const item of sources.elements) {
                        if (isSpreadElement(item)) {
                          if (graph.inputs) {
                            collectInputs(item.expression, sourceEnv);
                          }
                          continue;
                        }
                        if (commonJsObject(item, sourceEnv)) {
                          continue;
                        }
                        const group = compositionCall(item, sourceEnv);
                        const namespace = !group && objectProperties(item, sourceEnv);
                        if (group) {
                          const composition = composedApi(group.call);
                          const validGroup =
                            match.name === "provideFlow"
                              ? composition?.package === "@openknot-ts/flow" ||
                                (composition?.package === "@openknot-ts/behavior" && composition.name === "reader")
                              : composition?.package === "@openknot-ts/behavior" && composition.name === "operation";
                          if (!validGroup) {
                            graph.problems.push(`${match.name} received an invalid composition: ${item.getText()}`);
                          }
                        } else if (!isArrowFunction(unwrap(item)) && !namespace) {
                          const id = walk(item, sourceEnv);
                          const candidate = graph.definitions.find((entry) => entry.id === id);
                          if (candidate) {
                            recordProvider(candidate.id);
                          }
                          if (
                            match.name === "provideFlow" &&
                            graph.inputs &&
                            candidate &&
                            ["expose", "listener", "scheduler", "topic", "broadcast"].includes(candidate.kind)
                          ) {
                            addInput(candidate.id);
                          }
                          if (candidate && !allowed.has(candidate.kind)) {
                            graph.problems.push(`${match.name} does not accept ${candidate.kind}: ${item.getText()}`);
                          }
                        }
                        if ((group || namespace) && match.name === "provideFlow" && graph.inputs) {
                          collectInputs(item, sourceEnv);
                        }
                      }
                    }
                    const previousPolicy = sourcePolicy;
                    sourcePolicy = { name: match.name, allowed };
                    try {
                      walk(node.arguments[0], env);
                    } finally {
                      sourcePolicy = previousPolicy;
                    }
                  } finally {
                    compositionObservation = previousComposition;
                  }
                } else {
                  unknown(node);
                }
                return undefined;
              }
              const callee = unwrap(node.expression);
              const receiver =
                ((isPropertyAccessExpression(callee) && callee.name.text === "requiredBy") ||
                  (isElementAccessExpression(callee) && elementKey(callee.argumentExpression) === "requiredBy")) &&
                isModuleSelection(callee.expression, env)
                  ? callee.expression
                  : undefined;
              if (receiver || (match?.package === "@openknot-ts/wire" && match.name === "requiredBy")) {
                if (receiver) {
                  // A method activation makes the receiver's providers available and takes its roots from the arguments.
                  const start = graph.definitions.length;
                  const previousInputs = graph.inputs;
                  if (previousInputs) {
                    graph.inputs = [];
                  }
                  const selection = captureProviders(() => walk(receiver, env));
                  if (previousInputs) {
                    graph.inputs = previousInputs;
                  }
                  markProvisional(start);
                  for (const id of selection.available) {
                    recordProvider(id, false);
                  }
                }
                node.arguments.forEach((argument) =>
                  walk(isSpreadElement(argument) ? argument.expression : argument, env),
                );
                return undefined;
              }
              if (match && match.package === "@openknot-ts/wire" && match.name === "composeModule") {
                const options = node.arguments[0] && objectProperties(node.arguments[0], env);
                if (!options) {
                  unknown(node);
                  return undefined;
                }
                for (const key of ["sources", "providers", "modules"]) {
                  const item = finalProperty(options, key);
                  if (!item) {
                    continue;
                  }
                  const prop = item.node;
                  const value = finalPropertyValue(item, key);
                  if (!value || key === "sources") {
                    unknown(prop);
                  } else if (key === "providers") {
                    const previous = compositionObservation;
                    compositionObservation = outerCall(env, node);
                    try {
                      collectProviderNamespaces(value.node, value.env);
                    } finally {
                      compositionObservation = previous;
                    }
                  } else {
                    walk(value.node, value.env);
                  }
                }
                return undefined;
              }
              if (match && match.package === "@openknot-ts/wire" && match.name === "providePlugs") {
                plugSource = true;
                if (node.arguments[0]) {
                  walk(node.arguments[0], env);
                } else {
                  unknown(node);
                }
                return undefined;
              }
              if (
                match &&
                ((match.package === "@openknot-ts/flow" && flow.has(match.name)) ||
                  (match.package === "@openknot-ts/behavior" && (behavior.has(match.name) || match.name === "error")) ||
                  (match.package === "@openknot-ts/wire" && wire.has(match.name)))
              ) {
                if (plugSource) {
                  unknown(node);
                  return undefined;
                }
                if (!match.complete) {
                  unknown(node);
                  return undefined;
                }
                const instances = seen.get(node) ?? new Map<Environment, number>();
                const prior = instances.get(env);
                if (prior) {
                  if (listedPlug) {
                    recordProvider(prior);
                  }
                  const existing = graph.definitions.find((item) => item.id === prior);
                  if (label && existing && !existing.names.includes(label)) {
                    existing.names.push(label);
                  }
                  return prior;
                }
                if (!allowNew) {
                  unknown(node);
                  return undefined;
                }
                const id = graph.definitions.length + 1;
                instances.set(env, id);
                seen.set(node, instances);
                const guardSite = ["guard", "expose", "topic", "broadcast"].includes(match.name);
                const loc = location(
                  node.parent && isVariableDeclaration(node.parent) ? node.parent.name : node,
                  true,
                  guardSite,
                  node,
                );
                if (guardSite && !loc.declaration) {
                  loc.site = callSite(node);
                  if (match.name === "guard") {
                    loc.body = declarationBody(node, node.getSourceFile());
                  }
                }
                const entry: GraphNode = {
                  id,
                  ...instanceOf(env),
                  kind: match.name === "unitOfWork" ? "unit-of-work" : match.name,
                  names: [...(match.named === undefined ? [] : [match.named]), ...(label ? [label] : [])],
                  binding: "unknown",
                  lifetime: "unknown",
                  dependencies: [],
                  references: [],
                  decorations: [],
                  ...(loc ? { location: loc } : {}),
                };
                graph.definitions.push(entry);
                if (listedPlug) {
                  recordProvider(id);
                }
                const declared: {
                  section: string;
                  name: string;
                  id?: number;
                  value?: string;
                  source?: { file: string; line: number; column: number };
                  order: number;
                  suborder: number;
                }[] = [];
                const record = (
                  section: string,
                  name: string,
                  id: number | undefined,
                  order: number,
                  suborder = order,
                  declaration?: Node,
                ) => {
                  const file = declaration?.getSourceFile();
                  const position =
                    file && declaration && file.getLineAndCharacterOfPosition(declaration.getStart(file));
                  declared.push({
                    section,
                    name,
                    ...(id ? { id } : {}),
                    ...(position && file
                      ? {
                          source: {
                            file: file.fileName,
                            line: position.line + 1,
                            column: position.character,
                          },
                        }
                      : {}),
                    order,
                    suborder,
                  });
                };
                if (
                  match.package === "@openknot-ts/flow" &&
                  ["publisher", "listener", "topic", "broadcast"].includes(match.name) &&
                  isCallExpression(match.call)
                ) {
                  const typeArguments = match.call.typeArguments;
                  const names = match.name === "topic" ? ["key type", "message type"] : ["message type"];
                  for (const [index, name] of names.entries()) {
                    const argument = typeArguments?.[index];
                    if (argument) {
                      declared.push({
                        section: name,
                        name,
                        value: argument.getText().slice(0, 160),
                        order: -1,
                        suborder: index,
                      });
                    }
                  }
                }
                const options = node.arguments[0];
                if (options && match.package === "@openknot-ts/flow" && match.name === "writer") {
                  const model = walk(options, env);
                  const target = graph.definitions.find((candidate) => candidate.id === model);
                  if (target?.kind === "model") {
                    record("model", target.names[0] ?? "model", model, options.getStart());
                    entry.dependencies.push({ name: "model", id: model!, optional: false });
                  }
                }
                const typedError = match.package === "@openknot-ts/behavior" && match.name === "error";
                if (typedError && options && isStringLiteral(options)) {
                  declared.push({ section: "type", name: "type", value: options.text, order: 0, suborder: 0 });
                }
                if (typedError && isCallExpression(node)) {
                  const expected = declaredExpected(projectFor(node), node);
                  if (expected !== undefined) {
                    entry.expected = expected;
                  }
                }
                if (options && !typedError && !(match.package === "@openknot-ts/flow" && match.name === "writer")) {
                  const properties = objectProperties(options, env);
                  if (!properties) {
                    unknown(options);
                  } else {
                    const propertyOrder = new Map(properties.map((item, index) => [item.node, index]));
                    const effective = [...properties].reverse();
                    const arrayEdges = (
                      value: Node,
                      valueEnv: Environment,
                      relation: string,
                      order: number,
                      visited = new Set<Node>(),
                      sequence = { value: 0 },
                    ): void => {
                      const current = unwrap(value);
                      if (visited.has(current)) {
                        unknown(current);
                        return;
                      }
                      visited.add(current);
                      if (isIdentifier(current)) {
                        const decl = declaration(current);
                        const argument = decl && valueEnv.get(decl);
                        if (argument) {
                          return arrayEdges(argument.node, argument.env, relation, order, visited, sequence);
                        }
                        if (
                          decl &&
                          isVariableDeclaration(decl) &&
                          decl.initializer &&
                          constantBinding(decl) &&
                          !mutated(decl)
                        ) {
                          return arrayEdges(
                            decl.initializer,
                            scope(decl, valueEnv),
                            relation,
                            order,
                            visited,
                            sequence,
                          );
                        }
                      }
                      if (!isArrayLiteralExpression(current)) {
                        unknown(current);
                        return;
                      }
                      for (const item of current.elements) {
                        if (isSpreadElement(item)) {
                          arrayEdges(item.expression, valueEnv, relation, order, new Set(visited), sequence);
                          continue;
                        }
                        const dependency = walk(item, valueEnv);
                        record(relation, relation, dependency, order, sequence.value++);
                        entry.dependencies.push({
                          name: relation,
                          optional: false,
                          ...(dependency ? { id: dependency } : {}),
                        });
                      }
                    };
                    const handledRelations = new Set<string>();
                    let uncertainRelations = false;
                    for (const item of effective) {
                      const prop = item.node;
                      if (isSpreadAssignment(prop)) {
                        uncertainRelations = true;
                        unknown(prop);
                        break;
                      }
                      if (
                        isMethodDeclaration(prop) ||
                        isGetAccessorDeclaration(prop) ||
                        isSetAccessorDeclaration(prop)
                      ) {
                        const key = propertyKey(prop.name);
                        if (key === undefined) {
                          uncertainRelations = true;
                          unknown(prop);
                          break;
                        }
                        if (!handledRelations.has(key)) {
                          handledRelations.add(key);
                          if (key === "unitOfWork" || key === "capabilities" || key === "hooks") {
                            unknown(prop);
                          }
                        }
                        continue;
                      }
                      if (!item.captured && !isPropertyAssignment(prop) && !isShorthandPropertyAssignment(prop)) {
                        continue;
                      }
                      const key = itemKey(item);
                      if (key === undefined) {
                        uncertainRelations = true;
                        unknown(prop);
                        break;
                      }
                      if (handledRelations.has(key)) {
                        continue;
                      }
                      handledRelations.add(key);
                      const handlerUow =
                        match.package === "@openknot-ts/flow" &&
                        ["command", "query"].includes(match.name) &&
                        key === "unitOfWork";
                      const modelCapabilities =
                        match.package === "@openknot-ts/behavior" && match.name === "model" && key === "capabilities";
                      const uowHooks =
                        match.package === "@openknot-ts/flow" && match.name === "unitOfWork" && key === "hooks";
                      if (!handlerUow && !modelCapabilities && !uowHooks) {
                        continue;
                      }
                      const value = finalPropertyValue(item, key);
                      if (!value) {
                        unknown(prop);
                        continue;
                      }
                      if (handlerUow) {
                        const undefinedValue = isUndefinedValue(value.node, value.env);
                        const dependency = undefinedValue
                          ? defaultUow(node)
                          : walk(value.node, value.env, "unitOfWork");
                        record(
                          "unitOfWork",
                          undefinedValue ? "defaultUnitOfWork" : "unitOfWork",
                          dependency,
                          propertyOrder.get(prop)!,
                        );
                        entry.dependencies.push({
                          name: "unitOfWork",
                          optional: false,
                          ...(dependency ? { id: dependency } : {}),
                        });
                      } else if (modelCapabilities) {
                        arrayEdges(value.node, value.env, "capabilities", propertyOrder.get(prop)!);
                      } else {
                        const phases = objectProperties(value.node, value.env);
                        if (!phases) {
                          unknown(value.node);
                          continue;
                        }
                        for (const phaseName of ["beforeCommit", "afterCommit", "afterRollback", "afterCompletion"]) {
                          const phase = finalProperty(phases, phaseName);
                          if (!phase) {
                            continue;
                          }
                          const hooks = finalPropertyValue(phase, phaseName);
                          if (hooks) {
                            arrayEdges(
                              hooks.node,
                              hooks.env,
                              `hooks.${phaseName}`,
                              propertyOrder.get(prop)! + phases.indexOf(phase) / 1000000,
                            );
                          } else {
                            unknown(phase.node);
                          }
                        }
                      }
                    }
                    if (
                      match.package === "@openknot-ts/flow" &&
                      ["command", "query"].includes(match.name) &&
                      !uncertainRelations &&
                      !handledRelations.has("unitOfWork")
                    ) {
                      const dependency = defaultUow(node);
                      if (dependency) {
                        record("unitOfWork", "defaultUnitOfWork", dependency, properties.length);
                      }
                      entry.dependencies.push({
                        name: "unitOfWork",
                        optional: false,
                        ...(dependency ? { id: dependency } : {}),
                      });
                      if (!dependency) {
                        graph.problems.push(
                          `Default unitOfWork is unresolved at ${node.getSourceFile().fileName}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}.`,
                        );
                      }
                    }
                    if (match.package === "@openknot-ts/wire" && match.name === "plug") {
                      for (const item of effective) {
                        const prop = item.node;
                        if (isSpreadAssignment(prop)) {
                          unknown(prop);
                          break;
                        }
                        if (
                          isMethodDeclaration(prop) ||
                          isGetAccessorDeclaration(prop) ||
                          isSetAccessorDeclaration(prop)
                        ) {
                          const key = propertyKey(prop.name);
                          if (key === undefined) {
                            unknown(prop);
                            break;
                          }
                          if (key === "port") {
                            unknown(prop);
                            break;
                          }
                          continue;
                        }
                        if (!isPropertyAssignment(prop) && !isShorthandPropertyAssignment(prop)) {
                          continue;
                        }
                        const key = propertyKey(prop.name);
                        if (key === undefined) {
                          unknown(prop);
                          break;
                        }
                        if (key !== "port") {
                          continue;
                        }
                        const value = propertyValue(prop, item.env);
                        if (!value) {
                          unknown(prop);
                          break;
                        }
                        // A port is a definition, or a composition of them: the plug implements each member.
                        const composed = compositionCall(value.node, value.env);
                        const ports = composed ? memberIds(composed.call, composed.env) : [walk(value.node, value.env)];
                        for (const port of ports) {
                          record("port", "port", port, propertyOrder.get(prop)!);
                        }
                        entry.references.push(...ports.filter((port) => port !== undefined));
                        break;
                      }
                    }
                    if (
                      match.package === "@openknot-ts/flow" &&
                      ["expose", "listener", "scheduler", "topic", "broadcast"].includes(match.name)
                    ) {
                      for (const key of ["handler", "view", "guards"]) {
                        if (key === "view" && match.name !== "expose") {
                          continue;
                        }
                        if (key === "guards" && !["expose", "topic", "broadcast"].includes(match.name)) {
                          continue;
                        }
                        const item = finalProperty(properties, key);
                        if (!item) {
                          continue;
                        }
                        const value = finalPropertyValue(item, key);
                        if (!value) {
                          unknown(item.node);
                          continue;
                        }
                        const order = propertyOrder.get(item.node)!;
                        if (key !== "guards") {
                          const binding = value.binding;
                          const name =
                            declaredName(value.node, value.env) ??
                            (binding && isVariableDeclaration(binding) && isIdentifier(binding.name)
                              ? binding.name.text
                              : undefined);
                          const dependency = walk(value.node, value.env, name);
                          const actual = graph.definitions.find((candidate) => candidate.id === dependency);
                          record(key, name ?? actual?.names[0] ?? key, dependency, order);
                          entry.dependencies.push({
                            name: key,
                            optional: false,
                            ...(dependency ? { id: dependency } : {}),
                          });
                          continue;
                        }
                        const guards = objectProperties(value.node, value.env);
                        if (!guards) {
                          unknown(value.node);
                          continue;
                        }
                        for (const guard of [...guards].reverse()) {
                          const name = itemKey(guard);
                          if (name === undefined) {
                            unknown(guard.node);
                            break;
                          }
                          if (finalProperty(guards, name) !== guard) {
                            continue;
                          }
                          const binding = finalPropertyValue(guard, name);
                          if (!binding) {
                            unknown(guard.node);
                            continue;
                          }
                          const dependency = walk(binding.node, binding.env, name);
                          record("guards", name, dependency, order, guards.indexOf(guard), guard.node);
                          if (dependency) {
                            entry.references.push(dependency);
                          }
                        }
                      }
                    }
                    const requirementsItem = finalProperty(properties, "requirements");
                    if (requirementsItem) {
                      const value = finalPropertyValue(requirementsItem, "requirements");
                      const requirements = value && objectProperties(value.node, value.env);
                      if (!requirements) {
                        unknown(value?.node ?? requirementsItem.node);
                      } else {
                        const order = propertyOrder.get(requirementsItem.node)!;
                        for (const requirement of [...requirements].reverse()) {
                          const name = itemKey(requirement);
                          if (name === undefined) {
                            unknown(requirement.node);
                            break;
                          }
                          if (finalProperty(requirements, name) !== requirement) {
                            continue;
                          }
                          const binding = finalPropertyValue(requirement, name);
                          if (!binding) {
                            unknown(requirement.node);
                            record("requirements", name, undefined, order, requirements.indexOf(requirement));
                            entry.dependencies.push({ name, optional: false });
                            continue;
                          }
                          const expression = unwrap(binding.node);
                          const api =
                            isCallExpression(expression) && openKnotApi(projectFor(expression), expression.expression);
                          const optional =
                            api &&
                            api.package === "@openknot-ts/wire" &&
                            api.name === "optional" &&
                            isCallExpression(expression) &&
                            expression.arguments[0];
                          const dependency = walk(optional || expression, binding.env, name);
                          record("requirements", name, dependency, order, requirements.indexOf(requirement));
                          entry.dependencies.push({
                            name,
                            optional: !!optional,
                            ...(dependency ? { id: dependency } : {}),
                          });
                        }
                      }
                    }
                    const implementation = finalProperty(properties, "run");
                    if (implementation) {
                      const body = isMethodDeclaration(implementation.node)
                        ? implementation.node.body
                        : finalPropertyValue(implementation, "run")?.node;
                      if (body && (isBlock(body) || isFunctionLikeDeclaration(body))) {
                        const errors = new Set<number>();
                        const visit = (current: Node): void => {
                          if (current !== body && isFunctionLikeDeclaration(current)) {
                            return;
                          }
                          const api = isCallExpression(current) && openKnotApi(projectFor(current), current.expression);
                          const candidate = isThrowStatement(current)
                            ? current.expression
                            : api &&
                                api.package === "@openknot-ts/behavior" &&
                                api.name === "failure" &&
                                isCallExpression(current)
                              ? current.arguments[0]
                              : undefined;
                          const invocation = candidate && unwrap(candidate);
                          if (invocation && isCallExpression(invocation)) {
                            const declarationNode = declaration(invocation.expression);
                            const factory =
                              declarationNode &&
                              isVariableDeclaration(declarationNode) &&
                              constantBinding(declarationNode) &&
                              !mutated(declarationNode) &&
                              declarationNode.initializer &&
                              apiCall(declarationNode.initializer);
                            if (factory && factory.package === "@openknot-ts/behavior" && factory.name === "error") {
                              const id = walk(invocation.expression, implementation.env);
                              if (id !== undefined && !errors.has(id)) {
                                errors.add(id);
                                record(
                                  "errors",
                                  invocation.expression.getText(),
                                  id,
                                  propertyOrder.get(implementation.node)!,
                                  current.getStart(),
                                );
                              }
                            }
                          }
                          current.forEachChild(visit);
                        };
                        visit(body);
                      }
                    }
                    if (match.package === "@openknot-ts/behavior" && match.name === "operation") {
                      const run = finalProperty(properties, "run");
                      if (
                        run &&
                        (isPropertyAssignment(run.node) || isMethodDeclaration(run.node)) &&
                        propertyKey(run.node.name) === "run"
                      ) {
                        const found = new Set<Node>();
                        const visitModel = (current: Node): void => {
                          if (isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
                            const expression = current.expression;
                            const decl =
                              declaration(expression) ??
                              ((isPropertyAccessExpression(expression) || isElementAccessExpression(expression)) &&
                              moduleSymbol(expression.expression)
                                ? declaration(
                                    isPropertyAccessExpression(expression)
                                      ? expression.name
                                      : expression.argumentExpression,
                                  )
                                : undefined);
                            const api =
                              decl && isVariableDeclaration(decl) && decl.initializer
                                ? apiCall(decl.initializer)
                                : undefined;
                            if (
                              decl &&
                              api?.package === "@openknot-ts/behavior" &&
                              api.name === "model" &&
                              !found.has(decl)
                            ) {
                              found.add(decl);
                              const id = walk(current.expression, run.env);
                              record(
                                "models",
                                current.expression.getText(),
                                id,
                                propertyOrder.get(run.node)!,
                                current.getStart(),
                              );
                              entry.dependencies.push({
                                name: current.expression.getText(),
                                optional: false,
                                ...(id ? { id } : {}),
                              });
                            }
                          }
                          current.forEachChild(visitModel);
                        };
                        visitModel(run.node);
                      } else if (run) {
                        unknown(run.node);
                      }
                      const project = projectFor(node);
                      entry.events = operationEvents(project, node, run?.node);
                      entry.raises = (
                        run ? operationErrors(project, run.node, (type) => errorIndex().get(type)?.length ?? 0) : []
                      ).map((error) => {
                        // The definition of the error: the one at the place that its type alias leads to, or the only one
                        // of this type in the workspace. Two of a type say nothing of which this one is.
                        const candidates = errorIndex().get(error.type) ?? [];
                        const definition =
                          candidates.find((candidate) => {
                            const place = candidate.getSourceFile();
                            return (
                              place.fileName === error.source?.file &&
                              place.getLineAndCharacterOfPosition(candidate.getStart(place)).line + 1 ===
                                error.source.line
                            );
                          }) ?? (error.source === undefined && candidates.length === 1 ? candidates[0] : undefined);
                        const id =
                          definition?.initializer &&
                          walk(definition.initializer, scope(definition, env), definition.name?.getText());
                        const defined = graph.definitions.find((candidate) => candidate.id === id);
                        return defined
                          ? {
                              ...error,
                              ...(defined.expected === undefined ? {} : { expected: defined.expected }),
                              ...(defined.location
                                ? { source: { file: defined.location.file, line: defined.location.line } }
                                : {}),
                              id: defined.id,
                            }
                          : error;
                      });
                    }
                    {
                      for (const item of effective) {
                        const prop = item.node;
                        const key = itemKey(item);
                        if (key === undefined) {
                          break;
                        }
                        if (finalProperty(properties, key) !== item) {
                          continue;
                        }
                        if (
                          !(
                            isPropertyAssignment(prop) ||
                            isShorthandPropertyAssignment(prop) ||
                            isMethodDeclaration(prop)
                          )
                        ) {
                          continue;
                        }
                        if (declared.some((entry) => entry.section === key || entry.section.startsWith(`${key}.`))) {
                          continue;
                        }
                        const value = isPropertyAssignment(prop) ? prop.initializer.getText() : prop.getText();
                        declared.push({
                          section: key,
                          name: key,
                          value: value.replace(/\s+/g, " ").slice(0, 160),
                          order: propertyOrder.get(prop)!,
                          suborder: propertyOrder.get(prop)!,
                        });
                      }
                    }
                  }
                }
                declared.sort((a, b) => a.order - b.order || a.suborder - b.suborder);
                {
                  // What the operation and the exposure relate to, by the nodes that they refer to.
                  const related = (section: string) =>
                    declared.flatMap((item) => {
                      const target = item.section === section && item.id ? nodeOf(item.id) : undefined;
                      return target ? [{ item, target }] : [];
                    });
                  const nodeOf = (target: number) => graph.definitions.find((candidate) => candidate.id === target);
                  const sourceOfNode = (target: GraphNode) =>
                    target.location ? { source: { file: target.location.file, line: target.location.line } } : {};
                  if (match.package === "@openknot-ts/behavior" && match.name === "operation") {
                    entry.models = related("models").map(({ item, target }) => ({
                      name: item.name,
                      id: target.id,
                      ...sourceOfNode(target),
                    }));
                  }
                }
                {
                  const sections: NonNullable<GraphNode["sections"]> = [];
                  entry.sections = sections;
                  for (const item of declared) {
                    let section = sections.find((value) => value.name === item.section);
                    if (!section) {
                      section = { name: item.section, entries: [] };
                      sections.push(section);
                    }
                    section.entries.push({
                      name: item.name,
                      ...(item.id ? { id: item.id } : {}),
                      ...(item.value !== undefined ? { value: item.value } : {}),
                      ...(item.source ? { source: item.source } : {}),
                    });
                  }
                }
                return id;
              }
              const target = followCall(node, env);
              if (target) {
                return walk(target.node, target.env, label, providerMember);
              }
              unknown(node);
              return undefined;
            }
            unknown(node);
            return undefined;
          } finally {
            active.delete(node);
            plugSource = previousPlugSource;
          }
        };
        /** Walk the members of a composition call, and name the definitions that they are. */
        const memberIds = (call: Node, env: Environment): number[] => {
          const members = isCallExpression(call) && call.arguments[0] && objectProperties(call.arguments[0], env);
          if (!members) {
            unknown(call);
            return [];
          }
          const ids: number[] = [];
          // What the composition groups: its members, and the compositions that are among them.
          const grouped: number[] = [];
          const names = new Set<string>();
          for (const item of [...members].reverse()) {
            if (isSpreadAssignment(item.node)) {
              unknown(item.node);
              break;
            }
            if (
              !isPropertyAssignment(item.node) &&
              !isShorthandPropertyAssignment(item.node) &&
              !isMethodDeclaration(item.node) &&
              !isGetAccessorDeclaration(item.node) &&
              !isSetAccessorDeclaration(item.node)
            ) {
              continue;
            }
            const key = propertyKey(item.node.name);
            if (key === undefined) {
              unknown(item.node);
              break;
            }
            if (names.has(key)) {
              continue;
            }
            names.add(key);
            if (finalProperty(members, key) !== item) {
              continue;
            }
            const value = propertyValue(item.node, item.env);
            const id = value && walk(value.node, value.env, key);
            if (!value) {
              unknown(item.node);
            } else if (id !== undefined) {
              ids.push(id);
              grouped.push(id);
            } else {
              const inner = compositionCall(value.node, value.env);
              const innerId = inner && composed.get(inner.call)?.get(inner.env);
              if (innerId !== undefined) {
                grouped.push(innerId);
              }
            }
          }
          compositionNode(call, env, grouped);
          return ids;
        };
        /** A composition is a node of its own, which groups the nodes of its members and is not otherwise a part of the graph. */
        const compositionNode = (call: Node, env: Environment, members: number[]): void => {
          const api = composedApi(call);
          if (!api || !allowNew || composed.get(call)?.has(env)) {
            return;
          }
          const id = graph.definitions.length + 1;
          const instances = composed.get(call) ?? new Map<Environment, number>();
          instances.set(env, id);
          composed.set(call, instances);
          const variable = call.parent && isVariableDeclaration(call.parent) ? call.parent.name : undefined;
          graph.definitions.push({
            id,
            ...instanceOf(env),
            kind: "composition",
            composition: api.name,
            names: variable && isIdentifier(variable) ? [variable.text] : [],
            binding: "unknown",
            lifetime: "unknown",
            dependencies: [],
            references: [],
            decorations: [],
            // In the order of the source, and once each, whatever the names that a member has.
            members: [...new Set([...members].reverse())],
            location: location(variable ?? call, true, false, call),
          });
        };
        const collectListedProviders = (input: Node, env: Environment, visited = new Set<Node>()): void => {
          const value = unwrap(input);
          if (visited.has(value)) {
            return;
          }
          visited.add(value);
          if (isArrayLiteralExpression(value)) {
            for (const item of value.elements) {
              collectListedProviders(isSpreadElement(item) ? item.expression : item, env, new Set(visited));
            }
            return;
          }
          if (isIdentifier(value)) {
            const decl = declaration(value);
            const bound = decl && env.get(decl);
            if (bound) {
              return collectListedProviders(bound.node, bound.env, visited);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
              return collectListedProviders(decl.initializer, scope(decl, env), visited);
            }
          }
          if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
            const selected = memberValue(value, env);
            if (selected) {
              return collectListedProviders(selected.node, selected.env, visited);
            }
          }
          if (compositionCall(value, env)) {
            return collectInputs(value, env);
          }
          if (isCallExpression(value)) {
            const target = followCall(value, env);
            if (target) {
              return collectListedProviders(target.node, target.env, visited);
            }
          }
          const id = walk(value, env);
          const definition = graph.definitions.find((entry) => entry.id === id);
          if (definition) {
            recordProvider(definition.id);
            if (["expose", "listener", "scheduler", "topic", "broadcast"].includes(definition.kind)) {
              addInput(definition.id);
            }
          }
        };
        /** Wire lists the enumerable members of each namespace, without descending into member data. */
        function collectProviderNamespaces(input: Node, env: Environment, seen = new Set<Node>()): void {
          const node = unwrap(input);
          if (seen.has(node)) {
            unknown(node);
            return;
          }
          seen.add(node);
          const array = resolveSources(node, env);
          if (array && isArrayLiteralExpression(array.node)) {
            for (const element of array.node.elements) {
              if (isSpreadElement(element)) {
                collectProviderNamespaces(element.expression, array.env, new Set(seen));
              } else {
                collectNamespace(element, array.env);
              }
            }
          } else {
            collectNamespace(node, env);
          }

          function collectNamespace(input: Node, env: Environment): void {
            const members = new Map<string, { value: MemberValue | undefined; at: Node; ignored?: true }>();
            readNamespace(input, env, new Set());
            for (const [name, { value, at, ignored }] of members) {
              if (ignored) {
                continue;
              }
              const imported = value && commonJsObject(value.node, value.env);
              const entry = imported && typeof imported.member === "string" && commonJsMember(imported, at);
              if (entry && (entry.undefinedValue || entry.invalidFlow)) {
                continue;
              }
              const selected = entry ? entry.value : value;
              if (!selected) {
                unknown(at);
                continue;
              }
              if (primitiveValue(unwrap(selected.node), selected.env)) {
                continue;
              }
              const id = walk(selected.node, selected.env, name, true);
              const definition = graph.definitions.find((entry) => entry.id === id);
              if (definition) {
                recordProvider(definition.id);
                if (
                  graph.inputs &&
                  ["expose", "listener", "scheduler", "topic", "broadcast"].includes(definition.kind)
                ) {
                  addInput(definition.id);
                }
              }
            }
            function uncertain(at: Node): void {
              // An unknown spread or key may overwrite every preceding member.
              members.clear();
              unknown(at);
            }
            function readNamespace(input: Node, env: Environment, visited: Set<Node>): void {
              const node = unwrap(input);
              if (visited.has(node)) {
                uncertain(node);
                return;
              }
              visited.add(node);
              const nativeNamespace = nodeCommonJsNamespace(node, env);
              const commonJs = nativeNamespace ? undefined : commonJsObject(node, env);
              const namespace = commonJs && commonJsNamespace(commonJs, node);
              if (commonJs?.member !== undefined && !namespace) {
                const selected = commonJsSelected(commonJs, node);
                if (selected) {
                  readNamespace(selected.node, selected.env, visited);
                } else {
                  uncertain(node);
                }
                return;
              }
              const module =
                !nativeNamespace && (commonJs?.module ?? (isIdentifier(node) ? moduleSymbol(node) : undefined));
              const exports = nativeNamespace
                ? { entries: nativeNamespace, uncertain: false }
                : module && (namespace ?? moduleEntries(module, node, commonJs?.project));
              if (exports) {
                const { entries, uncertain: unresolved } = exports;
                if (unresolved) {
                  uncertain(node);
                }
                for (const { name, value, declaration, enumerable, undefinedValue, invalidFlow } of entries) {
                  if (enumerable !== false) {
                    members.set(name, {
                      value,
                      at: declaration ?? node,
                      ...((undefinedValue || invalidFlow) && { ignored: true }),
                    });
                  }
                }
                return;
              }
              const properties = objectProperties(node, env);
              if (properties) {
                for (const item of properties) {
                  const prop = item.node;
                  if (isSpreadAssignment(prop)) {
                    readNamespace(prop.expression, item.env, new Set(visited));
                  } else {
                    const name = itemKey(item);
                    if (name === undefined) {
                      uncertain(prop);
                    } else {
                      members.set(name, { value: finalPropertyValue(item, name), at: prop });
                    }
                  }
                }
                return;
              }
              if (isIdentifier(node)) {
                const decl = declaration(node);
                const bound = decl && (env.get(decl) ?? destructuredValue(decl, env));
                if (bound) {
                  return readNamespace(bound.node, bound.env, visited);
                }
                if (
                  decl &&
                  isVariableDeclaration(decl) &&
                  decl.initializer &&
                  constantBinding(decl) &&
                  !mutated(decl)
                ) {
                  return readNamespace(decl.initializer, scope(decl, env), visited);
                }
              }
              uncertain(node);
            }
          }
        }

        const collectInputs = (input: Node, env: Environment, visited = new Set<Node>()): void => {
          const value = unwrap(input);
          if (visited.has(value)) {
            unknown(value);
            return;
          }
          visited.add(value);
          if (isArrayLiteralExpression(value)) {
            for (const item of value.elements) {
              collectInputs(isSpreadElement(item) ? item.expression : item, env, new Set(visited));
            }
            return;
          }
          if (isObjectLiteralExpression(value)) {
            const properties = objectProperties(value, env);
            for (const item of properties ?? []) {
              if (!item.captured && !(isPropertyAssignment(item.node) || isShorthandPropertyAssignment(item.node))) {
                continue;
              }
              const key = itemKey(item);
              if (key === undefined || finalProperty(properties!, key) !== item) {
                continue;
              }
              const member = finalPropertyValue(item, key);
              if (member) {
                collectInputs(member.node, member.env, new Set(visited));
              }
            }
            return;
          }
          if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
            const selected = memberValue(value, env);
            if (selected) {
              collectInputs(selected.node, selected.env, visited);
              return;
            }
          }
          const composed = compositionCall(value, env);
          if (composed) {
            for (const id of memberIds(composed.call, composed.env).reverse()) {
              const node = graph.definitions.find((entry) => entry.id === id);
              if (node) {
                recordProvider(id);
              }
              if (node && ["expose", "listener", "scheduler", "topic", "broadcast"].includes(node.kind)) {
                addInput(id);
              }
            }
            return;
          }
          if (isIdentifier(value)) {
            const decl = declaration(value);
            const argument = decl && env.get(decl);
            if (argument) {
              collectInputs(argument.node, argument.env, visited);
              return;
            }
            const destructured = destructuredValue(decl, env);
            if (destructured) {
              collectInputs(destructured.node, destructured.env, visited);
              return;
            }
            if (
              decl &&
              isVariableDeclaration(decl) &&
              decl.initializer &&
              constantBinding(decl) &&
              !mutated(decl) &&
              (isArrayLiteralExpression(unwrap(decl.initializer)) ||
                isObjectLiteralExpression(unwrap(decl.initializer)) ||
                isIdentifier(unwrap(decl.initializer)) ||
                isPropertyAccessExpression(unwrap(decl.initializer)) ||
                isElementAccessExpression(unwrap(decl.initializer)))
            ) {
              collectInputs(decl.initializer, scope(decl, env), visited);
              return;
            }
          }
          if (isCallExpression(value)) {
            const target = followCall(value, env);
            if (target) {
              collectInputs(target.node, target.env, visited);
              return;
            }
          }
          const id = walk(value, env, isPropertyAccessExpression(value) ? value.name.text : undefined);
          const node = graph.definitions.find((entry) => entry.id === id);
          if (id !== undefined && node) {
            recordProvider(id);
          }
          if (
            id !== undefined &&
            node &&
            ["expose", "listener", "scheduler", "topic", "broadcast"].includes(node.kind)
          ) {
            addInput(id);
          } else if (!node) {
            unknown(value);
          }
        };
        const moduleExportValue = (decl: Node | undefined, env: Environment): MemberValue | undefined => {
          if (decl && isExportAssignment(decl) && !decl.isExportEquals) {
            return { node: decl.expression, env };
          }
          if (decl && isBinaryExpression(decl) && decl.operatorToken.kind === SyntaxKind.EqualsToken) {
            return { node: decl.right, env };
          }
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
            return { node: decl.initializer, env: scope(decl, env) };
          }
          return destructuredValue(decl, env);
        };
        type ExportEntry = {
          name: string;
          value: MemberValue | undefined;
          declaration: Node | undefined;
          commonJs?: true;
          enumerable?: boolean;
          undefinedValue?: true;
          invalidFlow?: true;
          origin?: string;
        };
        function commonJsValue(
          owner: ReturnType<typeof projectFor>,
          name: string,
          entry: Parameters<typeof commonJsEntryValue>[1],
        ): ExportEntry {
          const current = commonJsEntryValue(owner, entry);
          const resolved = current && sourceDeclaration(current.anchor, true);
          const mapped = resolved && moduleExportValue(resolved, rootEnv);
          return {
            name,
            value:
              current?.undefinedValue || current?.emittedMarker
                ? undefined
                : current?.captured && current.captured !== unwrap(current.value)
                  ? { node: current.captured, env: rootEnv }
                  : (mapped ?? (current && { node: current.value, env: rootEnv })),
            declaration: resolved ?? entry?.anchor,
            commonJs: true,
            enumerable: entry?.enumerable !== false,
            ...(current?.undefinedValue && { undefinedValue: true }),
            ...(current?.emittedMarker && { invalidFlow: true }),
          };
        }
        function applyCommonJsMutations(
          entries: Map<string, ExportEntry>,
          file: string,
          at: Node,
          member?: string,
        ): boolean {
          const observation = compositionObservation ?? at;
          const context = observation.getSourceFile();
          const identity = commonJsObjectKey(file, member);
          const changed = new Set<string>();
          let escaped = false;
          const apply = (dependency: string, before?: Node) => {
            if (file === dependency && member === undefined) {
              return;
            }
            const owner = projectForFile(dependency);
            const source = owner?.program.getSourceFile(dependency);
            const writes = source && owner && commonJsState(source, owner, before).mutations.get(identity);
            if (!writes || !owner) {
              return;
            }
            if (writes.unknown) {
              escaped = true;
              for (const [name, entry] of entries) {
                entries.set(name, { ...entry, value: undefined, commonJs: true });
              }
            }
            for (const [name, entry] of writes.entries) {
              if (!before && changed.has(name)) {
                entries.set(name, commonJsValue(owner, name, undefined));
              } else if (entry) {
                entries.set(name, commonJsValue(owner, name, entry));
              } else {
                entries.delete(name);
              }
              changed.add(name);
            }
          };
          if (member !== undefined && file !== context.fileName) {
            apply(file);
            changed.clear();
          }
          for (const dependency of reachableModules(projectFor(observation), observation)) {
            if (dependency !== context.fileName && dependency !== file) {
              apply(dependency);
            }
          }
          apply(context.fileName, observation);
          return escaped;
        }
        function namespaceProperties(properties: ObjectProperty[], commonJs = false) {
          const entries = new Map<string, ExportEntry>();
          let uncertain = false;
          for (const property of properties) {
            const { node } = property;
            const name = itemKey(property);
            if (name === undefined) {
              uncertain = true;
              entries.clear();
            } else if (finalProperty(properties, name) === property) {
              entries.set(name, {
                name,
                value: finalPropertyValue(property, name),
                declaration: node,
                ...(commonJs && { commonJs: true }),
              });
            }
          }
          return { entries, uncertain };
        }

        function commonJsNamespace(reference: NonNullable<ReturnType<typeof commonJsObject>>, at: Node) {
          if (reference.member !== "default") {
            return undefined;
          }
          const selected = commonJsSelected(reference, at);
          const properties = selected && objectProperties(selected.node, selected.env);
          if (!properties) {
            return undefined;
          }
          const { entries, uncertain } = namespaceProperties(properties, true);
          const mutated = applyCommonJsMutations(entries, reference.source.fileName, at, reference.member);
          return { entries: [...entries.values()], uncertain: uncertain || mutated };
        }

        function sourceNamespace(input: Node, env: Environment, seen = new Set<Node>()): ExportEntry[] | undefined {
          const node = unwrap(input);
          if (seen.has(node)) {
            return undefined;
          }
          seen.add(node);
          const commonJs = commonJsObject(node, env);
          if (commonJs) {
            return commonJs.member === undefined
              ? moduleEntries(commonJs.module, node, commonJs.project).entries.filter(
                  (entry) => entry.enumerable !== false,
                )
              : commonJsNamespace(commonJs, node)?.entries.filter((entry) => entry.enumerable !== false);
          }
          const module = moduleSymbol(node);
          if (module) {
            const entries = moduleEntries(module, node).entries.filter((entry) => entry.enumerable !== false);
            return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          }
          const properties = objectProperties(node, env);
          if (properties) {
            return [...namespaceProperties(properties).entries.values()];
          }
          if (isIdentifier(node)) {
            const decl = declaration(node);
            const bound = decl && (env.get(decl) ?? destructuredValue(decl, env));
            if (bound) {
              return sourceNamespace(bound.node, bound.env, seen);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
              return sourceNamespace(decl.initializer, scope(decl, env), seen);
            }
          }
          return undefined;
        }

        function invalidFlowEntry(entry: ExportEntry): boolean {
          return !!(
            entry.undefinedValue ||
            entry.invalidFlow ||
            (entry.value && invalidFlowMember(entry.value.node, entry.value.env))
          );
        }

        function primitiveValue(node: Node, env: Environment): boolean {
          return (
            isUndefinedValue(node, env) ||
            isNumericLiteral(node) ||
            isBigIntLiteral(node) ||
            (isPrefixUnaryExpression(node) &&
              (node.operator === SyntaxKind.ExclamationToken ||
                ([SyntaxKind.MinusToken, SyntaxKind.PlusToken, SyntaxKind.TildeToken].includes(node.operator) &&
                  literalValue(node.operand)))) ||
            isStringLiteral(node) ||
            isNoSubstitutionTemplateLiteral(node) ||
            node.kind === SyntaxKind.TrueKeyword ||
            node.kind === SyntaxKind.FalseKeyword ||
            node.kind === SyntaxKind.NullKeyword
          );
        }

        function invalidFlowMember(input: Node, env: Environment, seen = new Set<Node>()): boolean {
          const node = unwrap(input);
          if (seen.has(node)) {
            return false;
          }
          seen.add(node);
          if (primitiveValue(node, env) || isArrayLiteralExpression(node) || isFunctionLikeDeclaration(node)) {
            return true;
          }
          const composition = compositionCall(node, env);
          const group = composition && composedApi(composition.call);
          if (group?.package === "@openknot-ts/behavior" && group.name === "operation") {
            return true;
          }
          if (
            isObjectLiteralExpression(node) &&
            node.properties.every(
              (property) =>
                !isSpreadAssignment(property) &&
                !("name" in property && isComputedPropertyName(property.name)) &&
                !isPrototypeSetter(property),
            )
          ) {
            return true;
          }
          const match = apiCall(node);
          if (match && match.complete && (flow.has(match.name) || behavior.has(match.name) || wire.has(match.name))) {
            return !flowSourceKinds.has(match.name);
          }
          const imported = commonJsObject(node, env);
          if (imported && typeof imported.member === "string") {
            const entry = commonJsMember(imported, node);
            return !!(
              entry &&
              (entry.undefinedValue ||
                entry.invalidFlow ||
                (entry.value && invalidFlowMember(entry.value.node, entry.value.env, seen)))
            );
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            const member = memberValue(node, env);
            return !!member && invalidFlowMember(member.node, member.env, seen);
          }
          if (isIdentifier(node)) {
            const decl = declaration(node);
            if (decl && isFunctionDeclaration(decl)) {
              return true;
            }
            const bound = decl && (env.get(decl) ?? destructuredValue(decl, env));
            if (bound) {
              return invalidFlowMember(bound.node, bound.env, seen);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
              return invalidFlowMember(decl.initializer, scope(decl, env), seen);
            }
          }
          return false;
        }

        function invalidCompositionSource(
          sources: Node,
          env: Environment,
          name: string,
          seen = new Set<Node>(),
          spreadArray = false,
        ): string | undefined {
          if (!isArrayLiteralExpression(sources) || seen.has(sources)) {
            return undefined;
          }
          seen.add(sources);
          for (const item of sources.elements) {
            if (isSpreadElement(item)) {
              const spread = resolveSources(item.expression, env);
              const invalid = spread && invalidCompositionSource(spread.node, spread.env, name, new Set(seen), true);
              if (invalid !== undefined) {
                return invalid;
              }
              const value = !spread && (moduleSource(item.expression, env) ?? unwrap(item.expression));
              if (value && (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value)) && value.text.length) {
                return `${name}() received an invalid source.`;
              }
              if (
                value &&
                (isObjectLiteralExpression(value) ||
                  (!isStringLiteral(value) && !isNoSubstitutionTemplateLiteral(value) && primitiveValue(value, env)))
              ) {
                return `${name}() source spread is not iterable: ${item.expression.getText()}.`;
              }
              continue;
            }
            const namespace = nodeCommonJsNamespace(item, env);
            if (name !== "provideFlow") {
              const invalid = namespace?.find((entry) => entry.invalidFlow || entry.undefinedValue);
              if (invalid) {
                return `${name}() received an invalid export '${invalid.name}'.`;
              }
              continue;
            }
            const direct = moduleSource(item, env) ?? unwrap(item);
            if (direct.kind === SyntaxKind.OmittedExpression) {
              return spreadArray
                ? `${name}() received an invalid source.`
                : `${name}() expects a module namespace from an import loader.`;
            }
            const group = composedApi(direct);
            if (group?.package === "@openknot-ts/behavior" && group.name === "operation") {
              return `${name} does not accept operation composition: ${item.getText()}`;
            }
            const api = apiCall(direct);
            if (
              api?.complete &&
              (flow.has(api.name) || behavior.has(api.name) || wire.has(api.name)) &&
              !flowSourceKinds.has(api.name)
            ) {
              return `${name} does not accept ${api.name}: ${item.getText()}`;
            }
            if (primitiveValue(direct, env) || isArrayLiteralExpression(direct)) {
              return `${name}() received an invalid source.`;
            }
            for (const entry of namespace ?? sourceNamespace(item, env) ?? []) {
              if (invalidFlowEntry(entry)) {
                return `${name}() received an invalid export '${entry.name}'.`;
              }
            }
          }
          return undefined;
        }

        function exportedDeclaration(project: ReturnType<typeof projectFor>, exported: TypeScriptSymbol) {
          const symbol = exported.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(exported) : exported;
          return symbol.valueDeclaration?.resolve() ?? symbol.declarations[0]?.resolve();
        }

        function commonJsNamedEntries(
          ref: NonNullable<ReturnType<typeof commonJsObject>>,
          at: Node,
          seen = new Set<string>(),
        ): ExportEntry[] {
          const { source, project, module } = ref;
          if (seen.has(source.fileName)) {
            return [];
          }
          seen.add(source.fileName);
          const entries = new Map<string, ExportEntry>();
          const raw = commonJsObjectExports(source, project);
          const state = commonJsState(source, project);
          const forwarded = state.forwarded?.file;
          const owner = forwarded && projectForFile(forwarded);
          const target = owner && owner.program.getSourceFile(forwarded);
          const targetModule = target && symbolAt(owner, target);
          let replacement: ExportEntry | undefined;
          if (owner && target && targetModule && isCommonJs(owner, target)) {
            for (const entry of commonJsNamedEntries(
              { source: target, project: owner, module: targetModule },
              at,
              seen,
            )) {
              if (entry.name === "module.exports") {
                replacement = entry;
              } else {
                entries.set(entry.name, entry);
              }
            }
          }
          for (const exported of moduleExports(project, module)) {
            const { name } = exported;
            if (name === "default" || !runtimeExport(project, module, exported)) {
              continue;
            }
            if (commonJsShadowsExport(state, raw, name)) {
              const entry = commonJsMember({ ...ref, member: name, esmNamed: true }, at);
              if (entry) {
                entries.set(name, entry);
              }
            } else {
              const declaration = exportedDeclaration(project, exported);
              const decl = declaration && sourceDeclaration(declaration);
              entries.set(name, { name, declaration, value: moduleExportValue(decl, rootEnv) });
            }
          }
          // Node retains statically detected names even when module.exports is replaced.
          const addRemovedNames = (node: Node): void => {
            if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
              const left = unwrap(node.left);
              if (
                isPropertyAccessExpression(left) &&
                isIdentifier(left.expression) &&
                left.expression.text === "exports"
              ) {
                const name = left.name.text;
                if (state.suppressed.has(name) && !raw.has(name)) {
                  entries.set(name, { name, value: undefined, declaration: source, undefinedValue: true });
                }
              }
            }
            node.forEachChild(addRemovedNames);
          };
          if (state.suppressed.size) {
            source.forEachChild(addRemovedNames);
          }
          const marker = raw.get("__esModule");
          if (marker) {
            entries.set("__esModule", commonJsValue(project, "__esModule", marker));
          } else if (state.suppressed.has("__esModule")) {
            entries.set("__esModule", {
              name: "__esModule",
              value: undefined,
              declaration: source,
              undefinedValue: true,
            });
          }
          entries.set("module.exports", {
            name: "module.exports",
            value: state.replacement ? { node: state.replacement, env: rootEnv } : replacement?.value,
            declaration: source,
            commonJs: true,
            ...((replacement?.invalidFlow || (!state.replacement && !state.uncertain)) && { invalidFlow: true }),
          });
          return [...entries.values()].map((entry) => ({
            ...entry,
            enumerable: true,
            origin: commonJsObjectKey(source.fileName, entry.name),
          }));
        }

        function starBindings(
          module: TypeScriptSymbol,
          project: ReturnType<typeof projectFor>,
          at: Node,
          seen: Set<TypeScriptSymbol>,
        ) {
          const file = symbolSource(module);
          const bindings = new Map<string, ExportEntry | null>();
          for (const statement of file?.statements ?? []) {
            if (
              !isExportDeclaration(statement) ||
              statement.exportClause ||
              !statement.moduleSpecifier ||
              !isStringLiteral(statement.moduleSpecifier) ||
              !runtimeModuleEdge(project, statement)
            ) {
              continue;
            }
            const literal = statement.moduleSpecifier;
            const target = symbolAt(project, literal);
            const runtime = importRuntime(literal.getSourceFile().fileName, literal.text);
            const runtimeOwner = (runtime && projectForFile(runtime)) || project;
            const runtimeFile = runtime && runtimeOwner.program.getSourceFile(runtime);
            const runtimeSymbol = runtimeFile && symbolAt(runtimeOwner, runtimeFile);
            const imported = runtimeSymbol ? runtimeFile : target && symbolSource(target);
            const owner = runtimeSymbol ? runtimeOwner : project;
            const dependency = runtimeSymbol || target;
            if (!dependency || !imported) {
              continue;
            }
            const exports = isCommonJs(owner, imported)
              ? {
                  entries: commonJsNamedEntries({ project: owner, module: dependency, source: imported }, at),
                  ambiguous: undefined,
                }
              : moduleEntries(dependency, at, owner, new Set(seen));
            for (const name of exports.ambiguous ?? []) {
              bindings.set(name, null);
            }
            for (const entry of exports.entries) {
              if (entry.name === "default") {
                continue;
              }
              const first = bindings.get(entry.name);
              if (first === undefined) {
                bindings.set(entry.name, entry);
              } else if (first && first.origin !== entry.origin) {
                // ResolveExport reports an ambiguity for different bindings even when their values are equal.
                bindings.set(entry.name, null);
              }
            }
          }
          return bindings;
        }

        /** The effective runtime exports and their values in declaration order. */
        function moduleEntries(
          module: TypeScriptSymbol,
          at: Node,
          project = projectFor(at),
          seen = new Set<TypeScriptSymbol>(),
        ): { entries: ExportEntry[]; uncertain: boolean | undefined; ambiguous?: string[] } {
          if (seen.has(module)) {
            return { entries: [], uncertain: undefined };
          }
          seen.add(module);
          const moduleFile = symbolSource(module);
          const commonJs =
            moduleFile && isCommonJs(project, moduleFile) ? commonJsState(moduleFile, project) : undefined;
          const raw = commonJs && moduleFile && commonJsObjectExports(moduleFile, project);
          const entries = new Map<string, ExportEntry>();
          for (const [name, entry] of raw || []) {
            entries.set(name, commonJsValue(project, name, entry));
          }
          const stars =
            moduleFile && !moduleFile.isDeclarationFile && !commonJs
              ? starBindings(module, project, at, seen)
              : undefined;
          for (const exported of moduleExports(project, module)) {
            if (
              !runtimeExport(project, module, exported) ||
              commonJsShadowsExport(commonJs, raw || undefined, exported.name)
            ) {
              continue;
            }
            const declaredHere = exported.declarations.some(
              (handle) => handle.resolve()?.getSourceFile() === moduleFile,
            );
            if (!declaredHere && stars?.has(exported.name)) {
              continue;
            }
            const declaration = exportedDeclaration(project, exported);
            const reference = commonJsReference(project, exported, module, source);
            const origin =
              reference?.esmNamed &&
              typeof reference.member === "string" &&
              (!declaration || declaration.getSourceFile() === reference.source)
                ? commonJsObjectKey(reference.source.fileName, reference.member)
                : declaration
                  ? candidateKey(declaration)
                  : commonJsObjectKey(moduleFile?.fileName ?? "", exported.name);
            if (
              typeof reference?.member === "string" &&
              reference.member !== "default" &&
              reference.module !== module
            ) {
              const entry = commonJsMember(reference, at);
              if (entry) {
                entries.set(exported.name, { ...entry, name: exported.name, enumerable: true, origin });
              }
              continue;
            }
            const decl = declaration && sourceDeclaration(declaration);
            entries.set(exported.name, {
              name: exported.name,
              origin,
              value: moduleExportValue(decl, rootEnv),
              declaration,
            });
          }
          for (const [name, entry] of stars ?? []) {
            if (entry && !entries.has(name)) {
              entries.set(name, entry);
            }
          }
          const ambiguous = [...(stars ?? [])].flatMap(([name, entry]) =>
            entry === null && !entries.has(name) ? [name] : [],
          );
          const uncertain =
            commonJs && moduleFile && (applyCommonJsMutations(entries, moduleFile.fileName, at) || commonJs.uncertain);
          return { entries: [...entries.values()], uncertain, ambiguous };
        }

        /** Walk what a module exports as definitions. */
        function walkModule(module: TypeScriptSymbol, at: Node, project = projectFor(at), raw = false): void {
          walkModuleEntries(moduleEntries(module, at, project), at, raw);
        }
        function walkModuleEntries(
          { entries, uncertain }: ReturnType<typeof moduleEntries>,
          at: Node,
          raw: boolean,
        ): void {
          if (uncertain) {
            unknown(at);
          }
          for (const { name, value, declaration, commonJs, enumerable, undefinedValue, invalidFlow } of entries) {
            if (undefinedValue || invalidFlow || (raw && enumerable === false)) {
              continue;
            }
            if (commonJs && value) {
              if (isUndefinedValue(value.node, value.env)) {
                continue;
              }
              walk(value.node, value.env, name);
              if (sourcePolicy?.name === "provideFlow" && graph.inputs) {
                collectInputs(value.node, value.env);
              }
              continue;
            }
            if (value) {
              const id = walk(value.node, value.env, name);
              const entry = graph.definitions.find((node) => node.id === id);
              if (sourcePolicy && entry) {
                recordProvider(entry.id);
              }
              if (
                sourcePolicy?.name === "provideFlow" &&
                graph.inputs &&
                entry &&
                ["expose", "listener", "scheduler", "topic", "broadcast"].includes(entry.kind)
              ) {
                addInput(entry.id);
              }
              if (sourcePolicy && entry && !sourcePolicy.allowed.has(entry.kind)) {
                graph.problems.push(`${sourcePolicy.name} does not accept ${entry.kind}: ${name}`);
              } else if (sourcePolicy && !entry) {
                const group = compositionCall(value.node, value.env);
                const api = group && composedApi(group.call);
                if (group && sourcePolicy.name === "provideFlow" && graph.inputs) {
                  collectInputs(value.node, value.env);
                }
                const valid =
                  sourcePolicy.name === "provideFlow"
                    ? (api?.package === "@openknot-ts/flow" && ["expose", "writer"].includes(api.name)) ||
                      (api?.package === "@openknot-ts/behavior" && api.name === "reader")
                    : api?.package === "@openknot-ts/behavior" && api.name === "operation";
                if (!valid) {
                  unknown(declaration ?? value.node);
                }
              }
            } else if (commonJs) {
              unknown(at);
              if (declaration) {
                unknown(declaration);
              }
            } else if (declaration) {
              unknown(declaration);
            }
          }
        }
        function resolveOverrideValue(input: Node, env: Environment, seen = new Set<Node>()): string | undefined {
          const node = unwrap(input);
          if (seen.has(node)) {
            return undefined;
          }
          seen.add(node);
          if (isIdentifier(node)) {
            const decl = declaration(node);
            const arg = decl && env.get(decl);
            if (arg) {
              return resolveOverrideValue(arg.node, arg.env, seen);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
              return resolveOverrideValue(decl.initializer, scope(decl, env), seen);
            }
            return undefined;
          }
          return literalValue(node) ? node.getText() : undefined;
        }
        function applyOverrides(input: Node, env: Environment, seen = new Set<Node>()): void {
          const node = unwrap(input);
          if (seen.has(node)) {
            unknown(node);
            return;
          }
          seen.add(node);
          if (isIdentifier(node)) {
            const decl = declaration(node);
            const arg = decl && env.get(decl);
            if (arg) {
              return applyOverrides(arg.node, arg.env, seen);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
              return applyOverrides(decl.initializer, scope(decl, env), seen);
            }
          }
          if (isArrayLiteralExpression(node)) {
            for (const item of node.elements) {
              applyOverrides(isSpreadElement(item) ? item.expression : item, env, new Set(seen));
            }
            return;
          }
          let target: { node: Node; env: Environment } | undefined;
          let value: { node: Node; env: Environment } | undefined;
          if (
            isCallExpression(node) &&
            apiCall(node)?.name === "override" &&
            apiCall(node)?.package === "@openknot-ts/wire"
          ) {
            if (node.arguments[0]) {
              target = { node: node.arguments[0], env };
            }
            if (node.arguments[1]) {
              value = { node: node.arguments[1], env };
            }
          } else {
            const props = objectProperties(node, env);
            if (props) {
              const targetProperty = finalProperty(props, "target");
              const valueProperty = finalProperty(props, "value");
              target = targetProperty && finalPropertyValue(targetProperty, "target");
              value = valueProperty && finalPropertyValue(valueProperty, "value");
            }
          }
          const id = target && walk(target.node, target.env);
          const entry = graph.definitions.find((item) => item.id === id);
          if (!entry) {
            unknown(target?.node ?? node);
            return;
          }
          entry.binding = "override";
          const resolved = value && resolveOverrideValue(value.node, value.env);
          if (resolved === undefined) {
            delete entry.overrideValue;
            unknown(value?.node ?? node);
          } else {
            entry.overrideValue = resolved;
          }
        }
        return { describe, memberValue, followCall };

        function describe(): Graph {
          if (relationResults) {
            const visited = new Set<Node>();
            const trace = (input: Node, env: Environment): void => {
              const node = unwrap(input);
              if (visited.has(node)) {
                return;
              }
              visited.add(node);
              const selector = moduleSelector(node);
              if (selector && isCallExpression(node) && node.arguments[0]) {
                if (selector.name === "when") {
                  if (switchValue(node.arguments[0], env) === true) {
                    trace(selector.source, env);
                  }
                  return;
                }
                const start = relationResults.length;
                const previousVisited = new Set(visited);
                trace(selector.source, env);
                const available = relationResults.splice(start);
                visited.clear();
                for (const item of previousVisited) {
                  visited.add(item);
                }
                trace(node.arguments[0], env);
                const selected = relationResults.splice(start);
                if (selector.name === "exclude") {
                  const removed = new Set(selected.map(candidateKey));
                  relationResults.push(...available.filter((entry) => !removed.has(candidateKey(entry))));
                  return;
                }
                const catalogue = new Set(available.map(candidateKey));
                const members = selected.filter((decl) => {
                  const value = isVariableDeclaration(decl) ? decl.initializer : destructuredValue(decl, env)?.node;
                  return value && standaloneRoot(value, new Map())?.kind;
                });
                if (members.every((member) => catalogue.has(candidateKey(member)))) {
                  relationResults.push(...selected);
                }
                return;
              }
              if (isArrayLiteralExpression(node)) {
                for (const item of node.elements) {
                  trace(isSpreadElement(item) ? item.expression : item, env);
                }
                return;
              }
              if (isObjectLiteralExpression(node)) {
                const properties = objectProperties(node, env);
                for (const item of properties ?? []) {
                  if (
                    !item.captured &&
                    !(isPropertyAssignment(item.node) || isShorthandPropertyAssignment(item.node))
                  ) {
                    continue;
                  }
                  const key = itemKey(item);
                  if (key === undefined || finalProperty(properties!, key) !== item) {
                    continue;
                  }
                  const value = finalPropertyValue(item, key);
                  if (value) {
                    if (value.binding) {
                      relationResults.push(value.binding);
                    }
                    trace(value.node, value.env);
                  }
                }
                return;
              }
              const imported = nodeCommonJsNamespace(node, env);
              if (imported) {
                for (const { value } of imported) {
                  if (value) {
                    trace(value.node, value.env);
                  }
                }
                return;
              }
              const raw = commonJsObject(node, env);
              const namespace = raw && commonJsNamespace(raw, node);
              if (raw?.member !== undefined && !namespace) {
                const selected = commonJsSelected(raw, node);
                if (selected) {
                  trace(selected.node, selected.env);
                }
                return;
              }
              const module = raw?.module ?? moduleSymbol(node);
              if (module) {
                const { entries } = namespace ?? moduleEntries(module, node, raw?.project);
                for (const { declaration, value, enumerable } of entries) {
                  if (!value || (raw && enumerable === false)) {
                    continue;
                  }
                  if (declaration) {
                    relationResults.push(declaration);
                  }
                  trace(value.node, value.env);
                }
                return;
              }
              if (isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
                const decl = declaration(node);
                const member = memberValue(node, env);
                if (member) {
                  trace(member.node, member.env);
                  return;
                }
                if (!decl) {
                  return;
                }
                if (isVariableDeclaration(decl) && (!constantBinding(decl) || mutated(decl))) {
                  return;
                }
                relationResults.push(decl);
                const bound = env.get(decl) ?? destructuredValue(decl, env);
                if (bound) {
                  trace(bound.node, bound.env);
                } else if (isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
                  trace(decl.initializer, scope(decl, env));
                }
                return;
              }
              const composition = compositionCall(node, env);
              if (composition && isCallExpression(composition.call) && composition.call.arguments[0]) {
                const properties = objectProperties(composition.call.arguments[0], composition.env);
                if (properties) {
                  for (const item of properties) {
                    if (!(isPropertyAssignment(item.node) || isShorthandPropertyAssignment(item.node))) {
                      continue;
                    }
                    const key = propertyKey(item.node.name);
                    if (key === undefined || finalProperty(properties, key) !== item) {
                      continue;
                    }
                    const value = finalPropertyValue(item, key);
                    if (value) {
                      if (value.binding) {
                        relationResults.push(value.binding);
                      }
                      trace(value.node, value.env);
                    }
                  }
                }
                return;
              }
              const match = apiCall(node);
              if (
                match &&
                ((match.package === "@openknot-ts/flow" && match.name === "provideFlow") ||
                  (match.package === "@openknot-ts/behavior" && match.name === "provideBehavior")) &&
                isCallExpression(match.call)
              ) {
                if (match.call.arguments[0]) {
                  const previous = compositionObservation;
                  compositionObservation = outerCall(env, node);
                  try {
                    trace(match.call.arguments[0], env);
                  } finally {
                    compositionObservation = previous;
                  }
                }
                return;
              }
              if (
                match &&
                match.package === "@openknot-ts/flow" &&
                ["expose", "listener", "scheduler"].includes(match.name) &&
                isCallExpression(match.call)
              ) {
                const options = match.call.arguments[0];
                const properties = options && objectProperties(options, env);
                const handler = properties && finalProperty(properties, "handler");
                const value = handler && finalPropertyValue(handler, "handler");
                if (value) {
                  const decl = value.binding ?? declaration(value.node);
                  if (decl && (!isVariableDeclaration(decl) || (constantBinding(decl) && !mutated(decl)))) {
                    relationResults.push(decl);
                  }
                  trace(value.node, value.env);
                }
                return;
              }
              if (match) {
                return;
              }
              const called = followCall(node, env);
              if (called) {
                trace(called.node, called.env);
              }
            };
            trace(rootNode, rootEnv);
            return graph;
          }
          if (roots) {
            for (const root of roots) {
              const id = walk(root.node, root.env, root.label);
              if (id !== undefined) {
                recordProvider(id);
              }
            }
          } else {
            walk(rootNode, rootEnv, rootLabel);
          }
          if (overrides) {
            allowNew = false;
            const options = objectProperties(overrides, rootEnv);
            if (!options) {
              unknown(overrides);
            } else {
              const item = finalProperty(options, "overrides");
              const value = item && finalPropertyValue(item, "overrides");
              if (value) {
                applyOverrides(value.node, value.env);
              } else if (item) {
                unknown(item.node);
              }
            }
          }
          if (unavailableProviders.size) {
            if (graph.inputs) {
              graph.inputs = graph.inputs.filter((id) => !unavailableProviders.has(id));
            }
            for (const entry of graph.definitions) {
              for (const edge of [...entry.dependencies, ...entry.decorations.flatMap((item) => item.dependencies)]) {
                if (edge.id !== undefined && unavailableProviders.has(edge.id)) {
                  delete edge.id;
                }
              }
              entry.references = entry.references.filter((id) => !unavailableProviders.has(id));
              for (const section of entry.sections ?? []) {
                for (const item of section.entries) {
                  if (item.id !== undefined && unavailableProviders.has(item.id)) {
                    delete item.id;
                  }
                }
              }
            }
            graph.definitions = graph.definitions.filter((entry) => !unavailableProviders.has(entry.id));
          }
          if (inactiveSelectionNodes.size) {
            const definitions = new Map(graph.definitions.map((entry) => [entry.id, entry]));
            // Wire's output adapters supply the port, so a requirement for the port also reaches its listed plug.
            const outputKinds = new Set(["publisher", "reader", "writer", "unit-of-work"]);
            const implementations = new Map<number, number[]>();
            for (const id of providers.available) {
              const entry = definitions.get(id);
              if (entry?.kind === "plug") {
                for (const port of entry.references) {
                  if (!outputKinds.has(definitions.get(port)?.kind ?? "")) {
                    continue;
                  }
                  const ids = implementations.get(port) ?? [];
                  ids.push(id);
                  implementations.set(port, ids);
                }
              }
            }
            const reachable = new Set(
              graph.definitions
                .filter((entry) => !inactiveSelectionNodes.has(entry.id) || providers.roots.has(entry.id))
                .map((entry) => entry.id),
            );
            const queue = [...reachable];
            for (let i = 0; i < queue.length; i++) {
              const entry = definitions.get(queue[i]!);
              if (!entry) {
                continue;
              }
              const edges = [...entry.dependencies, ...entry.decorations.flatMap((item) => item.dependencies)];
              const ids = [
                ...edges.flatMap((edge) => (edge.id === undefined ? [] : [edge.id])),
                ...entry.references,
                ...(implementations.get(entry.id) ?? []),
                ...(entry.sections ?? []).flatMap((section) =>
                  section.entries.flatMap((item) => (item.id === undefined ? [] : [item.id])),
                ),
              ];
              for (const id of ids) {
                if (!reachable.has(id)) {
                  reachable.add(id);
                  queue.push(id);
                }
              }
            }
            // A composition is as active as its members: it is kept when one of them is, and then so is one that it is in.
            for (let grew = true; grew;) {
              grew = false;
              for (const entry of graph.definitions) {
                if (
                  entry.kind === "composition" &&
                  !reachable.has(entry.id) &&
                  entry.members?.some((id) => reachable.has(id))
                ) {
                  reachable.add(entry.id);
                  grew = true;
                }
              }
            }
            graph.definitions = graph.definitions.filter((entry) => reachable.has(entry.id));
          }
          // A composition holds the members that the graph has, and is none when it has none.
          for (let changed = true; changed;) {
            changed = false;
            const present = new Set(graph.definitions.map(({ id }) => id));
            for (const entry of graph.definitions) {
              if (entry.kind === "composition" && entry.members?.some((id) => !present.has(id))) {
                entry.members = entry.members.filter((id) => present.has(id));
                changed = true;
              }
            }
            const kept = graph.definitions.filter((entry) => entry.kind !== "composition" || entry.members?.length);
            if (kept.length !== graph.definitions.length) {
              graph.definitions = kept;
              changed = true;
            }
          }
          const active = new Set(graph.definitions.map(({ id }) => id));
          const inputs = new Set(graph.inputs);
          const entries = graph.definitions
            .filter(({ id }) => providers.roots.has(id) && !inputs.has(id))
            .map((node) => ({ name: nodeName(node), id: node.id }));
          for (const section of graph.composition ?? []) {
            for (const entry of section.entries) {
              if (entry.id !== undefined && !active.has(entry.id)) {
                delete entry.id;
              }
            }
          }
          if (entries.length) {
            (graph.composition ??= []).unshift({ name: "providers", entries });
          }
          return graph;
        }
      };
      const analyze = (...args: Parameters<typeof createAnalysis>): Graph => createAnalysis(...args).describe();
      let standaloneAnalysis: ReturnType<typeof createAnalysis> | undefined;
      const discoveryAnalysis = () => (standaloneAnalysis ??= createAnalysis(source, new Map()));
      const ordinals = new Map<string, number>();
      const apps: { target: Target; key: string }[] = [];
      const standalone = new Map<string, Standalone[]>();
      /** The enclosing declaration that names a start, or the module when nothing does. */
      const startAnchor = (node: Node): string => {
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (isVariableDeclaration(parent) && isIdentifier(parent.name)) {
            return parent.name.text;
          }
          if (isExportAssignment(parent)) {
            return "default";
          }
        }
        return "(module)";
      };
      const add = (
        node: Node,
        name: string,
        kind: TargetKind,
        describe: () => Graph,
        invocation?: { anchor: string; text: string },
        startupBody?: string,
      ) => {
        const loc = location(node);
        const short = relative(root, file).replaceAll("\\", "/");
        // A launch is identified by the declaration that starts it and its order under that declaration.
        const ordinal = invocation ? (ordinals.get(invocation.anchor) ?? 0) + 1 : 0;
        if (invocation) {
          ordinals.set(invocation.anchor, ordinal);
        }
        const target: Target = {
          application: {
            // A declaration's ID is set once its duplicate candidates are gone.
            id: invocation ? `static:${kind}:${short}:${encodeURIComponent(invocation.anchor)}:${ordinal}` : "",
            kind,
            name,
            file: short,
            line: loc.line,
            ...(invocation ? { launch: { file: short, name, ...invocation } } : {}),
          },
          position: node.getStart(),
          ...(startupBody !== undefined
            ? { startupBody, startupSource: sourcePreview(node), startupRange: declarationRange(node, node, node) }
            : {}),
        };
        targets.push(target);
        descriptions.set(target, describe);
        if (invocation) {
          apps.push({ target, key: `${invocation.anchor}\0${invocation.text}` });
        }
      };
      const literalState = (input: Node, seen = new Set<Node>()): { truthy: boolean; nullish: boolean } | undefined => {
        const node = unwrapExpression(input);
        if (seen.has(node)) {
          return undefined;
        }
        seen.add(node);
        if (isIdentifier(node)) {
          const decl = declaration(node);
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            return literalState(decl.initializer, seen);
          }
        }
        if (node.kind === SyntaxKind.NullKeyword) {
          return { truthy: false, nullish: true };
        }
        if (node.kind === SyntaxKind.TrueKeyword || node.kind === SyntaxKind.FalseKeyword) {
          return { truthy: node.kind === SyntaxKind.TrueKeyword, nullish: false };
        }
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
          return { truthy: node.text.length > 0, nullish: false };
        }
        if (isNumericLiteral(node)) {
          return { truthy: Number(node.text.replaceAll("_", "")) !== 0, nullish: false };
        }
        return undefined;
      };
      const switchValue = (
        input: Node,
        env: Environment,
        seen = new Set<Node>(),
      ): string | number | boolean | null | undefined => {
        const node = unwrapExpression(input);
        if (seen.has(node)) {
          return undefined;
        }
        seen.add(node);
        if (isIdentifier(node)) {
          const decl = declaration(node);
          const bound = decl && env.get(decl);
          if (bound) {
            return switchValue(bound.node, bound.env, seen);
          }
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            return switchValue(decl.initializer, env, seen);
          }
        }
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
          return node.text;
        }
        if (isNumericLiteral(node)) {
          return Number(node.text.replaceAll("_", ""));
        }
        if (
          isPrefixUnaryExpression(node) &&
          (node.operator === SyntaxKind.MinusToken || node.operator === SyntaxKind.PlusToken)
        ) {
          const value = switchValue(node.operand, env, seen);
          if (typeof value === "number") {
            return node.operator === SyntaxKind.MinusToken ? -value : value;
          }
        }
        if (node.kind === SyntaxKind.TrueKeyword) {
          return true;
        }
        if (node.kind === SyntaxKind.FalseKeyword) {
          return false;
        }
        if (node.kind === SyntaxKind.NullKeyword) {
          return null;
        }
        return undefined;
      };
      const switchStart = (
        statement: SwitchStatement,
        env: Environment,
        evaluate?: (expression: Node, uncertain: boolean) => void,
      ): number | undefined => {
        const value = switchValue(statement.expression, env);
        let uncertain = value === undefined;
        let fallback = -1;
        for (const [index, clause] of statement.caseBlock.clauses.entries()) {
          if (!isCaseClause(clause)) {
            fallback = index;
            continue;
          }
          evaluate?.(clause.expression, uncertain);
          const candidate = switchValue(clause.expression, env);
          if (candidate === undefined) {
            uncertain = true;
          } else if (value !== undefined && candidate === value) {
            return uncertain ? undefined : index;
          }
        }
        return uncertain ? undefined : fallback;
      };
      const emptyIterable = (input: Node, env: Environment = new Map(), seen = new Set<Node>()): boolean => {
        const value = unwrapExpression(input);
        if (isArrayLiteralExpression(value)) {
          return value.elements.length === 0;
        }
        if (!isIdentifier(value) || seen.has(value)) {
          return false;
        }
        seen.add(value);
        const decl = declaration(value);
        const bound = decl && env.get(decl);
        if (bound) {
          return emptyIterable(bound.node, bound.env, seen);
        }
        if (
          !decl ||
          !isVariableDeclaration(decl) ||
          !decl.initializer ||
          !constantBinding(decl) ||
          !emptyIterable(decl.initializer, env, seen)
        ) {
          return false;
        }
        let changed = false;
        if (decl) {
          const scan = (current: Node): void => {
            if (
              isCallExpression(current) &&
              isPropertyAccessExpression(current.expression) &&
              isIdentifier(current.expression.expression) &&
              declaration(current.expression.expression) === decl &&
              ["push", "unshift", "splice", "fill", "copyWithin"].includes(current.expression.name.text)
            ) {
              changed = true;
            }
            if (
              isBinaryExpression(current) &&
              isElementAccessExpression(current.left) &&
              isIdentifier(current.left.expression) &&
              declaration(current.left.expression) === decl &&
              current.operatorToken.kind === SyntaxKind.EqualsToken
            ) {
              changed = true;
            }
            if (!changed) {
              current.forEachChild(scan);
            }
          };
          scan(decl.getSourceFile());
        }
        return !changed;
      };
      // Only omit a catch when the reachable statements cannot throw. Everything
      // involving evaluation that we cannot prove safe keeps both paths.
      const mayThrow = (statement: Node): boolean => {
        if (isBlock(statement)) {
          for (const child of statement.statements) {
            if (mayThrow(child)) {
              return true;
            }
            if (isReturnStatement(child) || isBreakStatement(child) || isContinueStatement(child)) {
              break;
            }
          }
          return false;
        }
        if (isReturnStatement(statement)) {
          return !!statement.expression && literalState(statement.expression) === undefined;
        }
        if (isVariableStatement(statement)) {
          return statement.declarationList.declarations.some(
            (item) => !isIdentifier(item.name) || (!!item.initializer && literalState(item.initializer) === undefined),
          );
        }
        if (
          isBreakStatement(statement) ||
          isContinueStatement(statement) ||
          statement.kind === SyntaxKind.EmptyStatement
        ) {
          return false;
        }
        if (isIfStatement(statement)) {
          const condition = literalState(statement.expression);
          if (!condition) {
            return true;
          }
          const branch = condition.truthy ? statement.thenStatement : statement.elseStatement;
          return branch ? mayThrow(branch) : false;
        }
        return true;
      };
      const discoverCall = (
        call: Node,
        origin: Node,
        env: Environment,
        stack: Set<Node>,
        route: string,
        issues: Set<string>,
      ): void => {
        const unwrapped = unwrapExpression(call);
        const current =
          isAwaitExpression(unwrapped) || isVoidExpression(unwrapped)
            ? unwrapExpression(unwrapped.expression)
            : unwrapped;
        if (isConditionalExpression(current)) {
          const state = literalState(current.condition);
          if (state?.truthy !== false) {
            discoverCall(current.whenTrue, origin, env, stack, `${route}/then`, issues);
          }
          if (state?.truthy !== true) {
            discoverCall(current.whenFalse, origin, env, stack, `${route}/else`, issues);
          }
          if (!state) {
            issues.add(texts.analysis.wrapperControlFlow);
          }
          return;
        }
        if (isBinaryExpression(current)) {
          const op = current.operatorToken.kind;
          if (
            op === SyntaxKind.AmpersandAmpersandToken ||
            op === SyntaxKind.BarBarToken ||
            op === SyntaxKind.QuestionQuestionToken
          ) {
            const left = unwrapExpression(current.left);
            discoverCall(left, origin, env, stack, `${route}/left`, issues);
            const state = literalState(left);
            const skip =
              (op === SyntaxKind.AmpersandAmpersandToken && state?.truthy === false) ||
              (op === SyntaxKind.BarBarToken && state?.truthy === true) ||
              (op === SyntaxKind.QuestionQuestionToken && state?.nullish === false);
            if (!skip) {
              if (!state) {
                issues.add(texts.analysis.wrapperControlFlow);
              }
              discoverCall(current.right, origin, env, stack, `${route}/right`, issues);
            }
          }
          return;
        }
        if (!isCallExpression(current)) {
          return;
        }
        if (current.questionDotToken && literalState(current.expression)?.nullish === true) {
          return;
        }
        if (current !== origin) {
          current.arguments.forEach((argument, index) => {
            discoverCall(argument, origin, env, stack, `${route}/argument:${index}`, issues);
          });
        }
        let callee: Node = unwrapExpression(current.expression);
        let calleeEnv = env;
        const visitedCallees = new Set<Node>();
        const reassigned = (binding: Node, at: Node): boolean => {
          const fn = binding.parent;
          if (!isFunctionLikeDeclaration(fn) || !fn.body) {
            return false;
          }
          let changed = false;
          const target = (node: Node): void => {
            if (isShorthandPropertyAssignment(node) && declaration(node, true) === binding) {
              changed = true;
            } else if (isIdentifier(node) && declaration(node) === binding) {
              changed = true;
            } else {
              node.forEachChild(target);
            }
          };
          const scan = (node: Node): void => {
            if (changed || node.getStart() >= at.getStart() || isFunctionLikeDeclaration(node)) {
              return;
            }
            if (
              isBinaryExpression(node) &&
              /^(?:=|\+=|-=|\*=|\/=|\?\?=|\|\|=|&&=)$/.test(node.operatorToken.getText())
            ) {
              target(node.left);
            } else if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
              target(node.operand);
            }
            node.forEachChild(scan);
          };
          fn.body.forEachChild(scan);
          return changed;
        };
        while (isIdentifier(callee) && !visitedCallees.has(callee)) {
          visitedCallees.add(callee);
          const target = declaration(callee);
          const argument = target && calleeEnv.get(target);
          if (!argument) {
            break;
          }
          if (target && reassigned(target, current)) {
            return;
          }
          callee = unwrapExpression(argument.node);
          calleeEnv = argument.env;
        }
        const match = openKnotApi(projectFor(callee), callee, origin);
        if (match?.package === "@openknot-ts/wire" && match.name === "runApplication" && current.arguments[0]) {
          const startupEnv = new Map(env);
          add(
            origin,
            isIdentifier(current.arguments[0]) ? current.arguments[0].text : texts.studio.targetKind.app,
            "app",
            () => analyze(current.arguments[0]!, startupEnv, current.arguments[1], undefined, true),
            {
              anchor: startAnchor(origin),
              text: createHash("sha256")
                .update(`${declarationBody(origin, origin)}\n${route}\n${declarationBody(current, current)}`)
                .digest("hex"),
            },
            declarationBody(current, current),
          );
          return;
        }
        let fn =
          isArrowFunction(callee) || isFunctionExpression(callee) || isCallExpression(callee)
            ? callee
            : declaration(callee);
        const aliases = new Set<Node>();
        while (fn && !aliases.has(fn)) {
          aliases.add(fn);
          if (isVariableDeclaration(fn) && fn.initializer && constantBinding(fn)) {
            fn = unwrapExpression(fn.initializer);
          } else if (isPropertyAssignment(fn)) {
            fn = unwrapExpression(fn.initializer);
          } else if (isIdentifier(fn)) {
            const binding = declaration(fn);
            const argument = binding && calleeEnv.get(binding);
            fn = argument ? unwrapExpression(argument.node) : binding;
            if (argument) {
              calleeEnv = argument.env;
            }
          } else if (isCallExpression(fn)) {
            const returned = discoveryAnalysis().followCall(fn, calleeEnv, true);
            if (!returned) {
              break;
            }
            route += `/callee:${declarationBody(fn, fn)}`;
            fn = unwrapExpression(returned.node);
            calleeEnv = returned.env;
          } else {
            break;
          }
        }
        if (
          !fn ||
          !(isArrowFunction(fn) || isFunctionExpression(fn) || isFunctionDeclaration(fn) || isMethodDeclaration(fn)) ||
          !fn.body
        ) {
          return;
        }
        if (fn.asteriskToken) {
          return;
        }
        if (stack.has(fn) || stack.size >= 16) {
          issues.add(texts.analysis.wrapperRecursion);
          return;
        }
        const next = new Map(calleeEnv);
        fn.parameters.forEach((parameter, index) => {
          bindParameter(parameter, current.arguments[index], env, next, discoveryAnalysis().followCall);
        });
        const nested = new Set(stack).add(fn);
        const follow = (expression: Node, suffix: string) =>
          discoverCall(expression, origin, next, nested, `${route}/${suffix}`, issues);
        if (!isBlock(fn.body)) {
          follow(fn.body, "return");
        } else {
          const visitStatement = (statement: Node): boolean => {
            if (isBreakStatement(statement) || isContinueStatement(statement)) {
              return true;
            } else if (isThrowStatement(statement)) {
              follow(statement.expression, declarationBody(statement, statement));
              return true;
            } else if (isReturnStatement(statement) && statement.expression) {
              follow(statement.expression, declarationBody(statement, statement));
              return true;
            } else if (isReturnStatement(statement)) {
              return true;
            } else if (isExpressionStatement(statement)) {
              follow(statement.expression, declarationBody(statement, statement));
              const expression = unwrapExpression(statement.expression);
              if (
                isBinaryExpression(expression) &&
                expression.operatorToken.kind === SyntaxKind.EqualsToken &&
                isIdentifier(expression.left)
              ) {
                const target = declaration(expression.left);
                if (target && next.has(target)) {
                  next.set(target, { node: expression.right, env: new Map(next) });
                }
              } else if (
                isBinaryExpression(expression) &&
                expression.operatorToken.kind === SyntaxKind.EqualsToken &&
                (isPropertyAccessExpression(expression.left) || isElementAccessExpression(expression.left))
              ) {
                let target: Node = expression.left.expression;
                while (isPropertyAccessExpression(target) || isElementAccessExpression(target)) {
                  target = target.expression;
                }
                if (isIdentifier(target)) {
                  const binding = declaration(target);
                  if (binding) {
                    next.delete(binding);
                  }
                }
              } else if (
                isCallExpression(expression) &&
                !openKnotApi(projectFor(expression), expression.expression) &&
                !isObjectKeysRead(projectFor(expression), expression)
              ) {
                const invalidate = (node: Node): void => {
                  if (isIdentifier(node)) {
                    const target = declaration(node);
                    if (target && next.has(target)) {
                      next.delete(target);
                    }
                  } else {
                    node.forEachChild(invalidate);
                  }
                };
                expression.arguments.forEach(invalidate);
                let called = declaration(expression.expression);
                if (called && isVariableDeclaration(called) && called.initializer) {
                  called = unwrapExpression(called.initializer);
                }
                if (called && isFunctionLikeDeclaration(called) && called.body) {
                  invalidate(called.body);
                }
              }
            } else if (isVariableStatement(statement)) {
              for (const variable of statement.declarationList.declarations) {
                if (variable.initializer) {
                  follow(variable.initializer, declarationBody(variable, variable));
                }
              }
            } else if (isBlock(statement)) {
              for (const child of statement.statements) {
                if (visitStatement(child)) {
                  return true;
                }
              }
            } else if (isTryStatement(statement)) {
              const before = new Map(next);
              const completed = visitStatement(statement.tryBlock);
              const catchReachable = !!statement.catchClause && mayThrow(statement.tryBlock);
              if (statement.catchClause && catchReachable) {
                issues.add(texts.analysis.wrapperControlFlow);
                const afterTry = new Map(next);
                next.clear();
                for (const [key, value] of before) {
                  next.set(key, value);
                }
                visitStatement(statement.catchClause.block);
                for (const key of new Set([...before.keys(), ...afterTry.keys(), ...next.keys()])) {
                  if (!afterTry.has(key) || afterTry.get(key) !== next.get(key)) {
                    next.delete(key);
                  }
                }
              }
              const finallyCompleted = statement.finallyBlock ? visitStatement(statement.finallyBlock) : false;
              return finallyCompleted || (completed && !catchReachable);
            } else if (isSwitchStatement(statement)) {
              follow(statement.expression, `${declarationBody(statement, statement)}/condition`);
              const start = switchStart(statement, next, (expression, uncertain) => {
                if (uncertain) {
                  issues.add(texts.analysis.wrapperControlFlow);
                }
                follow(expression, `${declarationBody(expression, expression)}/case`);
              });
              if (start !== undefined) {
                for (const clause of statement.caseBlock.clauses.slice(Math.max(start, 0))) {
                  if (start < 0) {
                    break;
                  }
                  for (const child of clause.statements) {
                    if (visitStatement(child)) {
                      return returnsFromFunction(child);
                    }
                  }
                }
                return false;
              }
              issues.add(texts.analysis.wrapperControlFlow);
              const before = new Map(next);
              const affected = new Set<Node>();
              for (const clause of statement.caseBlock.clauses) {
                next.clear();
                for (const [key, value] of before) {
                  next.set(key, value);
                }
                for (const child of clause.statements) {
                  if (visitStatement(child)) {
                    break;
                  }
                }
                for (const [key, value] of before) {
                  if (next.get(key) !== value) {
                    affected.add(key);
                  }
                }
              }
              next.clear();
              for (const [key, value] of before) {
                if (!affected.has(key)) {
                  next.set(key, value);
                }
              }
            } else if (isIfStatement(statement)) {
              const condition = unwrapExpression(statement.expression);
              follow(condition, `${declarationBody(statement, statement)}/condition`);
              const decl = isIdentifier(condition) ? declaration(condition) : undefined;
              const bound = decl && next.get(decl);
              const state = literalState(bound?.node ?? condition);
              if (state?.truthy === true) {
                return visitStatement(statement.thenStatement);
              }
              if (state?.truthy === false) {
                return statement.elseStatement ? visitStatement(statement.elseStatement) : false;
              }
              issues.add(texts.analysis.wrapperControlFlow);
              const before = new Map(next);
              const thenReturns = visitStatement(statement.thenStatement);
              const afterThen = new Map(next);
              next.clear();
              for (const [key, value] of before) {
                next.set(key, value);
              }
              const elseReturns = statement.elseStatement ? visitStatement(statement.elseStatement) : false;
              for (const key of new Set([...before.keys(), ...afterThen.keys(), ...next.keys()])) {
                const left = thenReturns ? next.get(key) : afterThen.get(key);
                const right = elseReturns ? afterThen.get(key) : next.get(key);
                if (left !== right || !left) {
                  next.delete(key);
                } else {
                  next.set(key, left);
                }
              }
              return thenReturns && elseReturns;
            } else if (isForOfStatement(statement)) {
              follow(statement.expression, `${declarationBody(statement, statement)}/iterable`);
              if (!emptyIterable(statement.expression, next)) {
                issues.add(texts.analysis.wrapperControlFlow);
                visitStatement(statement.statement);
              }
            } else if (isWhileStatement(statement) || isForStatement(statement)) {
              if (isForStatement(statement) && statement.initializer) {
                if (isVariableDeclarationList(statement.initializer)) {
                  for (const variable of statement.initializer.declarations) {
                    if (variable.initializer) {
                      follow(variable.initializer, `${declarationBody(statement, statement)}/initializer`);
                    }
                  }
                } else {
                  follow(statement.initializer, `${declarationBody(statement, statement)}/initializer`);
                }
              }
              const condition = isWhileStatement(statement) ? statement.expression : statement.condition;
              if (condition) {
                follow(condition, `${declarationBody(statement, statement)}/condition`);
              }
              if (!condition || literalState(condition)?.truthy !== false) {
                issues.add(texts.analysis.wrapperControlFlow);
                const before = new Map(next);
                visitStatement(statement.statement);
                if (isForStatement(statement) && statement.incrementor && reachesIncrement(statement.statement)) {
                  follow(statement.incrementor, `${declarationBody(statement, statement)}/increment`);
                }
                for (const [key, value] of before) {
                  if (next.get(key) !== value) {
                    next.delete(key);
                  }
                }
                if (
                  (!condition || literalState(condition)?.truthy === true) &&
                  returnsFromFunction(statement.statement)
                ) {
                  return true;
                }
              }
            } else if (!isVariableStatement(statement)) {
              issues.add(texts.analysis.wrapperControlFlow);
            }
            return false;
          };
          for (const statement of fn.body.statements) {
            if (visitStatement(statement)) {
              break;
            }
          }
        }
      };
      const aliasedValue = (node: Node, env?: Environment) => {
        if (isIdentifier(node)) {
          const decl = declaration(node);
          const bound = decl && env?.get(decl);
          if (bound) {
            return { ...bound, binding: decl };
          }
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            return { node: decl.initializer, env, binding: decl };
          }
        } else if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
          return discoveryAnalysis().memberValue(node, env);
        }
        return undefined;
      };
      const standaloneRoot = (
        input: Node,
        env: Environment,
        seen = new Set<Node>(),
      ): { kind: "flow" | "behavior"; explicit: boolean } | undefined => {
        const node = unwrapExpression(input);
        if (seen.has(node)) {
          return undefined;
        }
        seen.add(node);
        const selected = selectionSource(node);
        if (selected) {
          return standaloneRoot(selected, env, seen);
        }
        const alias = aliasedValue(node, env);
        if (alias) {
          return standaloneRoot(alias.node, alias.env ?? env, seen);
        }
        const match = apiCall(node);
        if (match?.complete && match.package === "@openknot-ts/flow") {
          if (match.name === "provideFlow") {
            return { kind: "flow", explicit: true };
          }
          if (["command", "query", "expose", "listener", "scheduler", "topic", "broadcast"].includes(match.name)) {
            return { kind: "flow", explicit: false };
          }
        }
        if (match?.complete && match.package === "@openknot-ts/behavior") {
          if (match.name === "provideBehavior" || match.name === "standalone") {
            return { kind: "behavior", explicit: true };
          }
          if (match.name === "operation" || match.name === "model") {
            return { kind: "behavior", explicit: false };
          }
        }
        const composed = composedApi(node);
        if (composed?.package === "@openknot-ts/flow" && composed.name === "expose") {
          return { kind: "flow", explicit: false };
        }
        if (composed?.package === "@openknot-ts/behavior" && composed.name === "operation") {
          return { kind: "behavior", explicit: false };
        }
        if (!isCallExpression(node)) {
          return undefined;
        }
        const returned = discoveryAnalysis().followCall(node, env);
        return returned && standaloneRoot(returned.node, returned.env, seen);
      };
      const abrupt = (node: Node): boolean => {
        if (isThrowStatement(node) || isReturnStatement(node) || isBreakStatement(node) || isContinueStatement(node)) {
          return true;
        }
        if (isTryStatement(node)) {
          return (
            (!!node.finallyBlock && abrupt(node.finallyBlock)) ||
            (abrupt(node.tryBlock) && (!node.catchClause || !mayThrow(node.tryBlock) || abrupt(node.catchClause.block)))
          );
        }
        if (isSwitchStatement(node)) {
          const start = switchStart(node, new Map());
          if (start === undefined || start < 0) {
            return false;
          }
          for (const clause of node.caseBlock.clauses.slice(start)) {
            for (const statement of clause.statements) {
              if (abrupt(statement)) {
                return returnsFromFunction(statement);
              }
            }
          }
          return false;
        }
        if (isBlock(node)) {
          return node.statements.some(abrupt);
        }
        if (isIfStatement(node)) {
          const state = literalState(unwrapExpression(node.expression));
          if (state?.truthy === true) {
            return abrupt(node.thenStatement);
          }
          if (state?.truthy === false) {
            return !!node.elseStatement && abrupt(node.elseStatement);
          }
          return !!node.elseStatement && abrupt(node.thenStatement) && abrupt(node.elseStatement);
        }
        return false;
      };
      const reachesIncrement = (node: Node): boolean => {
        if (isContinueStatement(node)) {
          return true;
        }
        if (isBlock(node)) {
          for (const statement of node.statements) {
            if (abrupt(statement)) {
              return reachesIncrement(statement);
            }
          }
          return true;
        }
        if (isTryStatement(node) && node.finallyBlock && abrupt(node.finallyBlock)) {
          return reachesIncrement(node.finallyBlock);
        }
        return !abrupt(node);
      };
      const returnsFromFunction = (node: Node): boolean => {
        if (isReturnStatement(node) || isThrowStatement(node)) {
          return true;
        }
        if (isIfStatement(node)) {
          const state = literalState(unwrapExpression(node.expression));
          if (state?.truthy === true) {
            return returnsFromFunction(node.thenStatement);
          }
          if (state?.truthy === false) {
            return !!node.elseStatement && returnsFromFunction(node.elseStatement);
          }
          return (
            !!node.elseStatement && returnsFromFunction(node.thenStatement) && returnsFromFunction(node.elseStatement)
          );
        }
        if (isBlock(node)) {
          for (const statement of node.statements) {
            if (abrupt(statement)) {
              return returnsFromFunction(statement);
            }
          }
        }
        if (isTryStatement(node)) {
          if (node.finallyBlock && abrupt(node.finallyBlock)) {
            return returnsFromFunction(node.finallyBlock);
          }
          return !node.catchClause && returnsFromFunction(node.tryBlock);
        }
        if (isSwitchStatement(node)) {
          return abrupt(node);
        }
        return false;
      };
      const commonJs = isCommonJs(project, source) ? commonJsState(source, project) : undefined;
      const effectiveExports = commonJs ? commonJsObjectExports(source, project) : undefined;
      const commonJsEntries = [...(effectiveExports ?? [])].flatMap(([name, entry]) => {
        const resolved = commonJsEntryValue(project, entry);
        return resolved ? [{ name, anchor: entry.anchor, origin: resolved.anchor, value: resolved.value }] : [];
      });
      const visit = (node: Node, inFunction = false, uncertain = false): void => {
        if (isCallExpression(node) && node.questionDotToken && literalState(node.expression)?.nullish === true) {
          return;
        }
        if (isSwitchStatement(node)) {
          visit(node.expression, inFunction, uncertain);
          const start = switchStart(node, new Map(), (expression, possible) =>
            visit(expression, inFunction, uncertain || possible),
          );
          if (start !== undefined) {
            if (start >= 0) {
              for (const clause of node.caseBlock.clauses.slice(start)) {
                for (const statement of clause.statements) {
                  visit(statement, inFunction, uncertain);
                  if (abrupt(statement)) {
                    return;
                  }
                }
              }
            }
            return;
          }
          for (const clause of node.caseBlock.clauses) {
            for (const statement of clause.statements) {
              visit(statement, inFunction, true);
              if (abrupt(statement)) {
                break;
              }
            }
          }
          return;
        }
        if (node === source || isBlock(node)) {
          const statements = isBlock(node) ? node.statements : source.statements;
          for (const statement of statements) {
            visit(statement, inFunction, uncertain);
            if (abrupt(statement)) {
              break;
            }
          }
          return;
        }
        if (isTryStatement(node)) {
          visit(node.tryBlock, inFunction, uncertain);
          if (node.catchClause && mayThrow(node.tryBlock)) {
            visit(node.catchClause.block, inFunction, true);
          }
          if (node.finallyBlock) {
            visit(node.finallyBlock, inFunction, uncertain);
          }
          return;
        }
        if (isForStatement(node)) {
          if (node.initializer) {
            visit(node.initializer, inFunction, uncertain);
          }
          if (node.condition) {
            visit(node.condition, inFunction, uncertain);
          }
          const state = node.condition ? literalState(node.condition) : { truthy: true };
          if (state?.truthy !== false) {
            visit(node.statement, inFunction, uncertain || !state);
            if (node.incrementor && reachesIncrement(node.statement)) {
              visit(node.incrementor, inFunction, uncertain || !state);
            }
          }
          return;
        }
        if (isForOfStatement(node)) {
          visit(node.expression, inFunction, uncertain);
          if (emptyIterable(node.expression)) {
            return;
          }
          visit(node.statement, inFunction, true);
          return;
        }
        if (isWhileStatement(node) && literalState(node.expression)?.truthy === false) {
          visit(node.expression, inFunction, uncertain);
          return;
        }
        if (isIfStatement(node)) {
          const condition = unwrapExpression(node.expression);
          const state = literalState(condition);
          if (state) {
            visit(node.expression, inFunction, uncertain);
            const branch = state.truthy ? node.thenStatement : node.elseStatement;
            if (branch) {
              visit(branch, inFunction, uncertain);
            }
            return;
          }
          visit(node.expression, inFunction, uncertain);
          visit(node.thenStatement, inFunction, true);
          if (node.elseStatement) {
            visit(node.elseStatement, inFunction, true);
          }
          return;
        }
        if (isBinaryExpression(node)) {
          const operator = node.operatorToken.kind;
          const left = unwrapExpression(node.left);
          const state = literalState(left);
          const skip =
            (operator === SyntaxKind.AmpersandAmpersandToken && state?.truthy === false) ||
            (operator === SyntaxKind.BarBarToken && state?.truthy === true) ||
            (operator === SyntaxKind.QuestionQuestionToken && state?.nullish === false);
          if (skip) {
            visit(node.left, inFunction);
            return;
          }
        }
        if (isConditionalExpression(node)) {
          const state = literalState(node.condition);
          if (state) {
            visit(node.condition, inFunction);
            visit(state.truthy ? node.whenTrue : node.whenFalse, inFunction);
            return;
          }
        }
        if (isCallExpression(node) && !inFunction) {
          const start = apps.length;
          const issues = new Set<string>();
          if (uncertain) {
            issues.add(texts.analysis.controlFlow);
          }
          discoverCall(node, node, new Map(), new Set(), "", issues);
          for (const { target } of apps.slice(start)) {
            const describe = descriptions.get(target)!;
            descriptions.set(target, () => {
              const graph = describe();
              graph.problems.push(...issues);
              return graph;
            });
          }
        }
        // A module defines what it exports. Flows and Behaviors also stand for what a script declares.
        const bindingName = isBindingElement(node) && node.name && isIdentifier(node.name) ? node.name : undefined;
        const binding = bindingName && node;
        const owner = binding && bindingVariable(binding);
        let bound: { node: Node; env: Environment } | undefined;
        if (
          binding &&
          owner?.initializer &&
          isVariableDeclarationList(owner.parent) &&
          isVariableStatement(owner.parent.parent) &&
          owner.parent.parent.parent === source &&
          constantBinding(binding)
        ) {
          const bindings: Environment = new Map();
          bindParameter(owner, owner.initializer, new Map(), bindings, discoveryAnalysis().followCall);
          bound = bindings.get(binding);
        }
        const commonJsEntry = commonJsEntries.find((entry) => entry.anchor === node);
        const commonJsExport = !!commonJsEntry;
        const topLevel =
          (isVariableDeclaration(node) &&
            node.initializer &&
            isIdentifier(node.name) &&
            isVariableDeclarationList(node.parent) &&
            isVariableStatement(node.parent.parent) &&
            node.parent.parent.parent === source) ||
          (isExportAssignment(node) && !node.isExportEquals && node.parent === source) ||
          !!bound ||
          commonJsExport;
        if ((!inFunction || commonJsExport) && topLevel) {
          const value =
            bound?.node ??
            (isVariableDeclaration(node)
              ? node.initializer!
              : commonJsExport
                ? commonJsEntry!.value
                : (node as ExportAssignment).expression);
          const anchor = bound && bindingName ? bindingName : isVariableDeclaration(node) ? node.name : node;
          const name =
            bound && bindingName
              ? bindingName.text
              : isVariableDeclaration(node)
                ? node.name.getText()
                : commonJsExport
                  ? commonJsEntry!.name
                  : "default";
          const valueEnv = bound?.env ?? new Map();
          const root = standaloneRoot(value, valueEnv);
          if (root) {
            const { kind, explicit } = root;
            if (!fileExports) {
              const module = symbolAt(projectFor(node), source);
              fileExports = { module, exports: module ? moduleExports(projectFor(node), module) : [] };
            }
            const { module, exports } = fileExports;
            const exported = exports.some((item) => {
              if (commonJsShadowsExport(commonJs, effectiveExports, item.name)) {
                return false;
              }
              if (module && !runtimeExport(projectFor(node), module, item)) {
                return false;
              }
              const resolved = item.flags & SymbolFlags.Alias ? projectFor(node).checker.getAliasedSymbol(item) : item;
              return resolved.valueDeclaration?.resolve() === node;
            });
            const hasPublicExports =
              exports.length > 0 || commonJs?.written || source.statements.some(isExportDeclaration);
            let origin = commonJsEntry?.origin ?? node;
            let current = unwrapExpression(value);
            let env: Environment | undefined = valueEnv;
            const seen = new Set<Node>();
            while (!seen.has(current)) {
              seen.add(current);
              const alias = aliasedValue(current, env);
              if (!alias) {
                break;
              }
              origin = alias.binding ?? alias.node;
              current = unwrapExpression(alias.node);
              env = alias.env;
            }
            if (!hasPublicExports || exported || commonJsExport || (explicit && origin.getSourceFile() === source)) {
              const before = targets.length;
              add(anchor, name, kind, () => analyze(value, valueEnv, undefined, name));
              const entries = standalone.get(kind) ?? [];
              const entry = {
                target: targets[before]!,
                kind,
                explicit,
                publicExport: exported || commonJsExport,
                declaration: node,
                origin,
                value: { node: value, env: valueEnv },
                label: name,
                relations: () => {
                  const result: Node[] = [];
                  analyze(value, valueEnv, undefined, undefined, false, undefined, result);
                  return result;
                },
                analyzeGroup: (members: Standalone[]) =>
                  analyze(
                    value,
                    new Map(),
                    undefined,
                    undefined,
                    false,
                    members.map((member) => ({ ...member.value, label: member.label })),
                  ),
              };
              entries.push(entry);
              candidates.push(entry);
              standalone.set(kind, entries);
            }
          }
        }
        const nested = inFunction || isFunctionLikeDeclaration(node);
        node.forEachChild((child) => visit(child, nested, uncertain));
      };
      visit(source);
      fileGroups.push(...standalone.values());
      const counts = new Map<string, number>();
      for (const item of apps) {
        counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
      }
      // Identical starts under one anchor are told apart only by position, so a rescan cannot match them.
      for (const item of apps) {
        if ((counts.get(item.key) ?? 0) > 1) {
          item.target.application.ambiguous = true;
        }
      }
    }
    // Prefer the original public declaration, even when an alias is encountered first.
    const byOrigin = new Map<string, Standalone>();
    for (const entry of candidates) {
      const key = candidateKey(entry.origin);
      const prior = byOrigin.get(key);
      if (
        !prior ||
        (entry.publicExport !== prior.publicExport
          ? entry.publicExport
          : candidateKey(entry.declaration) === key ||
            (candidateKey(prior.declaration) !== key && targetOrder(entry.target, prior.target) < 0))
      ) {
        byOrigin.set(key, entry);
      }
    }
    for (const entry of candidates) {
      const key = candidateKey(entry.origin);
      const canonical = byOrigin.get(key)!;
      byDeclaration.set(key, canonical);
      byDeclaration.set(candidateKey(entry.declaration), canonical);
      if (canonical !== entry) {
        entry.claimed = true;
        targets.splice(targets.indexOf(entry.target), 1);
      }
    }
    for (const entry of byOrigin.values()) {
      for (const decl of entry.relations()) {
        const reached = byDeclaration.get(candidateKey(decl));
        if (reached && reached !== entry && reached.kind === entry.kind && !reached.explicit) {
          reached.claimed = true;
          const index = targets.indexOf(reached.target);
          if (index >= 0) {
            targets.splice(index, 1);
          }
        }
      }
    }
    // A declaration and its export are one candidate, so ordinals count what remains.
    const ordinals = new Map<string, number>();
    for (const entry of candidates) {
      if (!entry.claimed) {
        const { application } = entry.target;
        const key = `${entry.kind}:${application.file}:${encodeURIComponent(application.name)}`;
        const ordinal = (ordinals.get(key) ?? 0) + 1;
        ordinals.set(key, ordinal);
        application.id = `static:${key}:${ordinal}`;
      }
    }
    const group = (entries: Standalone[]) => {
      const explicit = entries.filter((entry) => entry.explicit);
      if (explicit.length) {
        group(entries.filter((entry) => !entry.explicit));
        return;
      }
      if (entries.length < 2) {
        return;
      }
      const first = entries[0]!.target;
      for (const entry of entries.slice(1)) {
        targets.splice(targets.indexOf(entry.target), 1);
      }
      descriptions.set(first, () => entries[0]!.analyzeGroup(entries));
    };
    // Match declared package entry points using source maps or the resolved build directories.
    const packages = new Map<
      string,
      { name: string; exports: Record<string, unknown>; rootDir?: string; outDir?: string }
    >();
    const checkedPackageDirectories = new Set<string>();
    for (const file of files) {
      let dir = dirname(file);
      while (dir === root || dir.startsWith(`${root}/`)) {
        if (!checkedPackageDirectories.has(dir)) {
          checkedPackageDirectories.add(dir);
          const pkg = readManifest(join(dir, "package.json"));
          if (pkg?.exports && (typeof pkg.exports === "object" || typeof pkg.exports === "string")) {
            let build: { rootDir?: string; outDir?: string } = {};
            for (const name of ["tsconfig.build.json", "tsconfig.json"]) {
              const config = join(dir, name);
              if (existsSync(config)) {
                const { rootDir, outDir } = api.parseConfigFile(config).options;
                if (typeof rootDir === "string" && typeof outDir === "string") {
                  build = { rootDir, outDir };
                  break;
                }
              }
            }
            const exports =
              typeof pkg.exports === "string" ||
              Array.isArray(pkg.exports) ||
              !Object.keys(pkg.exports).some((key) => key.startsWith("."))
                ? { ".": pkg.exports }
                : pkg.exports;
            packages.set(dir, {
              name: typeof pkg.name === "string" ? pkg.name : relative(root, dir),
              exports,
              ...build,
            });
          }
        }
        if (dir === root) {
          break;
        }
        dir = dirname(dir);
      }
    }
    const nodeConditions = ["node", "node-addons", "module-sync"];
    const importConditions = new Set([...nodeConditions, "import"]);
    const importTypes = new Set([...importConditions, "types"]);
    const requireConditions = new Set([...nodeConditions, "require"]);
    const requireTypes = new Set([...requireConditions, "types"]);
    const exportPath = (value: unknown, conditions: ReadonlySet<string>): string | null | undefined => {
      if (typeof value === "string" || value === null) {
        return value;
      }
      if (!value || typeof value !== "object") {
        return undefined;
      }
      const entries = Array.isArray(value)
        ? value.map((target) => ["default", target] as const)
        : Object.entries(value);
      for (const [condition, target] of entries) {
        if (condition === "default" || conditions.has(condition)) {
          const resolved = exportPath(target, conditions);
          if (resolved !== undefined) {
            return resolved;
          }
        }
      }
      return undefined;
    };
    /** The workspace source that a fresh map attributes a public entry's exports to. */
    const mappedEntry = (generated: string): string | undefined => {
      if (!/(?:\.d\.[cm]?ts|\.[cm]?js)$/.test(generated)) {
        return undefined;
      }
      const module = readGenerated(generated);
      if (!module?.origin) {
        return undefined;
      }
      const { parsed, origin, declaration } = module;
      for (const statement of parsed.program.body) {
        if (statement.type === "ImportDeclaration") {
          continue;
        }
        if (
          statement.type === "ExportNamedDeclaration" &&
          statement.declaration?.type === "VariableDeclaration" &&
          !statement.specifiers.length
        ) {
          for (const item of statement.declaration.declarations) {
            if (item.id.type !== "Identifier" || !declaration(item.id.name)) {
              return undefined;
            }
          }
        } else if (statement.type !== "ExportNamedDeclaration" && statement.type !== "ExportAllDeclaration") {
          // A re-export is the source module's own: its exports then name what is public.
          return undefined;
        }
      }
      return origin;
    };
    const entryFiles: { dir: string; name: string; file: string }[] = [];
    for (const [dir, pkg] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
      const exports = Object.entries(pkg.exports).sort(([a], [b]) =>
        a === "." ? -1 : b === "." ? 1 : a.localeCompare(b),
      );
      for (const [pattern, value] of exports) {
        if (!pattern.startsWith(".")) {
          continue;
        }
        const imported = exportPath(value, importConditions);
        const importedTypes = exportPath(value, importTypes);
        // Choose the public import branch in declaration order. Its type entry can
        // recover compiled sources when the runtime entry cannot be mapped.
        const paths = new Set(
          (imported === undefined && importedTypes === undefined
            ? [exportPath(value, requireConditions), exportPath(value, requireTypes)]
            : imported === null
              ? []
              : [imported, importedTypes]
          ).filter((path): path is string => typeof path === "string"),
        );
        const entries = new Map<string, string>();
        const patterned = pattern.includes("*");
        for (const path of paths) {
          const absolute = resolve(dir, path);
          if (!patterned) {
            const source = workspaceFiles.has(absolute) ? absolute : mappedEntry(absolute);
            if (source && workspaceFiles.has(source)) {
              entries.set(pattern, source);
              break;
            }
          }
          const emitted = pkg.outDir && relative(resolve(dir, pkg.outDir), absolute);
          const fromBuild = !!(pkg.rootDir && emitted && !emitted.startsWith(".."));
          if (!patterned && !fromBuild) {
            continue;
          }
          const extension = fromBuild ? /(?:\.d\.[cm]?ts|\.[cm]?js|\.jsx)$/.exec(emitted!)?.[0] : undefined;
          const sourceExtension = (extension && sourceExtensions.get(extension)) || /\.[cm]?tsx?$/;
          const template = fromBuild
            ? resolve(dir, pkg.rootDir!, extension ? emitted!.slice(0, -extension.length) : emitted!)
            : absolute;
          const [prefix, suffix, extra] = template.split("*");
          if (prefix === undefined || extra !== undefined || (suffix !== undefined) !== patterned) {
            continue;
          }
          for (const file of files) {
            if (!file.startsWith(prefix) || (fromBuild && !sourceExtension.test(file))) {
              continue;
            }
            const candidate = fromBuild ? file.replace(sourceExtension, "") : file;
            if (
              suffix === undefined
                ? candidate === prefix
                : candidate.endsWith(suffix) && candidate.length > prefix.length + suffix.length
            ) {
              const wildcard =
                suffix === undefined ? "" : candidate.slice(prefix.length, candidate.length - suffix.length);
              const subpath = pattern.replace("*", wildcard);
              if (packageExportKey(pkg.exports, subpath) === pattern && !entries.has(subpath)) {
                entries.set(subpath, file);
              }
            }
          }
          if (!patterned && entries.has(pattern)) {
            break;
          }
        }
        for (const file of entries.values()) {
          entryFiles.push({ dir, name: pkg.name, file });
        }
      }
    }
    /** What a module exports, however it declares it: ESM exports or writes to a CommonJS `exports`. */
    const exportedDeclarations = (project: Project, source: SourceFile): Node[] => {
      const symbol = symbolAt(project, source);
      if (!symbol) {
        return [];
      }
      const commonJs = isCommonJs(project, source) ? commonJsState(source, project) : undefined;
      const written = commonJs && commonJsObjectExports(source, project);
      const commonJsDeclaration = (owner: Project, entry: Parameters<typeof commonJsEntryValue>[1]) => {
        const value = commonJsEntryValue(owner, entry);
        return value && (sourceDeclaration(value.anchor, true) ?? value.anchor);
      };
      const declarations = [...(written?.values() ?? [])].map((entry) => commonJsDeclaration(project, entry));
      for (const exported of moduleExports(project, symbol)) {
        if (commonJsShadowsExport(commonJs, written, exported.name) || !runtimeExport(project, symbol, exported)) {
          continue;
        }
        const reference = commonJsReference(project, exported, symbol, source);
        if (typeof reference?.member === "string" && reference.member !== "default") {
          const entry = commonJsObjectExports(reference.source, reference.project).get(reference.member);
          declarations.push(commonJsDeclaration(reference.project, entry));
        } else {
          const resolved = exported.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(exported) : exported;
          const declaration = resolved.valueDeclaration?.resolve();
          declarations.push(declaration && sourceDeclaration(declaration));
        }
      }
      return declarations.filter((declaration): declaration is Node => declaration !== undefined);
    };
    // A file that several packages reach belongs to the package whose root is deepest.
    const declaring = new Map<string, string>();
    for (const { dir, file } of entryFiles) {
      if (dir.length > (declaring.get(file)?.length ?? -1)) {
        declaring.set(file, dir);
      }
    }
    // An entry lists what it reaches unless an earlier entry of its own package already lists it. Another
    // package's entries never take a member away, so a package keeps its target whichever others re-export it.
    const listed = new Set<Standalone>();
    const listedBy = new Map<string, Set<Standalone>>();
    const absorbed = new Set<Target>();
    for (const { dir, name, file: entryFile } of entryFiles.filter(({ dir, file }) => declaring.get(file) === dir)) {
      const own = listedBy.get(dir) ?? new Set<Standalone>();
      listedBy.set(dir, own);
      const project = projectForFile(entryFile);
      const source = project?.program.getSourceFile(entryFile);
      if (!project || !source) {
        continue;
      }
      const groups = new Map<Standalone["kind"], Standalone[]>();
      for (const exported of exportedDeclarations(project, source)) {
        let decl: Node | undefined = exported;
        const seen = new Set<Node>();
        while (decl && !seen.has(decl)) {
          seen.add(decl);
          const candidate = byDeclaration.get(candidateKey(decl));
          if (candidate && !candidate.claimed && !own.has(candidate)) {
            const members = groups.get(candidate.kind) ?? [];
            if (!members.includes(candidate)) {
              members.push(candidate);
            }
            groups.set(candidate.kind, members);
            break;
          }
          if (
            !isVariableDeclaration(decl) ||
            !decl.initializer ||
            !isIdentifier(unwrapExpression(decl.initializer)) ||
            !isVariableDeclarationList(decl.parent) ||
            !(decl.parent.flags & NodeFlags.Const)
          ) {
            break;
          }
          const owner = projectForFile(decl.getSourceFile().fileName) ?? project;
          let alias = symbolAt(owner, unwrapExpression(decl.initializer));
          if (alias && alias.flags & SymbolFlags.Alias) {
            alias = owner.checker.getAliasedSymbol(alias);
          }
          decl = alias?.valueDeclaration?.resolve();
          if (decl) {
            decl = sourceDeclaration(decl);
          }
        }
      }
      for (const [kind, members] of groups) {
        for (const member of members) {
          listed.add(member);
          own.add(member);
        }
        // Explicit compositions and standalone uses retain their own declaration identity. The loose members
        // around them are the entry's module, labelled by the entry whatever they are named or ordered.
        const loose = members.filter((member) => !member.explicit);
        if (!loose.length) {
          continue;
        }
        const short = relative(root, entryFile).replaceAll("\\", "/");
        const target: Target = {
          application: { id: `static:${kind}:${short}:module`, kind, name, file: short, line: 1 },
        };
        descriptions.set(
          target,
          loose.length < 2 ? descriptions.get(loose[0]!.target)! : () => loose[0]!.analyzeGroup(loose),
        );
        targets.push(target);
        for (const member of loose) {
          absorbed.add(member.target);
        }
      }
    }
    for (const member of listed) {
      member.claimed = true;
    }
    for (const target of absorbed) {
      targets.splice(targets.indexOf(target), 1);
    }
    for (const entries of fileGroups) {
      const open = entries.filter((entry) => !entry.claimed);
      group(open);
      // A self-contained module is identified by its file and kind, never by the members it holds.
      const first = open.find((entry) => !entry.explicit);
      if (first) {
        const { application } = first.target;
        application.id = `static:${first.kind}:${application.file}:module`;
      }
    }
    return await use(targets.sort(targetOrder), describe, importers, inspect);
  } finally {
    snapshot.dispose();
    api.close();
  }
}
