import { Inputs } from "./analysis-inputs.ts";
import {
  aliasTarget,
  bindingIsUnchanged,
  commonJsState,
  commonJsObjectExports,
  commonJsEntryValue,
  commonJsObjectKey,
  commonJsReference,
  commonJsShadowsExport,
  declaredApi,
  indexSymbols,
  indexCallSymbols,
  isReaderName,
  isSameType,
  isObjectKeysRead,
  isCommonJs,
  localObjectAt,
  moduleExports,
  moduleRequireSpecifier,
  openKnotApi,
  reachableModules,
  requiredTypes,
  runtimeExport,
  runtimeModuleEdge,
  runtimeBinding,
  shorthandValue,
  symbolAt,
  typeOfMember,
  unwrapExpression,
  writtenBinding,
} from "./api-symbols.ts";
import {
  declaredExpected,
  errorDefinitions,
  exposureOutput,
  failureTypes,
  functionContract,
  inputFields,
  invariantsKind,
  isOfOutcome,
  listenerEvents,
  modelsOfOutcome,
  operationErrors,
  sourceOf,
  operationChanges,
  operationEvents,
  publisherEvents,
  returnedValues,
} from "./behavior-relations.ts";
import {
  analysisSnapshot,
  commonjsModule,
  isScriptSource,
  moduleSource as symbolSource,
  resolveRuntime,
  runtimeRequire,
} from "./commonjs-snapshot.ts";
import { checkoutFiles, gitText, inCheckout } from "./git.ts";
import {
  compositionApis,
  hookPhases,
  undecorated,
  inputKinds,
  nodeName,
  outputPortKinds,
  targetKinds,
  valueKinds,
} from "./graph.ts";
import type { Binding, ErrorRelation, Field, Graph, GraphNode, Instance, Launch, MemberUse } from "./graph.ts";
import { nodeIdentity } from "./identity.ts";
import {
  dependencyFields,
  dependencyOn,
  inOpenKnotScope,
  packageDirectory,
  readManifest,
  workspaceDependencies,
} from "./manifest.ts";
import { shortPath } from "./short-path.ts";
import { mappedSourceFile, readGeneratedModule } from "./source-map.ts";
import {
  declarationIdentity,
  forEachWriteTarget,
  isPrototypeSetter,
  qualifiedDeclaration,
  singleReturn,
  singleVariableStatement,
  writeTarget,
} from "./syntax.ts";
import { targetIndex } from "./target-index.ts";
import { isTestFile } from "./test-files.ts";
import { texts } from "./texts/index.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
import type { CallExpression, SwitchStatement } from "typescript/unstable/ast";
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
  isClassLikeDeclaration,
  isConditionalExpression,
  isFunctionDeclaration,
  isInterfaceDeclaration,
  isTypeAliasDeclaration,
  isTypeNode,
  isFunctionExpression,
  isFunctionLikeDeclaration,
  isIfStatement,
  isLogicalOperator,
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
  isModuleBlock,
  isNewExpression,
  isNonNullExpression,
  isPropertyAccessExpression,
  isQualifiedName,
  isElementAccessExpression,
  isExpressionStatement,
  isExternalModuleReference,
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isImportEqualsDeclaration,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  isStringLiteral,
  isTemplateExpression,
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
  BindingElement,
  BindingName,
  ExportAssignment,
  Expression as TypeScriptExpression,
  Node,
  SourceFile,
  VariableDeclaration,
} from "typescript/unstable/ast";
import { SignatureKind, SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import { API } from "typescript/unstable/sync";
import type { Project, Symbol as TypeScriptSymbol, Type } from "typescript/unstable/sync";

type Environment = Map<Node, { node: Node; env: Environment }>;
type ObjectProperty = {
  node: Node;
  env: Environment;
  captured?: { key: string; value?: Node };
};
type MemberValue = { node: Node; env: Environment; binding?: Node; key?: string };
/** What discovery finds, in the order a first target is picked: the targets of the picker, and the launches that are the containers of a Flow. */
export const discoveredKinds = [...targetKinds, "app"] as const;
export type DiscoveredKind = (typeof discoveredKinds)[number];
type Application = {
  id: string;
  kind: DiscoveredKind;
  name: string;
  file: string;
  line: number;
  launch?: Launch;
};
export type ContainerMatch = { target: Target; ambiguous?: true };

/** The class encoded in a static target ID. */
export const targetClass = ({ id }: { id: string }) => id.slice("static:".length, id.indexOf(":", "static:".length));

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
  ...inputKinds,
  "publisher",
  "unitOfWork",
  "writer",
  "actorResolver",
]);
const flowSourceKinds = new Set([...inputKinds, "publisher", "reader", "writer", "unit"]);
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
const wire = new Set(["unit", "resource", "hook", "config", "plug", "decorate"]);
/** The kind of the node that a primitive makes, where the graph says it in other words than the primitive's name. */
const kindOf: Record<string, string> = {
  unitOfWork: "unit-of-work",
  decorate: "decoration",
  actorResolver: "unit",
};
/** Whether a call of OpenKnot is a primitive that is a node of a graph: the one place that says which are. */
const makesNode = ({ package: owner, name }: { package: string; name: string }) =>
  (owner === "@openknot-ts/flow" && flow.has(name)) ||
  (owner === "@openknot-ts/behavior" && (behavior.has(name) || name === "error")) ||
  (owner === "@openknot-ts/wire" && wire.has(name));
/**
 * The destructuring that a leaf of a pattern belongs to: the declaration that initializes it, and the element of its
 * outermost pattern that holds the leaf, however deep the patterns are nested.
 */
function bindingRoot(leaf: Node): { variable: VariableDeclaration; element: BindingElement } | undefined {
  let element = leaf;
  while (isBindingElement(element)) {
    const pattern = element.parent;
    if (!isArrayBindingPattern(pattern) && !isObjectBindingPattern(pattern)) {
      return undefined;
    }
    if (!isBindingElement(pattern.parent)) {
      return isVariableDeclaration(pattern.parent) ? { variable: pattern.parent, element } : undefined;
    }
    element = pattern.parent;
  }
  return undefined;
}

const skippedNames = ["node_modules", "dist", "build", "coverage", "test", "tests"];
const isDeclarationFile = (name: string) => /\.d\.[cm]?ts$/.test(name);
const isSourceName = (name: string) => /\.[cm]?tsx?$/.test(name);
const isWorkspaceName = (name: string) => !name.startsWith(".") && name !== "node_modules";
const targetSource = (file: string) =>
  !isDeclarationFile(file) && !file.split(sep).some((part) => skippedNames.includes(part));
const readerSource = (file: string) => targetSource(file) && !isTestFile(file.split(sep));

/** Follow membership upwards once per edge, including parents reached while iterating the set. */
function includeOwners<T>(reached: Set<T>, groups: Iterable<readonly [T, Iterable<T>]>) {
  const owners = new Map<T, T[]>();
  for (const [owner, members] of groups) {
    if (reached.has(owner)) {
      continue;
    }
    for (const member of members) {
      const parents = owners.get(member) ?? [];
      parents.push(owner);
      owners.set(member, parents);
    }
  }
  for (const member of reached) {
    for (const parent of owners.get(member) ?? []) {
      reached.add(parent);
    }
  }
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
 * Only the manifests in the chains of source files are read: a package that holds no source of the target, a template or a
 * fixture of a test is none of them. Paths use their real form up to the checkout boundary.
 */
function involvingOpenKnot(root: string, real: string, ceiling: string, files: string[], manifestFiles: string[]) {
  // One form of path is used for every folder: the real one, in which the folders above the root are, and in which a
  // path of a dependency is resolved. A folder under the root is given as the root is, which may be reached through a
  // link, so it is mapped to the real folder (the root's own folder is the one that is looked up, and not each file).
  const canonical = (path: string) =>
    path === root || path.startsWith(root + sep) ? real + path.slice(root.length) : path;
  const listed = new Set(manifestFiles.map((file) => dirname(canonical(file))));
  const under = (dir: string) => dir === real || dir.startsWith(real + sep);
  // What Git lists is under the folder; what is above it is looked for in the folders of the checkout.
  const hasManifest = (dir: string) => (under(dir) ? listed.has(dir) : existsSync(join(dir, "package.json")));
  const manifests = new Map<string, ReturnType<typeof readManifest>>();
  const visited = new Set<string>();
  for (const file of files) {
    for (let dir = dirname(canonical(file)); !visited.has(dir); dir = dirname(dir)) {
      visited.add(dir);
      const manifest = hasManifest(dir) ? readManifest(join(dir, "package.json")) : undefined;
      if (manifest) {
        manifests.set(dir, manifest);
      }
      if (dir === ceiling) {
        break;
      }
    }
  }
  const dependencies = workspaceDependencies(manifests);
  const declaring = new Set(
    [...manifests].flatMap(([dir, manifest]) =>
      inOpenKnotScope(manifest?.name) ||
      dependencyFields.some((field) =>
        Object.entries(manifest?.[field] ?? {}).some(([key, specifier]) => {
          const dependency = dependencyOn(key, specifier, dir);
          return "name" in dependency && inOpenKnotScope(dependency.name);
        }),
      )
        ? [dir]
        : [],
    ),
  );
  includeOwners(declaring, dependencies);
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
  const targets = files.filter((file) => {
    const { declares, manifested } = stateOf(dirname(canonical(file)));
    return declares || !manifested;
  });
  const workspacePath = (path: string) => root + path.slice(real.length);
  const workspace = new Map(
    [...dependencies].flatMap(([dir, linked]) =>
      under(dir) ? [[workspacePath(dir), new Set([...linked].filter(under).map(workspacePath))] as const] : [],
    ),
  );
  return { targets, dependencies: workspace };
}

/**
 * The source files of a workspace that can involve OpenKnot. In a Git checkout they are the files that Git sees, which
 * are the files of its snapshots, so that a knot names the path of a patch. Elsewhere they are the files below the
 * directory.
 */
export async function sourceFiles(root: string, inputs = new Inputs(root)): Promise<string[]> {
  return (await workspaceSources(root, inputs)).targets;
}

/** The files of the workspace, and the folders that list them: a file that appears in one of them is one more. */
async function workspaceSources(root: string, inputs: Inputs) {
  root = resolve(root);
  const result: string[] = [];
  const manifests: string[] = [];
  async function walk(dir: string): Promise<void> {
    inputs.add(dir);
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && dir !== root) {
        return [];
      }
      throw error;
    });
    for (const entry of entries) {
      if (!isWorkspaceName(entry.name)) {
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile() && entry.name === "package.json") {
        manifests.push(path);
      } else if (entry.isFile() && isScriptSource(entry.name)) {
        result.push(path);
      }
    }
  }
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
      for (let dir = dirname(path); dir.length >= root.length; dir = dirname(dir)) {
        inputs.add(dir);
      }
      // What it ignores is no file of the workspace: a change of it adds and removes files that no folder tells of.
      if (basename(file) === ".gitignore") {
        inputs.add(path);
      }
      if (!file.split("/").every(isWorkspaceName)) {
        continue;
      }
      if (basename(file) === "package.json") {
        manifests.push(path);
        continue;
      }
      if (!isScriptSource(file)) {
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
  } else {
    await walk(root);
  }
  // The scripts and the manifests are read by the analysis, whether or not the compiler opens them.
  for (const file of [...result, ...manifests]) {
    inputs.add(file);
  }
  const packages = new Set([root, ...manifests.map((file) => dirname(file))]);
  /** Whether a file is of the examples of its package, which show how the package is used: in the `examples` folder at its top. */
  const isExample = (file: string) => {
    let folder = dirname(file);
    let inside = folder;
    while (!packages.has(folder)) {
      inside = folder;
      folder = dirname(folder);
    }
    return inside === join(folder, "examples");
  };
  const files = result.filter(isSourceName);
  return {
    files,
    scripts: result.filter((file) => !isExample(file)),
    ...involvingOpenKnot(
      root,
      real,
      ceiling,
      files.filter((file) => targetSource(relative(root, file)) && !isExample(file)),
      manifests,
    ),
  };
}

/** Analyze declarations only. No workspace module is imported or evaluated. */
/** The name that a default export goes by: a declaration file calls it `_default`, CommonJS assigns `exports.default`. */
const exportedAs = (property: string) => (property === "default" ? "_default" : property);

/**
 * A lexical lookup starts at the head of an entity name. Name and label slots are interpreted by their parent, unless
 * the slot also reads a value (`reads`): the shorthand of an object, the local name of an export specifier.
 */
function beginsLookup(identifier: Node, reads: boolean): boolean {
  let head = identifier;
  while (isQualifiedName(head.parent)) {
    if (head.parent.left !== head) {
      return false;
    }
    head = head.parent;
  }
  const parent = head.parent as Node & { name?: Node; propertyName?: Node; label?: Node; qualifier?: Node };
  return (
    reads ||
    (parent.name !== head && parent.propertyName !== head && parent.label !== head && parent.qualifier !== head)
  );
}

/**
 * The export specifier that an identifier is the local name of: the name that it looks up in scope. A re-export from a
 * module names a member of that module, which is no lookup.
 */
function exportedLocal(identifier: Node) {
  const specifier = identifier.parent;
  return isExportSpecifier(specifier) &&
    (specifier.propertyName ?? specifier.name) === identifier &&
    isExportDeclaration(specifier.parent.parent) &&
    !specifier.parent.parent.moduleSpecifier
    ? specifier
    : undefined;
}

/** What the compiler says of the source files of a snapshot while it is open. */
export type SourceInspection = {
  /** The parsed source file of the snapshot at a path, when the snapshot has one. */
  sourceFile(file: string): SourceFile | undefined;
  /**
   * What an identifier is bound to: the declarations that it names; where it names an alias (an import), the
   * declarations that the alias names in the module that it imports (`immediate`), and those that it finally is. The
   * value that a shorthand property takes, and what the local name of an export specifier names, is what its name is
   * bound to. With `checkScope`, compare the binding with lexical lookup before following aliases.
   * `moduleLevel` says whether the read's symbol resolves at its enclosing module level.
   */
  binding(
    identifier: Node,
    checkScope?: boolean,
  ): { declared: Node[]; immediate: Node[]; resolved: Node[]; lexical: boolean; moduleLevel: boolean };
  /**
   * What a module exports as the compiler sees it: for each name, the declarations that it finally is (an alias is
   * followed, and a namespace export is the module that it names). A name that is exported twice is told by the binder of the file, as a conflict.
   */
  exports(file: SourceFile): { names: Map<string, Node[]>; conflicts: string[] };
  /** Whether a declaration is in a source file of the workspace, and not in a package that it uses. */
  inWorkspace(declaration: Node): boolean;
  declarationOrigin(declaration: Node): Node;
  /** Whether workspace source outside the graph refers to the given declaration. */
  hasOutsideUse(spans: readonly { path: string; startOffset: number; endOffset: number }[], graph: Graph): boolean;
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
    containersOf: (target: Target) => ContainerMatch[],
    inputs: Inputs,
    /** Whether the compiler that all of these ask still runs. */
    running: () => boolean,
  ) => T | Promise<T>,
): Promise<T> {
  const inputs = new Inputs(root);
  const sources =
    files === undefined
      ? await workspaceSources(root, inputs)
      : {
          files,
          dependencies: undefined,
          targets: files,
          scripts: files,
        };
  files = [...sources.targets].sort();
  const workspacePaths = [...sources.files].sort();
  const { openFiles, possibleRoots, importers, runtime } = targetIndex(files, inputs);
  let analysis: ReturnType<typeof analysisSnapshot> | undefined;
  const snapshotFor = () =>
    (analysis ??= analysisSnapshot(
      [...new Set([...openFiles, ...readerPaths().filter((file) => !isSourceName(file))])],
      inputs,
      runtime,
    ));
  const projectForFile = (file: string) => snapshotFor().projectForFile(file);
  /** A compiler that nothing has needed yet is started when it is. */
  const running = () => analysis?.running() ?? true;
  const workspaceFiles = new Set(files);
  const workspaceSourcesSet = new Set(workspacePaths);
  const workspaceRoot = resolve(root);
  const packageDirectories = new Map<string, string | undefined>();
  const inWorkspace = (path: string) => path === workspaceRoot || path.startsWith(workspaceRoot + sep);
  /**
   * The package that a file belongs to: the folder of its nearest manifest, and for a file of the workspace that no manifest of it is
   * above, the workspace folder. A file outside the workspace (of a package that the workspace uses) is of the package that it is.
   */
  const packageOf = (file: string) => {
    const directory = packageDirectory(dirname(file), packageDirectories);
    if (directory !== undefined && (inWorkspace(directory) || !inWorkspace(file))) {
      return directory;
    }
    return inWorkspace(file) ? workspaceRoot : dirname(file);
  };
  /** What a target that is of a whole package is called: the name of the package without its scope, or its folder's when it has none. */
  const packageLabel = (directory: string): string => {
    const name = readManifest(join(directory, "package.json"))?.name;
    return typeof name === "string" ? name.replace(/^@[^/]+\//, "") : basename(directory);
  };
  /** The files of the workspace that are of these packages. */
  const filesOf = (packages: ReadonlySet<string>) =>
    [...workspaceFiles].filter((file) => packages.has(packageOf(file)));
  const generatedModules = new Map<string, ReturnType<typeof readGeneratedModule>>();
  const generatedModule = (file: string, code?: string) => {
    if (!generatedModules.has(file)) {
      inputs.add(file);
      const module = readGeneratedModule(file, code);
      if (module?.map) {
        inputs.add(module.map.mapFile);
      }
      generatedModules.set(file, module);
    }
    return generatedModules.get(file);
  };
  let readers: string[] | undefined;
  const readerPaths = () =>
    (readers ??= sources.scripts
      .filter(
        (file) =>
          isScriptSource(file) &&
          readerSource(relative(root, file)) &&
          (isSourceName(file) || !generatedModule(file)?.hasMap),
      )
      .sort());
  // Project-reference redirects already return the source node. For an emitted path use the declaration map,
  // or the unique output path described by the producing compiler project.
  const sourceForOutput = new Map<string, string | undefined>();
  let outputs: Map<string, string | undefined> | undefined;
  const outputIndex = () => {
    if (!outputs) {
      outputs = new Map();
      for (const file of openFiles.filter((path) => !isDeclarationFile(path))) {
        const project = projectForFile(file);
        const options = project?.compilerOptions;
        if (
          !project ||
          !options ||
          options.noEmit ||
          !(options.declaration || options.composite || options.emitDeclarationOnly)
        ) {
          continue;
        }
        const outputDirectory = options.declarationDir ?? options.outDir;
        const rootDir = options.rootDir ?? (options.composite ? dirname(project.configFileName) : undefined);
        const name = outputDirectory ? (rootDir ? relative(rootDir, file) : undefined) : file;
        if (name === undefined || name.startsWith(`..${sep}`)) {
          continue;
        }
        const emitted = name.replace(/\.([cm]?)tsx?$/, (_, mode: string) => `.d.${mode}ts`);
        const path = outputDirectory ? resolve(outputDirectory, emitted) : emitted;
        outputs.set(path, outputs.has(path) ? undefined : file);
      }
    }
    return outputs;
  };
  const outputSource = (file: string) => {
    if (!sourceForOutput.has(file)) {
      const map = generatedModule(file)?.map;
      const source = map && mappedSourceFile(map.mapFile, map.data);
      sourceForOutput.set(file, source ?? outputIndex().get(file));
    }
    return sourceForOutput.get(file);
  };
  const origins = new Map<SourceFile, Map<string, Node[]>>();
  const declarationsIn = (file: SourceFile) => {
    let names = origins.get(file);
    if (!names) {
      names = new Map<string, Node[]>();
      const visit = (node: Node) => {
        if ((node as Node & { name?: Node }).name) {
          const key = declarationIdentity(qualifiedDeclaration(node));
          const entries = names!.get(key) ?? [];
          entries.push(node);
          names!.set(key, entries);
        }
        node.forEachChild(visit);
      };
      visit(file);
      origins.set(file, names);
    }
    return names;
  };
  const resolvesTo = (project: Project, symbol: TypeScriptSymbol, name: string, location: Node) =>
    [SymbolFlags.Type, SymbolFlags.Value, SymbolFlags.Namespace].some(
      (meaning) =>
        !!(symbol.flags & (meaning | SymbolFlags.Alias)) &&
        project.checker.resolveName(name, meaning | SymbolFlags.Alias, location)?.id === symbol.id,
    );
  const bindingOf = (project: Project | undefined, identifier: Node, checkScope = false) => {
    const { parent } = identifier;
    const shorthand = isShorthandPropertyAssignment(parent) && parent.name === identifier ? parent : undefined;
    const local = exportedLocal(identifier);
    const symbol =
      project &&
      (shorthand
        ? shorthandValue(project, shorthand)
        : local
          ? project.checker.getExportSpecifierLocalTargetSymbol(local)
          : symbolAt(project, identifier));
    // getSymbolAtLocation binds the occurrence in its own meaning. Compare that symbol against each
    // independent scope, since a combined lookup can stop at an unrelated value shadowing a type.
    const lexical =
      checkScope &&
      isIdentifier(identifier) &&
      beginsLookup(identifier, shorthand !== undefined || local !== undefined) &&
      (!symbol || (!!project && resolvesTo(project, symbol, identifier.text, identifier)));
    let moduleLevel = false;
    if (lexical && project && symbol) {
      let scope: Node = identifier.getSourceFile();
      for (let parent = identifier.parent; parent; parent = parent.parent) {
        if (isModuleBlock(parent)) {
          scope = parent;
          break;
        }
      }
      moduleLevel = resolvesTo(project, symbol, identifier.text, scope);
    }
    if (!project || !symbol) {
      return { declared: [], immediate: [], resolved: [], lexical, moduleLevel };
    }
    const declarations = (of: typeof symbol | undefined) =>
      of ? of.declarations.flatMap((handle) => handle.resolve() ?? []) : [];
    const alias = symbol.flags & SymbolFlags.Alias;
    return {
      lexical,
      moduleLevel,
      declared: declarations(symbol),
      immediate: alias ? declarations(project.checker.getImmediateAliasedSymbol(symbol)) : [],
      resolved: declarations(alias ? aliasTarget(project, symbol) : symbol),
    };
  };
  // The graph's files are part of its reference scan. Index the other files once for all declaration edits it asks about.
  const outsideReferences = new WeakMap<Graph, ReadonlySet<string> | null>();
  const originKey = (file: string, start: number, end: number) => JSON.stringify([file, start, end]);
  const scanOutsideReferences = (graph: Graph): ReadonlySet<string> | null => {
    const graphFiles = new Set(
      [graph.app, ...graph.definitions].flatMap((node) => (node?.location ? [node.location.file] : [])),
    );
    const candidates: string[] = [];
    for (const file of workspacePaths) {
      if (graphFiles.has(file)) {
        continue;
      }
      try {
        readFileSync(file);
      } catch {
        return null;
      }
      if (!isDeclarationFile(file) || outputSource(file) === undefined) {
        candidates.push(file);
      }
    }
    const references = new Set<string>();
    if (!candidates.length) {
      return references;
    }
    const api = new API();
    try {
      const snapshot = api.updateSnapshot({
        openFiles: [...candidates, ...[...graphFiles].filter((file) => workspaceSourcesSet.has(file))],
      });
      for (const file of candidates) {
        const project = snapshot.getDefaultProjectForFile(file);
        const source = project?.program.getSourceFile(file);
        if (!project || !source) {
          return null;
        }
        indexSymbols(project, source, "all");
        const visit = (node: Node) => {
          if (isIdentifier(node)) {
            const { declared, resolved } = bindingOf(project, node);
            if (!declared.some((declaration) => (declaration as Node & { name?: Node }).name === node)) {
              for (const declaration of resolved) {
                const origin = inspect.declarationOrigin(declaration);
                const sourceFile = origin.getSourceFile();
                if (!workspaceSourcesSet.has(sourceFile.fileName)) {
                  continue;
                }
                const start = origin.getStart(sourceFile);
                if (sourceFile.fileName !== file || node.getStart(source) < start || node.end > origin.end) {
                  references.add(originKey(sourceFile.fileName, start, origin.end));
                }
              }
            }
          }
          node.forEachChild(visit);
        };
        visit(source);
      }
      return references;
    } finally {
      api.close();
    }
  };
  const inspect: SourceInspection = {
    sourceFile: (file) => projectForFile(file)?.program.getSourceFile(file),
    binding(identifier, checkScope) {
      const file = identifier.getSourceFile();
      const project = projectForFile(file.fileName);
      if (project && checkScope) {
        indexSymbols(project, file, "all");
      }
      return bindingOf(project, identifier, checkScope);
    },
    exports(file) {
      const project = projectForFile(file.fileName);
      const symbol = project?.checker.getSymbolAtLocation(file);
      const names = new Map<string, Node[]>();
      for (const exported of project && symbol ? project.checker.getExportsOfModule(symbol) : []) {
        const final = exported.flags & SymbolFlags.Alias ? aliasTarget(project!, exported) : exported;
        names.set(
          exported.name,
          final.declarations.flatMap((handle) => handle.resolve() ?? []),
        );
      }
      return { names, conflicts: project?.program.getBindDiagnostics(file.fileName).map(({ text }) => text) ?? [] };
    },
    inWorkspace(declaration) {
      const file = declaration.getSourceFile().fileName;
      return workspaceSourcesSet.has(file) && (!isDeclarationFile(file) || outputSource(file) === undefined);
    },
    declarationOrigin(declaration) {
      const file = declaration.getSourceFile().fileName;
      if (
        isDeclarationFile(file) &&
        file.startsWith(resolve(root) + sep) &&
        !file.split(sep).includes("node_modules")
      ) {
        const path = outputSource(file);
        const source = path && workspaceSourcesSet.has(path) ? inspect.sourceFile(path) : undefined;
        if (source) {
          const key = declarationIdentity(qualifiedDeclaration(declaration));
          const candidates = declarationsIn(source).get(key);
          if (candidates?.length === 1) {
            return candidates[0]!;
          }
        }
      }
      return declaration;
    },
    hasOutsideUse(spans, graph) {
      let references = outsideReferences.get(graph);
      if (references === undefined) {
        references = scanOutsideReferences(graph);
        outsideReferences.set(graph, references);
      }
      return (
        references === null ||
        spans.some(({ path, startOffset, endOffset }) =>
          references.has(originKey(resolve(root, path), startOffset, endOffset)),
        )
      );
    },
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
  if (!possibleRoots.length) {
    try {
      return await use(
        [],
        () => {
          throw new Error("No static target to describe");
        },
        importers,
        inspect,
        () => [],
        inputs,
        running,
      );
    } finally {
      analysis?.snapshot.dispose();
      analysis?.api.close();
    }
  }
  const { api, snapshot, importRuntime } = snapshotFor();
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
  const readGenerated = (generated: string, code?: string) => {
    const module = generatedModule(generated, code);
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
  const analyses = new Map<Target, () => Analysis>();
  const launchIssues = new Map<Target, Set<string>>();
  /** The graph of each target that was described: the one object that every reader of the snapshot shares. */
  const described = new Map<Target, Graph>();
  const describe = (target: Target): Graph => {
    let graph = described.get(target);
    if (!graph) {
      graph = analyses.get(target)!().describe(target);
      graph.problems.push(...(launchIssues.get(target) ?? []));
      described.set(target, graph);
    }
    return graph;
  };
  type Analysis = {
    describe: (target: Target) => Graph;
    memberValue: (node: Node, env?: Environment) => MemberValue | undefined;
    followCall: (node: Node, env: Environment, synchronous?: boolean) => MemberValue | undefined;
  };
  /** A top-level Flow or Behavior root of a module, which `declaration` declares and `origin` is the declaration of, when it is an alias. */
  type Root = { kind: "flow" | "behavior"; declaration: Node; origin: Node };
  /** A composition, which is a target of its own: `provideFlow` and `provideBehavior` provide the Flow or the Behavior of their package, `standalone` does not. */
  type Composition = Root & { composes: "provide" | "standalone"; target: Target };
  /**
   * A loose primitive, which is a root of its package. `value` is what it is and `env` the bindings that a destructuring makes of it.
   * A root with no bindings of its own shares an environment with the others, so what they share is one node.
   */
  type Loose = Root & {
    composes?: undefined;
    value: Node;
    env: Environment | undefined;
    label: string;
    /** The analysis of the roots of a package, which are `members`. */
    analyzeGroup: (members: Loose[]) => Analysis;
  };
  type Standalone = Composition | Loose;
  /** A value that a module defines at its top level: a constant, a literal member, a default export or a CommonJS export. */
  type ModuleValue = {
    /** What names it in the source. */
    anchor: Node;
    name: string;
    value: Node;
    /** The CommonJS export that it is, with the value that the module finally gives it. */
    commonJsEntry?: { name: string; anchor: Node; origin: Node; value: Node };
  };
  /** A top-level value of a module that is a node of a graph: a primitive, a composition of them, or what a factory returns of either. */
  type Declared = {
    declaration: Node;
    value: Node;
    label: string;
    /** The primitive that the value is, when it is the call of one. */
    api?: { package: string; name: string };
  };
  const declaredCache = new Map<SourceFile, Declared[]>();
  const declaredInProjects = new Map<Project, Declared[]>();
  /** The values of each module, found once for a snapshot. */
  const moduleValueCache = new Map<SourceFile, Map<Node, ModuleValue>>();
  const candidates: Standalone[] = [];
  const candidateKey = (node: Node) => `${node.getSourceFile().fileName}:${node.getStart()}`;
  // The compiler snapshot is shared by the targets. Graph IDs are local to each target.
  const constantOf = (declaration: Node): Node => {
    for (let node: Node | undefined = declaration; node; node = node.parent) {
      if (isVariableDeclaration(node) || isExportAssignment(node)) {
        return node;
      }
    }
    return declaration;
  };
  const readerDeclarations = new WeakMap<TypeScriptSymbol, Node[]>();
  const declarationsOf = (symbol: TypeScriptSymbol | undefined) => {
    if (!symbol) {
      return [];
    }
    let declarations = readerDeclarations.get(symbol);
    if (!declarations) {
      declarations = symbol.declarations.flatMap((handle) => handle.resolve() ?? []);
      readerDeclarations.set(symbol, declarations);
    }
    return declarations;
  };
  const readerBindings = new WeakMap<Node, { constant: Node; key: string; origin?: string }>();
  const readerBinding = (declaration: Node) => {
    let binding = readerBindings.get(declaration);
    if (!binding) {
      const constant = constantOf(declaration);
      const origin = inWorkspace(declaration.getSourceFile().fileName) ? sourceDeclaration(declaration) : undefined;
      binding = { constant, key: candidateKey(constant) };
      if (origin && origin !== declaration) {
        binding.origin = candidateKey(constantOf(origin));
      }
      readerBindings.set(declaration, binding);
    }
    return binding;
  };
  const dependencies =
    sources.dependencies ??
    workspaceDependencies(new Map(files.map(packageOf).map((dir) => [dir, readManifest(join(dir, "package.json"))])));
  const workspacePackages = new Set([...dependencies.keys(), ...files.map(packageOf)]);
  const closures = new Map<string, Set<string>>();
  /** A package and the packages of the workspace that its manifest depends on, to any depth. */
  const closure = (directory: string) => {
    if (!closures.has(directory)) {
      const found = new Set([directory]);
      for (const next of found) {
        for (const dependency of dependencies.get(next) ?? []) {
          found.add(dependency);
        }
      }
      closures.set(directory, found);
    }
    return closures.get(directory)!;
  };
  /** The package that declares a target: of the file that it is in, or the package that it is. */
  const declaringPackage = ({ application }: Target) => packageOf(resolve(root, application.file));
  const packagesOf = (target: Target) => {
    const directory = declaringPackage(target);
    const held = closure(directory);
    const all = new Set(held);
    for (const consumer of workspacePackages) {
      const dependencies = closure(consumer);
      if (
        dependencies.has(directory) &&
        targets.every((other) => {
          const owner = declaringPackage(other);
          return (
            !closure(owner).has(consumer) &&
            (targetClass(other.application) === "package" || held.has(owner) || !dependencies.has(owner))
          );
        })
      ) {
        for (const dependency of dependencies) {
          all.add(dependency);
        }
      }
    }
    return { held, all };
  };
  /**
   * What a change to files is a change to: the files that import them at runtime, and the targets that have a package of one of them,
   * each by what names it: the file that declares it, the manifest of the package that it is, or the folder when that has none.
   */
  const importersOf = (changed: string[]) => {
    const found = importers(changed, (file) => !workspaceFiles.has(file) && existsSync(file));
    const touched = new Set([...found].map(packageOf));
    for (const target of targets) {
      if ([...packagesOf(target).all].some((directory) => touched.has(directory))) {
        found.add(resolve(root, target.application.file));
      }
    }
    return found;
  };
  // Discovery records which calls execute at module initialization and which are conditional.
  const moduleCalls = new WeakMap<Node, Map<CallExpression, boolean>>();
  try {
    for (const file of possibleRoots) {
      const project = projectForFile(file);
      const source = project?.program.getSourceFile(file);
      if (!project || !source) {
        continue;
      }
      const ordinalsBySource = new Map<Node, Map<Node, number>>();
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
            if (isVariableDeclaration(node)) {
              declare(node, [isIdentifier(node.name) ? node.name.text : ""]);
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
          singleVariableStatement(declaration) ?? (isExpressionStatement(node.parent) ? node.parent : undefined);
        const offset = (statement ?? anchor).getStart(src);
        const endOffset = statement ? statement.end : (declaration ?? node).end;
        return {
          endLine: src.getLineAndCharacterOfPosition(endOffset).line + 1,
          offset,
          endOffset,
          // The call of the API that defines the node: what a knot may be wired into is in its arguments.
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
        const owner = projectFor(node);
        const shorthandProperty = shorthand
          ? node
          : isIdentifier(node) && isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? node.parent
            : undefined;
        let symbol = shorthandProperty ? shorthandValue(owner, shorthandProperty) : symbolAt(owner, node);
        if (!symbol) {
          return undefined;
        }
        if (!runtimeBinding(owner, symbol)) {
          return undefined;
        }
        const imported = symbol;
        if (symbol.flags & SymbolFlags.Alias) {
          symbol = aliasTarget(owner, symbol);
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
            ? bindingRoot(decl)?.variable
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
          writtenBinding(projectFor(target), target),
        );
        written.set(decl, !unchanged);
        return unchanged;
      };
      const propertyKey = (name: Node): string | undefined => {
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
        if (isIdentifier(node) && isComputedPropertyName(name)) {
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
      const finalProperty = (properties: ObjectProperty[], key: string) =>
        properties.findLast((item) => {
          const name = itemKey(item);
          return name === undefined || name === key;
        });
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
        resolveMember?: (node: Node, env: Environment) => MemberValue | undefined,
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
            bindParameter(binding, binding.initializer, next, next, resolveCall, resolveMember);
          } else if (position.node) {
            bindParameter(binding, position.node, position.env, next, resolveCall, resolveMember);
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
        while (
          isIdentifier(value) ||
          isCallExpression(value) ||
          (resolveMember && (isPropertyAccessExpression(value) || isElementAccessExpression(value)))
        ) {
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
          if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
            const member = resolveMember!(value, context);
            if (!member) {
              return;
            }
            value = unwrapExpression(member.node);
            context = member.env;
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
      ):
        | { name: string; package: string; named?: string; call: Node; complete: boolean; declared?: true }
        | undefined => {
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
              return { ...declared, call: current, complete: true, declared: true };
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
        return api && compositionApis.get(api.package)?.has(api.name) ? api : undefined;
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
        roots?: Pick<Loose, "declaration" | "value" | "env" | "label">[],
      ): Analysis => {
        const graph: Graph = {
          definitions: [],
          problems: [],
          ...(isApp ? { inputs: [] } : {}),
        };
        // This builder assigns consecutive one-based IDs. Restoring a selection replaces the whole array.
        const definitionAt = (id: number | undefined) => (id === undefined ? undefined : graph.definitions[id - 1]);
        type ProviderSelection = { available: Set<number>; roots: Set<number> };
        const providers: ProviderSelection = { available: new Set(), roots: new Set() };
        const providerCatalogs: ProviderSelection[] = [];
        const unavailableProviders = new Set<number>();
        const inactiveSelectionNodes = new Set<number>();
        let rootsWalked = false;
        /** The nodes of a module whose selection the analysis could not decide. */
        const undecidedNodes = new Set<number>();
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
        /** Everything that the analysis keys by the id of a node, which a selection that is undone must give back as it was. */
        const snapshot = (): (() => void) => {
          const saved = {
            graph: structuredClone(graph),
            seen: new Map([...seen].map(([key, value]) => [key, new Map(value)])),
            composed: new Map([...composed].map(([key, value]) => [key, new Map(value)])),
            inactive: new Set(inactiveSelectionNodes),
            unavailable: new Set(unavailableProviders),
            undecided: new Set(undecidedNodes),
            defaultUow: defaultUowId,
            tagged: new Set(tagged),
            memberOwners: new Map([...memberOwners].map(([key, owners]) => [key, [...owners]])),
            packageNeeds: new Map([...packageNeeds].map(([id, needs]) => [id, [...needs]])),
          };
          return () => {
            Object.assign(graph, saved.graph);
            for (const [current, before] of [
              [seen, saved.seen],
              [composed, saved.composed],
            ] as const) {
              current.clear();
              for (const [key, value] of before) {
                current.set(key, value);
              }
            }
            for (const [current, before] of [
              [tagged, saved.tagged],
              [inactiveSelectionNodes, saved.inactive],
              [unavailableProviders, saved.unavailable],
              [undecidedNodes, saved.undecided],
            ] as const) {
              current.clear();
              for (const id of before) {
                current.add(id);
              }
            }
            memberOwners.clear();
            for (const [key, owners] of saved.memberOwners) {
              memberOwners.set(key, owners);
            }
            packageNeeds.clear();
            for (const [id, needs] of saved.packageNeeds) {
              packageNeeds.set(id, needs);
            }
            defaultUowId = saved.defaultUow;
          };
        };
        // An input can be listed more than once, including both directly and through a composition.
        let inputSources = new Map<number, Set<number>>();
        const addInput = (id: number, source = id): void => {
          recordProvider(id);
          if (graph.inputs) {
            if (!graph.inputs.includes(id)) {
              graph.inputs.push(id);
            }
            const members = inputSources.get(source) ?? new Set<number>();
            members.add(id);
            inputSources.set(source, members);
          }
        };
        const seen = new Map<Node, Map<Environment, number>>();
        type MemberOwner = { id: number; section: string; name: string };
        const memberOwners = new Map<Node, MemberOwner[]>();
        const owners = new Map<Environment, { fn: Node; parent: Environment; closure: Environment; call: Node }>();
        const tagged = new Set<number>();
        /** The contracts that each node requires through what has no node, as the definitions of packages, by their types. */
        const packageNeeds = new Map<number, { project: Project; contracts: readonly Type[] }[]>();
        const mapCaches = new Map<
          Node,
          Map<Environment, Map<string | number | boolean | null | undefined, MemberValue>>
        >();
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
        /** What a function returns, through the constants of its body and the read of a cache that has it. */
        const returnedBy = (fn: Node): Node | undefined => {
          if (!isFunctionLikeDeclaration(fn) || !fn.body) {
            return undefined;
          }
          const last = isBlock(fn.body) ? fn.body.statements.at(-1) : undefined;
          let value: Node | undefined = isBlock(fn.body)
            ? last && isReturnStatement(last)
              ? last.expression
              : undefined
            : fn.body;
          for (const visited = new Set<Node>(); value && !visited.has(value);) {
            visited.add(value);
            value = unwrap(value);
            if (isIdentifier(value)) {
              const decl = declaration(value);
              value = decl && isVariableDeclaration(decl) ? decl.initializer : undefined;
            } else if (
              isBinaryExpression(value) &&
              (value.operatorToken.kind === SyntaxKind.QuestionQuestionToken ||
                value.operatorToken.kind === SyntaxKind.BarBarToken)
            ) {
              value = value.right;
            }
          }
          return value;
        };
        /** The outermost factory call that returns a node, and the environment that the call is in. */
        const returnedFrom = (node: Node, env: Environment) => {
          let made: { call: Node; parent: Environment } | undefined;
          for (let owner = owners.get(env); owner && returnedBy(owner.fn) === (made?.call ?? node);) {
            made = owner;
            owner = owners.get(owner.parent);
          }
          return made && isCallExpression(made.call) ? { call: made.call, parent: made.parent } : undefined;
        };
        type Maker = NonNullable<ReturnType<typeof returnedFrom>>;
        /** What a factory call that returns a node is bound to, when something declares its value. */
        const boundTo = ({ call, parent }: Maker): { bound?: Binding } => {
          const {
            source: _source,
            uri: _uri,
            name: _name,
            declaration,
            ...place
          } = location(isVariableDeclaration(call.parent) ? call.parent.name : call, true, false, call);
          return declaration === undefined ? {} : { bound: { ...place, declaration, ...instanceOf(parent) } };
        };
        /**
         * What a factory call that returns a node makes it as: the constant or the property that the call is the value of, or else
         * the call itself, with the arguments that are read from the source.
         */
        const madeAs = ({ call, parent }: Maker): string => {
          const declared = location(call).name;
          if (declared !== undefined) {
            return declared;
          }
          const given = call.arguments.map((argument) => {
            const value = staticPrimitive(argument, parent);
            const text = value ? JSON.stringify(value.value) : isIdentifier(argument) ? argument.text : "…";
            return text ?? "undefined";
          });
          return `${call.expression.getText()}(${given.join(", ")})`;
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
          // Imports take precedence. Only open other source files if the imports did not supply the default.
          function* modules() {
            for (const statement of observation.getSourceFile().statements) {
              if (isImportDeclaration(statement)) {
                yield statement.moduleSpecifier;
              }
            }
            for (const name of project.program.getSourceFileNames()) {
              const file = project.program.getSourceFile(name);
              if (file) {
                yield file;
              }
            }
          }
          for (const moduleNode of modules()) {
            const module = symbolAt(project, moduleNode);
            if (!module) {
              continue;
            }
            const exported = moduleExports(project, module).find((item) => item.name === "defaultUnitOfWork");
            if (!exported) {
              continue;
            }
            const symbol = exported.flags & SymbolFlags.Alias ? aliasTarget(project, exported) : exported;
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
            if (isFunctionLikeDeclaration(current)) {
              for (let context: Environment | undefined = env; context;) {
                const owner = owners.get(context);
                if (owner?.fn === current) {
                  return context;
                }
                context = owner?.closure;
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
        /** Read each effective binding once, from the last property back to the first possible shadow. */
        function* bindingsOf(properties: ObjectProperty[]) {
          const seen = new Set<string>();
          for (let index = properties.length - 1; index >= 0; index--) {
            const item = properties[index]!;
            const name = itemKey(item);
            if (name === undefined) {
              unknown(item.node);
              break;
            }
            if (!seen.has(name)) {
              seen.add(name);
              yield { item, name, index };
            }
          }
        }
        const destructuredValue = (
          decl: Node | undefined,
          env: Environment,
        ): { node: Node; env: Environment } | undefined => {
          if (!decl || !isBindingElement(decl)) {
            return undefined;
          }
          const variable = bindingRoot(decl)?.variable;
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
          bindParameter(variable, variable.initializer, scope(variable, env), bindings, followCall, memberValue);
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
        const staticPrimitive = (
          input: Node,
          env: Environment,
          visited = new Set<Node>(),
        ): { value: string | number | boolean | null | undefined } | undefined => {
          const node = unwrap(input);
          if (visited.has(node)) {
            return undefined;
          }
          visited.add(node);
          if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
            return { value: node.text };
          }
          if (isNumericLiteral(node)) {
            return { value: Number(node.text) };
          }
          if (node.kind === SyntaxKind.TrueKeyword) {
            return { value: true };
          }
          if (node.kind === SyntaxKind.FalseKeyword) {
            return { value: false };
          }
          if (node.kind === SyntaxKind.NullKeyword) {
            return { value: null };
          }
          if (isPrefixUnaryExpression(node)) {
            const inner = staticPrimitive(node.operand, env, visited);
            if (typeof inner?.value === "number") {
              if (node.operator === SyntaxKind.MinusToken) {
                return { value: -inner.value };
              }
              if (node.operator === SyntaxKind.PlusToken) {
                return { value: +inner.value };
              }
            }
            return undefined;
          }
          if (isTemplateExpression(node)) {
            let text = node.head.text;
            for (const span of node.templateSpans) {
              const part = staticPrimitive(span.expression, env, new Set(visited));
              if (!part) {
                return undefined;
              }
              text += String(part.value) + span.literal.text;
            }
            return { value: text };
          }
          if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
            const left = staticPrimitive(node.left, env, new Set(visited));
            if (!left) {
              return undefined;
            }
            return left.value !== null && left.value !== undefined
              ? left
              : staticPrimitive(node.right, env, new Set(visited));
          }
          if (isIdentifier(node)) {
            if (node.text === "undefined" && !declaration(node)) {
              return { value: undefined };
            }
            const decl = declaration(node);
            const bound = decl && env.get(decl);
            if (bound) {
              return staticPrimitive(bound.node, bound.env, visited);
            }
            if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) && !mutated(decl)) {
              return staticPrimitive(decl.initializer, scope(decl, env), visited);
            }
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            const member = memberValue(node, env);
            if (member) {
              const resolved = staticPrimitive(member.node, member.env, visited);
              if (resolved) {
                return resolved;
              }
            }
            const type = projectFor(node).checker.getTypeAtLocation(node);
            if (type?.isStringLiteralType() || type?.isNumberLiteralType()) {
              return { value: type.value };
            }
          }
          return undefined;
        };
        const mapCacheDecl = (node: Node): VariableDeclaration | undefined => {
          if (!isIdentifier(node)) {
            return undefined;
          }
          const decl = declaration(node);
          if (!decl || !isVariableDeclaration(decl) || !decl.initializer || !constantBinding(decl) || mutated(decl)) {
            return undefined;
          }
          const init = unwrap(decl.initializer);
          return isNewExpression(init) &&
            isIdentifier(init.expression) &&
            init.expression.text === "Map" &&
            !init.arguments?.length &&
            symbolAt(projectFor(init), init.expression)?.declarations.every(
              (handle) => handle.resolve()?.getSourceFile().isDeclarationFile,
            )
            ? decl
            : undefined;
        };
        const mapCall = (input: Node, method: "get" | "set") => {
          const call = unwrap(input);
          if (
            !isCallExpression(call) ||
            !isPropertyAccessExpression(call.expression) ||
            call.expression.name.text !== method
          ) {
            return undefined;
          }
          const cache = mapCacheDecl(unwrap(call.expression.expression));
          return cache ? { cache, call } : undefined;
        };
        const cacheHitReturn = (statement: Node): Node | undefined => {
          if (!isIfStatement(statement) || statement.elseStatement) {
            return undefined;
          }
          const body = isBlock(statement.thenStatement)
            ? statement.thenStatement.statements.length === 1
              ? statement.thenStatement.statements[0]
              : undefined
            : statement.thenStatement;
          if (!body || !isReturnStatement(body) || !body.expression) {
            return undefined;
          }
          const returned = unwrap(body.expression);
          if (!isIdentifier(returned)) {
            return undefined;
          }
          const returnedDecl = declaration(returned);
          if (!returnedDecl) {
            return undefined;
          }
          const cond = unwrap(statement.expression);
          const sameId = (expr: Node) => isIdentifier(expr) && declaration(expr) === returnedDecl;
          const misses = (expr: Node) =>
            (isIdentifier(expr) && expr.text === "undefined" && !declaration(expr)) ||
            (isBinaryExpression(cond) &&
              cond.operatorToken.kind === SyntaxKind.ExclamationEqualsToken &&
              expr.kind === SyntaxKind.NullKeyword);
          if (sameId(cond)) {
            return returnedDecl;
          }
          if (
            isBinaryExpression(cond) &&
            (cond.operatorToken.kind === SyntaxKind.ExclamationEqualsEqualsToken ||
              cond.operatorToken.kind === SyntaxKind.ExclamationEqualsToken)
          ) {
            const left = unwrap(cond.left);
            const right = unwrap(cond.right);
            if ((sameId(left) && misses(right)) || (sameId(right) && misses(left))) {
              return returnedDecl;
            }
          }
          return undefined;
        };
        const factoryDeclaration = (statement: Node) =>
          isFunctionDeclaration(statement) ||
          isInterfaceDeclaration(statement) ||
          isTypeAliasDeclaration(statement) ||
          (isVariableStatement(statement) && !!(statement.declarationList.flags & NodeFlags.Const));
        // A memoized factory is only predictable while it owns its Map. Index writes
        // once per declaration and reject escaped maps and conditional invalidations.
        const cachePlans = new Map<
          Node,
          { resets: CallExpression[]; calls: CallExpression[]; cursor: number } | null
        >();
        const cachePlan = (cache: VariableDeclaration, read: CallExpression, write: CallExpression, fn: Node) => {
          if (cachePlans.has(cache)) {
            return cachePlans.get(cache);
          }
          const file = cache.getSourceFile();
          const name = cache.name.getText();
          const factory = isVariableDeclaration(fn.parent) ? fn.parent : fn;
          const factories = new Set<Node>([factory]);
          const callsFactory = (expression: Node) => {
            const callee = unwrap(expression);
            const binding = isIdentifier(callee) && declaration(callee);
            return binding && factories.has(binding);
          };
          const initializers = moduleCalls.get(file);
          const resets: CallExpression[] = [];
          const calls: CallExpression[] = [];
          let valid =
            !isVariableStatement(cache.parent.parent) ||
            !cache.parent.parent.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword);
          const scan = (node: Node): void => {
            if (!valid || isTypeNode(node)) {
              return;
            }
            if (isIdentifier(node) && node.text === name && node !== cache.name && declaration(node) === cache) {
              const access = node.parent;
              const call = access.parent;
              if (call === read || call === write) {
                return;
              }
              if (
                !isPropertyAccessExpression(access) ||
                access.expression !== node ||
                !isCallExpression(call) ||
                call.expression !== access ||
                !isExpressionStatement(call.parent) ||
                call.parent.parent !== file ||
                !(
                  (access.name.text === "clear" && !call.arguments.length) ||
                  (access.name.text === "delete" && call.arguments.length === 1)
                )
              ) {
                valid = false;
                return;
              }
              resets.push(call);
            }
            if (
              isVariableDeclaration(node) &&
              node.initializer &&
              callsFactory(node.initializer) &&
              constantBinding(node)
            ) {
              factories.add(node);
            }
            if (
              isCallExpression(node) &&
              (initializers ? initializers.has(node) : topLevelObservation(node)) &&
              callsFactory(node.expression)
            ) {
              if (initializers?.get(node)) {
                valid = false;
                return;
              }
              calls.push(node);
            }
            node.forEachChild(scan);
          };
          scan(file);
          const plan = valid ? { resets, calls, cursor: 0 } : null;
          cachePlans.set(cache, plan);
          return plan;
        };
        /** Whether two calls of a function are given the same: the same static values, or the same module declarations. */
        const sameArguments = (...made: { call: Node; parent: Environment }[]): boolean => {
          const [first, second] = made.map(({ call, parent }) =>
            (isCallExpression(call) ? [...call.arguments] : []).map((argument) => {
              const value = staticPrimitive(argument, parent);
              if (value) {
                return value.value;
              }
              const node = unwrap(argument);
              const decl = isIdentifier(node) ? declaration(node) : undefined;
              return decl && !parent.has(decl) && topLevelObservation(decl) ? decl : argument;
            }),
          );
          return first!.length === second!.length && first!.every((value, index) => value === second![index]);
        };
        /** Share a factory result only for a matching read and write of the same cache entry. */
        const memoizedReturn = (
          statements: readonly Node[],
          returned: Node,
          next: Environment,
        ): MemberValue | undefined => {
          const write = statements.at(-1);
          const setSite = write && isExpressionStatement(write) && mapCall(write.expression, "set");
          if (!setSite || setSite.call.arguments.length !== 2) {
            return undefined;
          }
          const result = unwrap(returned);
          const stored = unwrap(setSite.call.arguments[1]!);
          const decl = isIdentifier(result) && declaration(result);
          if (
            !decl ||
            !isVariableDeclaration(decl) ||
            !decl.initializer ||
            !constantBinding(decl) ||
            !isIdentifier(stored) ||
            declaration(stored) !== decl
          ) {
            return undefined;
          }
          let read: Node;
          let createNode: Node;
          if (statements.length === 2) {
            const hit = cacheHitReturn(statements[0]!);
            if (!hit || !isVariableDeclaration(hit) || !hit.initializer || !constantBinding(hit)) {
              return undefined;
            }
            read = hit.initializer;
            createNode = result;
          } else if (statements.length === 1) {
            const init = unwrap(decl.initializer);
            if (
              !isBinaryExpression(init) ||
              (init.operatorToken.kind !== SyntaxKind.QuestionQuestionToken &&
                init.operatorToken.kind !== SyntaxKind.BarBarToken)
            ) {
              return undefined;
            }
            read = init.left;
            createNode = init.right;
          } else {
            return undefined;
          }
          const getSite = mapCall(read, "get");
          if (getSite?.cache !== setSite.cache || getSite.call.arguments.length !== 1) {
            return undefined;
          }
          const key = staticPrimitive(setSite.call.arguments[0]!, next);
          const lookup = staticPrimitive(getSite.call.arguments[0]!, next);
          if (!key || !lookup || key.value !== lookup.value) {
            return undefined;
          }
          const owner = owners.get(next)!;
          const plan = cachePlan(setSite.cache, getSite.call, setSite.call, owner.fn);
          if (!plan) {
            return undefined;
          }
          const observation = outerCall(next, owner.call);
          const file = setSite.cache.getSourceFile();
          if (plan.resets.length && observation.getSourceFile() !== file) {
            return undefined;
          }
          // Inputs can be traversed in any order. Evaluate earlier initializers first,
          // including a call whose result is never itself attached to an input.
          while (plan.cursor < plan.calls.length) {
            const call = plan.calls[plan.cursor]!;
            if (observation.getSourceFile() === file && call.pos >= observation.pos) {
              break;
            }
            plan.cursor++;
            if (!followCall(call, rootEnv)) {
              cachePlans.set(setSite.cache, null);
              return undefined;
            }
          }
          let generation: Node = setSite.cache;
          for (const reset of plan.resets) {
            if (reset.pos >= observation.pos) {
              break;
            }
            if (reset.arguments.length) {
              const deleted = staticPrimitive(reset.arguments[0]!, rootEnv);
              if (!deleted) {
                return undefined;
              }
              if (deleted.value !== key.value) {
                continue;
              }
            }
            generation = reset;
          }
          const cacheScope = scope(setSite.cache, next);
          const byScope = mapCaches.get(generation) ?? new Map();
          mapCaches.set(generation, byScope);
          const entries = byScope.get(cacheScope) ?? new Map();
          byScope.set(cacheScope, entries);
          const existing = entries.get(key.value);
          if (existing) {
            // The calls of one file run in the order of its source. Those of several files run in an order that is not known, so
            // the entry is the same one only when every call that may have made it is given the same.
            const maker = owners.get(existing.env)!;
            const ordered = [observation, outerCall(existing.env, maker.call)].every(
              (call) => call.getSourceFile() === file,
            );
            return ordered || sameArguments(maker, owner) ? existing : undefined;
          }
          const created = { node: createNode, env: next };
          entries.set(key.value, created);
          return created;
        };
        const bindingCalls = new Set<Node>();
        /** What `use` makes of the function that a call to a local function runs, with the arguments bound to its parameters. */
        const withCalled = <T>(
          node: Node,
          env: Environment,
          synchronous: boolean,
          use: (body: Node, env: Environment) => T | undefined,
        ): T | undefined => {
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
                const bound = decl && (closure.get(decl) ?? destructuredValue(decl, closure));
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
            owners.set(next, { fn, parent: env, closure, call: node });
            fn.parameters.forEach((parameter, index) => {
              bindParameter(parameter, node.arguments[index], env, next, followCall, memberValue);
            });
            return use(fn.body, next);
          } finally {
            bindingCalls.delete(node);
          }
        };
        /** The expression a call to a local function returns, with the arguments bound to its parameters. */
        const followCall = (node: Node, env: Environment, synchronous = false): MemberValue | undefined =>
          withCalled(node, env, synchronous, (body, next) => {
            if (!isBlock(body)) {
              return { node: body, env: next };
            }
            const statements = body.statements.filter((statement) => !factoryDeclaration(statement));
            const last = statements.at(-1);
            if (!last || !isReturnStatement(last) || !last.expression) {
              return undefined;
            }
            return statements.length === 1
              ? { node: last.expression, env: next }
              : memoizedReturn(statements.slice(0, -1), last.expression, next);
          });
        const capturedProperties = (input: Node, env: Environment, changesOnly = false) => {
          const snapshot = localObjectAt(projectFor(input), input);
          if (!snapshot || snapshot.uncertain || (changesOnly && !snapshot.changed)) {
            return;
          }
          return [...snapshot.entries]
            .filter(([, entry]) => entry.enumerable !== false)
            .map(([key, entry]): ObjectProperty => ({
              node: entry.anchor,
              env,
              captured: { key, ...(!entry.unreadable && { value: entry.captured ?? entry.value }) },
            }));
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
            if (key === "members") {
              const composed = compositionCall(node.expression, env);
              if (composed && isCallExpression(composed.call) && composed.call.arguments[0]) {
                return objectProperties(composed.call.arguments[0], composed.env, visited);
              }
            }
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
              const expanded = capturedProperties(prop.expression, env, true) ??
                objectProperties(prop.expression, env, new Set(visited)) ?? [{ node: prop, env }];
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
          if (decl && isFunctionDeclaration(decl)) {
            return { node: decl, env: scope(decl, propEnv), binding: decl };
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
        /** Reduce a declared schedule only when every part is known, including aliased durations. */
        const scheduleText = (item: ObjectProperty) => {
          const value = finalPropertyValue(item, "schedule");
          const schedule = value && objectProperties(value.node, value.env);
          if (!schedule || schedule.some((part) => itemKey(part) === undefined)) {
            return;
          }
          const read = (properties: ObjectProperty[], key: string) => {
            const property = finalProperty(properties, key);
            const binding = property && finalPropertyValue(property, key);
            return binding && staticPrimitive(binding.node, binding.env)?.value;
          };
          const every = finalProperty(schedule, "every");
          if (!every) {
            const cron = read(schedule, "cron");
            const zone = read(schedule, "timeZone");
            return typeof cron === "string" && typeof zone === "string" ? `${cron} (${zone})` : undefined;
          }
          const duration = isShorthandPropertyAssignment(every.node)
            ? { node: every.node.name, env: every.env }
            : finalPropertyValue(every, "every");
          const fields =
            duration &&
            (capturedProperties(duration.node, duration.env) ?? objectProperties(duration.node, duration.env));
          if (!fields || fields.some((part) => itemKey(part) === undefined)) {
            return;
          }
          const parts: string[] = [];
          for (const unit of ["days", "hours", "minutes", "seconds", "milliseconds"] as const) {
            if (!finalProperty(fields, unit)) {
              continue;
            }
            const count = read(fields, unit);
            if (typeof count !== "number") {
              return;
            }
            if (count) {
              parts.push(texts.graph.duration[unit](count));
            }
          }
          return parts.length ? texts.graph.every(parts.join(" ")) : undefined;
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
        /** The call that an expression evaluates to, through bindings and arguments, and what `accept` says that the call is of. */
        const callOf = <T>(
          input: Node,
          env: Environment,
          accept: (call: CallExpression) => T | undefined,
          visited = new Set<Node>(),
        ): { call: CallExpression; env: Environment; api: T } | undefined => {
          const node = unwrap(input);
          if (visited.has(node)) {
            return undefined;
          }
          visited.add(node);
          if (isCallExpression(node)) {
            const api = accept(node);
            if (api) {
              return { call: node, env, api };
            }
            const target = followCall(node, env);
            return target ? callOf(target.node, target.env, accept, visited) : undefined;
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            const member = memberValue(node, env);
            return member ? callOf(member.node, member.env, accept, visited) : undefined;
          }
          if (!isIdentifier(node)) {
            return undefined;
          }
          const decl = declaration(node);
          const value = decl && (env.get(decl) ?? destructuredValue(decl, env));
          if (value) {
            return callOf(value.node, value.env, accept, visited);
          }
          return decl && isVariableDeclaration(decl) && decl.initializer && !mutated(decl) && constantBinding(decl)
            ? callOf(decl.initializer, scope(decl, env), accept, visited)
            : undefined;
        };
        const compositionCall = (input: Node, env: Environment) => callOf(input, env, composedApi);
        /** Whether an expression evaluates to a definition, or to a composition of them. */
        const isDefinition = (input: Node, env: Environment) =>
          !!callOf(input, env, (call) => {
            const match = apiCall(call);
            return composedApi(call) ?? (match && makesNode(match) ? match : undefined);
          });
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
          const owner = projectFor(node);
          const value = unwrap(node);
          const target = isArrowFunction(value) || isFunctionExpression(value) ? loaderSpecifier(value) : value;
          let symbol =
            target && isIdentifier(target) && isShorthandPropertyAssignment(target.parent)
              ? shorthandValue(owner, target.parent)
              : target && symbolAt(owner, target);
          if (symbol && symbol.flags & SymbolFlags.Alias) {
            symbol = aliasTarget(owner, symbol);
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
          if (key === "members") {
            const composed = compositionCall(node.expression, env);
            if (composed && isCallExpression(composed.call) && composed.call.arguments[0]) {
              return { node: composed.call.arguments[0], env: composed.env, key };
            }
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
        /** Keep the constant that holds a node, for a node that its own declaration does not name. */
        const bindName = (id: number | undefined, holder: Node | undefined) => {
          const entry = definitionAt(id);
          const name =
            holder &&
            (isVariableDeclaration(holder) || isBindingElement(holder)) &&
            holder.name &&
            isIdentifier(holder.name)
              ? holder.name.text
              : undefined;
          if (!entry || name === undefined || entry.location?.name !== undefined || entry.names.includes(name)) {
            return;
          }
          if (!entry.aliases?.includes(name)) {
            (entry.aliases ??= []).push(name);
          }
        };
        /** Keep the contracts that a node requires through what has no node, for what implements them (see `implementNeeds`). */
        const needThrough = (id: number, node: Node) => {
          const project = projectFor(node);
          const type = project.checker.getTypeAtLocation(node);
          const contracts = (type ? [type, ...requiredTypes(project, type)] : []).filter((required) =>
            typeOfMember(project, required, "required"),
          );
          if (contracts.length) {
            packageNeeds.set(id, [...(packageNeeds.get(id) ?? []), { project, contracts }]);
          }
        };
        /** The call of a package that made the object that the callee of a call is a member of: `topology` of `topology.publisher()`. */
        const makerOf = (
          call: CallExpression,
          env: Environment,
        ): { call: CallExpression; env: Environment } | undefined => {
          let current = unwrap(call.expression);
          for (const visited = new Set<Node>(); !visited.has(current);) {
            visited.add(current);
            if (isCallExpression(current)) {
              return { call: current, env };
            }
            const member = memberValue(current, env);
            const decl = isIdentifier(current) ? declaration(current) : undefined;
            const value = member ?? (decl && env.get(decl));
            const variable = decl && isBindingElement(decl) ? bindingRoot(decl)?.variable : decl;
            if (value) {
              current = unwrap(value.node);
              env = value.env;
            } else if (isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
              current = unwrap(current.expression);
            } else if (variable && isVariableDeclaration(variable) && variable.initializer && constantBinding(decl!)) {
              current = unwrap(variable.initializer);
              env = scope(variable, env);
            }
          }
          return undefined;
        };
        /** What a call of a package is given: its arguments, the members of those that are objects, and what the calls before it were given. */
        const givenTo = (call: CallExpression, env: Environment): { name: string; node: Node; env: Environment }[] => {
          const maker = makerOf(call, env);
          return [
            ...call.arguments.flatMap((argument) => [
              { name: argument.getText(), node: argument, env },
              ...(objectProperties(argument, env) ?? []).flatMap((item) => {
                const name = itemKey(item);
                const value = name === undefined ? undefined : finalPropertyValue(item, name);
                return name !== undefined && value ? [{ name, node: value.node, env: value.env }] : [];
              }),
            ]),
            ...(maker ? givenTo(maker.call, maker.env) : []),
          ];
        };
        /**
         * What of what a package was given is the port of the definition that a call of it makes, and what its requirements, as the type
         * of the definition says. The members of its options that Wire names are read as those of any definition are.
         */
        const madeOf = (call: CallExpression, env: Environment) => {
          const project = projectFor(call);
          const { checker } = project;
          // Only what is a definition is asked its type: the compiler has none for every expression that an option may be.
          const typeAt = (node: Node, env: Environment) =>
            projectFor(node) === project && isDefinition(node, env) ? checker.getTypeAtLocation(node) : undefined;
          const definition = checker.getTypeAtLocation(call);
          const portType = definition && typeOfMember(project, definition, "port");
          const port =
            portType &&
            call.arguments.find((argument) => {
              const type = typeAt(argument, env);
              return type && checker.isTypeAssignableTo(type, portType);
            });
          const required = definition && requiredTypes(project, definition);
          return {
            port: port && { node: port, env },
            requirements: required?.length
              ? givenTo(call, env).filter(({ name, node, env }) => {
                  const type = name === "requirements" || name === "port" ? undefined : typeAt(node, env);
                  return type && required.some((one) => isSameType(project, one, type));
                })
              : [],
          };
        };
        const walk = (input: Node, env: Environment, label?: string, providerMember = false): number | undefined => {
          const id = walkValue(input, env, label, providerMember);
          let value = input;
          while (value.parent && unwrapExpression(value.parent) === unwrapExpression(value)) {
            value = value.parent;
          }
          bindName(id, value.parent);
          return id;
        };
        const walkValue = (
          input: Node,
          env: Environment,
          label: string | undefined,
          providerMember: boolean,
        ): number | undefined => {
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
                const id = walk(destructured.node, destructured.env, label ?? node.getText(), providerMember);
                bindName(id, decl);
                return id;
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
                    if (enabled === true) {
                      return walk(selector.source, env);
                    }

                    selectionObservation = node;
                    const start = graph.definitions.length;
                    const previousInputs = graph.inputs;
                    const previousSources = inputSources;

                    graph.inputs = [];
                    inputSources = new Map();
                    const selection = captureProviders(() => walk(selector.source, env));
                    const moduleInputs = graph.inputs;
                    const moduleSources = inputSources;
                    const restore = snapshot();
                    graph.inputs = [];
                    inputSources = new Map();
                    /** Whether every element of an exclude list is identified: a module, a node or a nested selection. */
                    const excludeList = (input: Node, context: Environment, listed = new Set<Node>()): boolean => {
                      const resolved = resolveSources(input, context);
                      if (!resolved || !isArrayLiteralExpression(resolved.node) || listed.has(resolved.node)) {
                        return false;
                      }
                      listed.add(resolved.node);
                      let identified = true;
                      for (const item of resolved.node.elements) {
                        if (isSpreadElement(item)) {
                          identified = excludeList(item.expression, resolved.env, new Set(listed)) && identified;
                        } else if (isModuleSelection(item, resolved.env)) {
                          walk(item, resolved.env);
                        } else {
                          const id = walk(item, resolved.env);
                          if (id === undefined) {
                            identified = false;
                          } else {
                            recordProvider(id);
                          }
                        }
                      }
                      return identified;
                    };
                    // What the argument selects is decided only when the argument is known: its helper says so, or it is a boolean.
                    let known = false;
                    const { available: selected } = captureProviders(() => {
                      if (argument) {
                        known =
                          selector.name === "includeOnly"
                            ? collectInputs(argument, env)
                            : selector.name === "exclude"
                              ? excludeList(argument, env)
                              : typeof enabled === "boolean";
                      }
                    });

                    const undecided =
                      !known ||
                      (selector.name === "includeOnly" &&
                        [...selected].some((id) => !selection.available.has(id) || unavailableProviders.has(id)));
                    if (undecided) {
                      // Nothing that the argument walked is kept: the module is as it was when it was walked.
                      restore();
                      graph.inputs = [];
                      inputSources = new Map();
                      unknown(argument ?? node);
                      for (const id of selection.available) {
                        undecidedNodes.add(id);
                      }
                    } else if (selector.name !== "includeOnly") {
                      // Wire carries exclusions through composed modules, including a disabled selection.
                      for (const id of selector.name === "exclude" ? selected : selection.available) {
                        unavailableProviders.add(id);
                      }
                    }

                    markProvisional(start);
                    const selectedRoots = undecided
                      ? new Set<number>()
                      : selector.name === "includeOnly"
                        ? selected
                        : selection.roots;
                    for (const id of selection.available) {
                      if (!unavailableProviders.has(id)) {
                        recordProvider(id, selectedRoots.has(id));
                      }
                    }
                    if (previousInputs) {
                      const inputs = selector.name === "includeOnly" ? graph.inputs : moduleInputs;
                      const sources = selector.name === "includeOnly" ? inputSources : moduleSources;
                      const kept = new Set(
                        inputs.filter((id) => selectedRoots.has(id) && !unavailableProviders.has(id)),
                      );
                      graph.inputs = [...new Set([...previousInputs, ...kept])];
                      for (const [source, members] of sources) {
                        const retained = [...members].filter((id) => kept.has(id));
                        const selectedEmpty =
                          members.size === 0 &&
                          (selector.name === "includeOnly" ? moduleSources.has(source) : selector.name === "exclude");
                        if (retained.length || selectedEmpty) {
                          previousSources.set(source, new Set([...(previousSources.get(source) ?? []), ...retained]));
                        }
                      }
                    } else {
                      delete graph.inputs;
                    }
                    inputSources = previousSources;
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
                ["plug", "unit", "resource", "decorate"].includes(match.name);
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
                  const instance = definitionAt(id);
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
                          const composition = group.api;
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
                          const candidate = definitionAt(id);
                          if (candidate) {
                            recordProvider(candidate.id);
                          }
                          if (
                            match.name === "provideFlow" &&
                            graph.inputs &&
                            candidate &&
                            inputKinds.has(candidate.kind)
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
                  const previousSources = inputSources;
                  if (previousInputs) {
                    graph.inputs = [];
                    inputSources = new Map();
                  }
                  const selection = captureProviders(() => walk(receiver, env));
                  if (previousInputs) {
                    graph.inputs = previousInputs;
                    inputSources = previousSources;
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
              if (match && makesNode(match)) {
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
                  const existing = definitionAt(prior);
                  if (label && existing && !tagged.has(prior) && !existing.names.includes(label)) {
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
                const maker = returnedFrom(node, env);
                const entry: GraphNode = {
                  id,
                  ...instanceOf(env),
                  ...(maker ? { made: madeAs(maker), ...boundTo(maker) } : {}),
                  kind:
                    match.package === "@openknot-ts/flow" && match.name === "hook"
                      ? "flow-hook"
                      : (kindOf[match.name] ?? match.name),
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
                  fields?: Field[];
                  errors?: number[];
                  throws?: number[];
                  source?: { file: string; line: number; column: number; uri: string };
                  order: number;
                  suborder: number;
                }[] = [];
                /** The properties that a handler owns, whether or not they leave an entry: every other property is shown as written. */
                const handled = new Set<string>();
                const record = (
                  section: string,
                  name: string,
                  id: number | undefined,
                  order: number,
                  suborder = order,
                  declaration?: Node,
                  value?: string,
                  raised?: { errors: number[]; throws: number[] },
                  fields?: Field[],
                ) => {
                  const file = declaration?.getSourceFile();
                  const position =
                    file && declaration && file.getLineAndCharacterOfPosition(declaration.getStart(file));
                  declared.push({
                    section,
                    name,
                    ...(id ? { id } : {}),
                    ...(value === undefined ? {} : { value }),
                    ...(fields ? { fields } : {}),
                    ...(raised?.errors.length ? { errors: raised.errors } : {}),
                    ...(raised?.throws.length ? { throws: raised.throws } : {}),
                    ...(position && file
                      ? {
                          source: {
                            file: file.fileName,
                            line: position.line + 1,
                            column: position.character,
                            uri: `${pathToFileURL(file.fileName)}#L${position.line + 1}`,
                          },
                        }
                      : {}),
                    order,
                    suborder,
                  });
                };
                if (match.package === "@openknot-ts/flow" && match.name === "expose") {
                  const output = exposureOutput(projectFor(node), node);
                  if (output) {
                    record("output", "output", undefined, -1, 0, undefined, output.value, undefined, output.fields);
                  }
                }
                // Curried factories declare their contracts on the first call.
                const handler = match.package === "@openknot-ts/flow" && ["command", "query"].includes(match.name);
                if (
                  (handler ||
                    (match.package === "@openknot-ts/flow" && ["guard", "hook", "expose"].includes(match.name)) ||
                    (match.package === "@openknot-ts/behavior" && match.name === "operation")) &&
                  !match.declared &&
                  isCallExpression(match.call) &&
                  !match.call.arguments.length
                ) {
                  const [input, output, events] = match.call.typeArguments ?? [];
                  if ((handler || match.name === "operation") && output) {
                    record("output", "output", undefined, -1, 1, undefined, output.getText());
                  }
                  if (match.name === "operation" && events) {
                    record("event type", "event type", undefined, -1, 2, undefined, events.getText());
                  }
                  if (input) {
                    const fields = inputFields(input);
                    record("input", "input", undefined, -1, 0, undefined, input.getText(), undefined, fields);
                  }
                }
                // What a type argument of the call says about the node: the types of a port, and the state of a model.
                const typeArgumentNames =
                  match.package === "@openknot-ts/flow" &&
                  ["publisher", "listener", "topic", "broadcast"].includes(match.name)
                    ? match.name === "topic"
                      ? ["key type", "message type"]
                      : ["message type"]
                    : match.package === "@openknot-ts/behavior" && match.name === "model"
                      ? ["state"]
                      : undefined;
                if (typeArgumentNames && isCallExpression(match.call)) {
                  const typeArguments = match.call.typeArguments;
                  for (const [index, name] of typeArgumentNames.entries()) {
                    const argument = typeArguments?.[index];
                    if (argument) {
                      record(name, name, undefined, -1, index, undefined, argument.getText());
                    }
                  }
                }
                // The contract of a reader or of a function writer is the function type that its call declares: what it takes
                // and what it returns, when that type is resolved to one function.
                const contractType =
                  !match.declared &&
                  ((match.package === "@openknot-ts/behavior" && match.name === "reader") ||
                    (match.package === "@openknot-ts/flow" && match.name === "writer")) &&
                  isCallExpression(match.call)
                    ? match.call.typeArguments?.[0]
                    : undefined;
                if (contractType) {
                  const contract = functionContract(projectFor(node), contractType);
                  for (const [index, name] of (["input", "output"] as const).entries()) {
                    const value = contract[name];
                    if (value !== undefined) {
                      record(name, name, undefined, -1, index, undefined, value);
                    }
                  }
                }
                // A publisher has no arguments, so that what it publishes is read here, where it is made. Only the primitive says it:
                // a function that makes a publisher, and has no source to follow, says no more than that it does.
                if (match.package === "@openknot-ts/flow" && match.name === "publisher" && !match.declared) {
                  entry.events = publisherEvents(projectFor(node), node);
                }
                // A decoration says its target first, and its options after it. The target says the decoration back, once the
                // modules are read (see `describe`).
                const decorating = match.package === "@openknot-ts/wire" && match.name === "decorate";
                /** A port is a definition, or a composition of them: the plug implements each member. */
                const recordPorts = (value: MemberValue, order: number) => {
                  const composed = compositionCall(value.node, value.env);
                  const ports = composed ? memberIds(composed.call, composed.env) : [walk(value.node, value.env)];
                  for (const port of ports) {
                    record("port", "port", port, order);
                  }
                  entry.references.push(...ports.filter((port) => port !== undefined));
                };
                // A definition that a package makes is of what the package was given, where its type says that it is.
                const ofPackage = match.declared ? madeOf(node, env) : undefined;
                if (ofPackage?.port) {
                  recordPorts(ofPackage.port, 0);
                }
                for (const [index, given] of (ofPackage?.requirements ?? []).entries()) {
                  const dependency = walk(given.node, given.env, given.name);
                  if (dependency !== undefined && !entry.dependencies.some((edge) => edge.id === dependency)) {
                    record("requirements", given.name, dependency, 0, index);
                    entry.dependencies.push({ name: given.name, optional: false, id: dependency });
                  }
                }
                const first = node.arguments[decorating ? 1 : 0];
                const options = first === ofPackage?.port?.node ? undefined : first;
                if (decorating && node.arguments[0]) {
                  const walked = walk(node.arguments[0], env);
                  const kind = definitionAt(walked)?.kind;
                  if (kind === undefined || undecorated.has(kind)) {
                    unknown(node.arguments[0]);
                  } else {
                    record("target", "target", walked, node.arguments[0].getStart());
                  }
                }
                if (options && match.package === "@openknot-ts/flow" && match.name === "writer") {
                  const model = walk(options, env);
                  const target = definitionAt(model);
                  if (target?.kind === "model") {
                    record("model", target.names[0] ?? "model", model, options.getStart());
                    entry.dependencies.push({ name: "model", id: model!, optional: false });
                  }
                }
                const typedError = match.package === "@openknot-ts/behavior" && match.name === "error";
                if (typedError && options && isStringLiteral(options)) {
                  record("type", "type", undefined, 0, 0, undefined, options.text);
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
                    const addUnit = (value?: MemberValue, order = properties.length) => {
                      const explicit = value && !isUndefinedValue(value.node, value.env);
                      const dependency = explicit ? walk(value.node, value.env, "unitOfWork") : defaultUow(node);
                      if (value || dependency) {
                        record("unitOfWork", explicit ? "unitOfWork" : "defaultUnitOfWork", dependency, order);
                      }
                      entry.dependencies.push({
                        name: "unitOfWork",
                        optional: false,
                        ...(dependency ? { id: dependency } : {}),
                      });
                      if (!dependency && !explicit) {
                        graph.problems.push(
                          `Default unitOfWork is unresolved at ${node.getSourceFile().fileName}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}.`,
                        );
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
                      handled.add(key);
                      const value = finalPropertyValue(item, key);
                      if (!value) {
                        unknown(prop);
                        continue;
                      }
                      if (handlerUow) {
                        addUnit(value, propertyOrder.get(prop)!);
                      } else if (modelCapabilities) {
                        arrayEdges(value.node, value.env, "capabilities", propertyOrder.get(prop)!);
                      } else {
                        const phases = objectProperties(value.node, value.env);
                        if (!phases) {
                          unknown(value.node);
                          continue;
                        }
                        for (const phaseName of hookPhases) {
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
                      addUnit();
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
                        handled.add("port");
                        const value = propertyValue(prop, item.env);
                        if (!value) {
                          unknown(prop);
                          break;
                        }
                        recordPorts(value, propertyOrder.get(prop)!);
                        break;
                      }
                    }
                    if (match.package === "@openknot-ts/flow" && (!loc?.name || entry.instance)) {
                      const tagItem = finalProperty(properties, "tag");
                      const tagValue = tagItem && finalPropertyValue(tagItem, "tag");
                      const resolvedTag = tagValue && staticPrimitive(tagValue.node, tagValue.env);
                      if (typeof resolvedTag?.value === "string" && resolvedTag.value.trim()) {
                        if (loc) {
                          delete loc.name;
                        }
                        entry.names = [resolvedTag.value];
                        delete entry.made;
                        tagged.add(id);
                      }
                    }
                    if (match.package === "@openknot-ts/flow" && inputKinds.has(match.name)) {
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
                        handled.add(key);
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
                          const actual = definitionAt(dependency);
                          // expose wraps a forwarded reader in a query with its default scope.
                          if (match.name === "expose" && key === "handler" && actual?.kind === "reader") {
                            addUnit();
                          }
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
                        for (const { item: guard, name, index } of bindingsOf(guards)) {
                          const binding = finalPropertyValue(guard, name);
                          if (!binding) {
                            unknown(guard.node);
                            continue;
                          }
                          const dependency = walk(binding.node, binding.env, name);
                          bindName(dependency, binding.binding);
                          record("guards", name, dependency, order, index, guard.node);
                          if (dependency) {
                            entry.references.push(dependency);
                          }
                        }
                      }
                    }
                    const requirementsItem = finalProperty(properties, "requirements");
                    if (requirementsItem) {
                      handled.add("requirements");
                      const value = finalPropertyValue(requirementsItem, "requirements");
                      const requirements = value && objectProperties(value.node, value.env);
                      if (!requirements) {
                        unknown(value?.node ?? requirementsItem.node);
                      } else {
                        const order = propertyOrder.get(requirementsItem.node)!;
                        for (const { item: requirement, name, index } of bindingsOf(requirements)) {
                          const binding = finalPropertyValue(requirement, name);
                          if (!binding) {
                            unknown(requirement.node);
                            if (isShorthandPropertyAssignment(requirement.node)) {
                              needThrough(id, requirement.node.name);
                            }
                            record("requirements", name, undefined, order, index);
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
                          bindName(dependency, binding.binding);
                          if (dependency === undefined && !optional) {
                            needThrough(id, expression);
                          }
                          record("requirements", name, dependency, order, index);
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
                        // An error that `run` fails with, `failure(X())`, is told apart from one that it throws, `throw X()`.
                        const failures = failureTypes(projectFor(implementation.node), implementation.node);
                        for (const { section, name, id, at } of raisedIn(body, implementation.env, failures)) {
                          record(section, name, id, propertyOrder.get(implementation.node)!, at);
                        }
                      }
                    }
                    if (match.package === "@openknot-ts/behavior" && match.name === "operation") {
                      const run = finalProperty(properties, "run");
                      const found = new Map<Node, number | undefined>();
                      if (
                        run &&
                        (isPropertyAssignment(run.node) || isMethodDeclaration(run.node)) &&
                        propertyKey(run.node.name) === "run"
                      ) {
                        const visitModel = (current: Node): void => {
                          if (isTypeNode(current)) {
                            return;
                          }
                          const access = memberAccess(current);
                          const resolved = access && modelReceiver(access.receiver, run.env);
                          if (resolved) {
                            const { decl, actual, env: receiverEnv } = resolved;
                            let model = found.get(decl);
                            if (!found.has(decl)) {
                              model = walk(actual, receiverEnv);
                              found.set(decl, model);
                              const name = actual.getText();
                              record("models", name, model, propertyOrder.get(run.node)!, current.getStart());
                              entry.dependencies.push({ name, optional: false, ...(model ? { id: model } : {}) });
                            }
                            // The same factory body can refer to a different model at every call.
                            const target = definitionAt(model);
                            const member = target && access.key && membersOfModel(target).get(access.key);
                            if (member) {
                              recordUse(member, { id: entry.id });
                            }
                          }
                          current.forEachChild(visitModel);
                        };
                        visitModel(run.node);
                      } else if (run) {
                        unknown(run.node);
                      }
                      const project = projectFor(node);
                      // The model that the outcome of the operation is the state of is a model that it has, as one that its run
                      // refers to is.
                      const models = declaredInProject(project).flatMap(({ declaration, api }) =>
                        isVariableDeclaration(declaration) &&
                        api?.package === "@openknot-ts/behavior" &&
                        api.name === "model"
                          ? [declaration]
                          : [],
                      );
                      const outcomes = modelsOfOutcome(project, node, models);
                      // If several models share a state, prefer the declarations actually used by this run.
                      const inferred = outcomes.length === 1 && !found.has(outcomes[0]!) ? outcomes : [];
                      for (const model of inferred) {
                        if (isIdentifier(model.name) && model.initializer) {
                          const id = walk(model.initializer, scope(model, env), model.name.text);
                          record("models", model.name.text, id, node.getStart());
                          entry.dependencies.push({
                            name: model.name.text,
                            optional: false,
                            ...(id ? { id } : {}),
                          });
                        }
                      }
                      // What a generic factory was given as the model of the outcome is one too, whether or not the run calls it.
                      for (const [parameter, given] of env) {
                        const model =
                          isParameterDeclaration(parameter) &&
                          callOf(given.node, given.env, (call) => {
                            const api = apiCall(call);
                            return api?.package === "@openknot-ts/behavior" && api.name === "model" ? api : undefined;
                          });
                        if (model && isOfOutcome(project, node, parameter.name)) {
                          const id = walk(given.node, given.env);
                          if (id !== undefined && !entry.dependencies.some((edge) => edge.id === id)) {
                            const name = nodeName(definitionAt(id)!);
                            record("models", name, id, node.getStart());
                            entry.dependencies.push({ name, optional: false, id });
                          }
                        }
                      }
                      entry.events = operationEvents(project, node, run?.node);
                      if (run && operationChanges(project, run.node)) {
                        entry.changes = true;
                      }
                      entry.raises = run ? outcomeErrors(run.node, env) : [];
                      // The models that the declared return type is: a `typeof` of a declaration whose initializer is a
                      // `model()` call, and that has a node. A return type that says no declaration is none.
                      entry.returns = returnedValues(project, node, run?.node).flatMap((value) => {
                        const api = value.initializer && apiCall(value.initializer);
                        if (
                          !isIdentifier(value.name) ||
                          !value.initializer ||
                          api?.package !== "@openknot-ts/behavior" ||
                          api.name !== "model"
                        ) {
                          return [];
                        }
                        const id = walk(value.initializer, scope(value, env), value.name.text);
                        const target = definitionAt(id);
                        return target
                          ? [
                              {
                                name: value.name.text,
                                id: target.id,
                                ...(target.location
                                  ? { source: { file: target.location.file, line: target.location.line } }
                                  : {}),
                              },
                            ]
                          : [];
                      });
                    }
                    if (match.package === "@openknot-ts/flow" && match.name === "listener" && !match.declared) {
                      entry.listens = listenerEvents(projectFor(node), node);
                    }
                    // Model members can be an object literal or the runtime exports of a module.
                    const modelDescribed = match.package === "@openknot-ts/behavior" && match.name === "model";
                    if (modelDescribed) {
                      const modelValue = (item: ObjectProperty, key: string) =>
                        isShorthandPropertyAssignment(item.node)
                          ? { node: item.node.name, env: item.env }
                          : finalPropertyValue(item, key);
                      for (const key of ["mutations", "queries"]) {
                        handled.add(key);
                        const item = finalProperty(properties, key);
                        const value = item && modelValue(item, key);
                        if (!value) {
                          continue;
                        }
                        for (const [position, member] of modelMembers(value).entries()) {
                          const site = member.declaration ?? member.value?.node;
                          if (!site || member.undefinedValue) {
                            continue;
                          }
                          const body = member.value?.node ?? site;
                          const memberEnv = member.value?.env ?? value.env;
                          const addOwner = (target: Node) => {
                            const owners = memberOwners.get(target) ?? [];
                            if (
                              !owners.some((old) => old.id === id && old.section === key && old.name === member.name)
                            ) {
                              owners.push({ id, section: key, name: member.name });
                            }
                            memberOwners.set(target, owners);
                          };
                          addOwner(site);
                          const reference = unwrap(body);
                          const target = isIdentifier(reference)
                            ? declaration(reference)
                            : isPropertyAccessExpression(reference)
                              ? declaration(reference.name)
                              : undefined;
                          if (target && (isFunctionDeclaration(target) || isVariableDeclaration(target))) {
                            addOwner(target);
                          }
                          if (body !== site) {
                            addOwner(body);
                            if (body.parent && isVariableDeclaration(body.parent)) {
                              addOwner(body.parent);
                            }
                          }
                          const raised = isFunctionLikeDeclaration(body) ? raisedIn(body, memberEnv) : [];
                          record(
                            key,
                            member.name,
                            undefined,
                            propertyOrder.get(item!.node)!,
                            position,
                            site,
                            sourcePreview(site),
                            {
                              errors: outcomeErrors(site, memberEnv).flatMap(({ id }) =>
                                id === undefined ? [] : [id],
                              ),
                              throws: raised.filter(({ section }) => section === "throws").map(({ id }) => id),
                            },
                          );
                        }
                      }
                      const invariants = finalProperty(properties, "invariants");
                      const declaredInvariants = invariants && modelValue(invariants, "invariants");
                      const kind = declaredInvariants && invariantsKind(projectFor(node), declaredInvariants.node);
                      handled.add("invariants");
                      if (kind && declaredInvariants) {
                        record(
                          "invariants",
                          unwrap(declaredInvariants.node).getText(),
                          undefined,
                          propertyOrder.get(invariants!.node)!,
                          0,
                          undefined,
                          kind,
                        );
                      }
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
                        if (handled.has(key)) {
                          continue;
                        }
                        const schedule =
                          entry.kind === "scheduler" && key === "schedule" ? scheduleText(item) : undefined;
                        const value =
                          schedule ?? (isPropertyAssignment(prop) ? prop.initializer.getText() : prop.getText());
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
                      const target = item.section === section && item.id ? definitionAt(item.id) : undefined;
                      return target ? [{ item, target }] : [];
                    });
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
                      ...(item.fields ? { fields: item.fields } : {}),
                      ...(item.errors ? { errors: item.errors } : {}),
                      ...(item.throws ? { throws: item.throws } : {}),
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
        /**
         * The errors that the function of a `run` or of a member of a model can fail with, as the type of its result says
         * (see `operationErrors`), each with the node of its definition when the graph has one. An error is the definition at
         * the place that its type alias leads to, or the only one of its type in the workspace: two of a type say nothing of
         * which this one is. Walking a definition makes its node, as it does for what any knot requires.
         */
        const outcomeErrors = (run: Node, env: Environment): ErrorRelation[] =>
          operationErrors(projectFor(run), run, (type) => errorIndex().get(type)?.length ?? 0).map((error) => {
            const candidates = errorIndex().get(error.type) ?? [];
            const definition =
              candidates.find((candidate) => {
                const place = candidate.getSourceFile();
                return (
                  place.fileName === error.source?.file &&
                  place.getLineAndCharacterOfPosition(candidate.getStart(place)).line + 1 === error.source.line
                );
              }) ?? (error.source === undefined && candidates.length === 1 ? candidates[0] : undefined);
            const id =
              definition?.initializer &&
              walk(definition.initializer, scope(definition, env), definition.name?.getText());
            const defined = definitionAt(id);
            return defined
              ? {
                  ...error,
                  ...(defined.expected === undefined ? {} : { expected: defined.expected }),
                  ...(defined.location ? { source: { file: defined.location.file, line: defined.location.line } } : {}),
                  id: defined.id,
                }
              : error;
          });
        /**
         * The errors that a function fails with, `failure(X())`, which are its `errors`, and those that it throws, `throw X()`, which
         * are its `throws`, each once, in the order that the source has them, as the node of the `error()` definition that is
         * called. Only a call of a constant that is the error primitive of the behavior package is one: an error that does not
         * resolve is not recorded. What a function inside it does is not what it does. With `failures`, the types of the errors
         * that its result can fail with, it fails too with those of them that the local functions it calls fail with.
         */
        const raisedIn = (body: Node, env: Environment, failures?: ReadonlySet<string>, followed = new Set<Node>()) => {
          type Raised = { section: "errors" | "throws"; name: string; id: number; at: number; type?: string };
          const found: Raised[] = [];
          const add = (raised: Raised) => {
            if (!found.some(({ section, id }) => section === raised.section && id === raised.id)) {
              found.push(raised);
            }
          };
          followed.add(body);
          const visit = (current: Node): void => {
            if (current !== body && isFunctionLikeDeclaration(current)) {
              return;
            }
            if (failures?.size) {
              withCalled(current, env, false, (called, calledEnv) => {
                if (followed.has(called)) {
                  return;
                }
                for (const raised of raisedIn(called, calledEnv, failures, followed)) {
                  if (raised.section === "errors" && raised.type !== undefined && failures.has(raised.type)) {
                    add({ ...raised, at: current.getStart() });
                  }
                }
              });
            }
            const api = isCallExpression(current) && openKnotApi(projectFor(current), current.expression);
            const candidate = isThrowStatement(current)
              ? current.expression
              : api && api.package === "@openknot-ts/behavior" && api.name === "failure" && isCallExpression(current)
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
                const id = walk(invocation.expression, env);
                const type = isCallExpression(factory.call) ? factory.call.arguments[0] : undefined;
                if (id !== undefined) {
                  add({
                    section: isThrowStatement(current) ? "throws" : "errors",
                    name: invocation.expression.getText(),
                    id,
                    at: current.getStart(),
                    ...(type && isStringLiteral(type) ? { type: type.text } : {}),
                  });
                }
              }
            }
            current.forEachChild(visit);
          };
          visit(body);
          return found;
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
        /**
         * The node that a walk has made of a value. A primitive or a composition has one when a node is of the same instance (the
         * factory calls that made it, if any), which tells the nodes that a factory makes apart and takes the twins that a walk makes
         * as they are.
         */
        const nodeOf = (input: Node, env: Environment): number | undefined => {
          const node = unwrap(input);
          if (apiCall(node) || composedApi(node)) {
            const { instance } = instanceOf(env);
            return [...(seen.get(node) ?? composed.get(node) ?? [])].find(
              ([found]) => instanceOf(found).instance === instance,
            )?.[1];
          }
          const returned = isCallExpression(node) ? followCall(node, env) : undefined;
          return returned && nodeOf(returned.node, returned.env);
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
          const parent = call.parent;
          const variable = parent && isVariableDeclaration(parent) ? parent.name : undefined;
          const name =
            variable && isIdentifier(variable)
              ? variable.text
              : isPropertyAssignment(parent)
                ? propertyKey(parent.name)
                : undefined;
          const maker = returnedFrom(call, env);
          graph.definitions.push({
            id,
            ...instanceOf(env),
            ...(maker ? boundTo(maker) : {}),
            kind: "composition",
            composition: api.name,
            names: name === undefined ? [] : [name],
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
            collectInputs(value, env);
            return;
          }
          if (isCallExpression(value)) {
            const target = followCall(value, env);
            if (target) {
              return collectListedProviders(target.node, target.env, visited);
            }
          }
          const id = walk(value, env);
          const definition = definitionAt(id);
          if (definition) {
            recordProvider(definition.id);
            if (inputKinds.has(definition.kind)) {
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
              const definition = definitionAt(id);
              if (definition) {
                recordProvider(definition.id);
                if (graph.inputs && inputKinds.has(definition.kind)) {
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

        const collectInputs = (input: Node, env: Environment, visited = new Set<Node>()): boolean => {
          const value = unwrap(input);
          if (visited.has(value)) {
            unknown(value);
            return false;
          }
          visited.add(value);
          if (isArrayLiteralExpression(value)) {
            let known = true;
            for (const item of value.elements) {
              known = collectInputs(isSpreadElement(item) ? item.expression : item, env, new Set(visited)) && known;
            }
            return known;
          }
          if (isObjectLiteralExpression(value)) {
            const properties = objectProperties(value, env);
            let known = true;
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
                known = collectInputs(member.node, member.env, new Set(visited)) && known;
              }
            }
            return known;
          }
          if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
            const selected = memberValue(value, env);
            if (selected) {
              return collectInputs(selected.node, selected.env, visited);
            }
          }
          const composed = compositionCall(value, env);
          if (composed) {
            const members = memberIds(composed.call, composed.env);
            const source = nodeOf(composed.call, composed.env);
            // A group of input ports is declared by what lists it, whether or not it has members; a group of anything else is no input.
            if (
              graph.inputs &&
              source !== undefined &&
              inputKinds.has(composed.api.name) &&
              !inputSources.has(source)
            ) {
              inputSources.set(source, new Set());
            }
            for (const id of members.reverse()) {
              const node = definitionAt(id);
              if (node) {
                recordProvider(id);
              }
              if (node && inputKinds.has(node.kind)) {
                addInput(id, source);
              }
            }
            // A composition is identified, and its members are the fact of their own nodes.
            return true;
          }
          if (isIdentifier(value)) {
            const decl = declaration(value);
            const argument = decl && env.get(decl);
            if (argument) {
              return collectInputs(argument.node, argument.env, visited);
            }
            const destructured = destructuredValue(decl, env);
            if (destructured) {
              return collectInputs(destructured.node, destructured.env, visited);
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
              return collectInputs(decl.initializer, scope(decl, env), visited);
            }
          }
          if (isCallExpression(value)) {
            const target = followCall(value, env);
            if (target) {
              return collectInputs(target.node, target.env, visited);
            }
          }
          // `walk` returns the id of a node that it has pushed to the graph, so an id is a node and none is an unknown.
          const id = walk(value, env, isPropertyAccessExpression(value) ? value.name.text : undefined);
          const node = definitionAt(id);
          if (!node) {
            unknown(value);
            return false;
          }
          recordProvider(node.id);
          if (inputKinds.has(node.kind)) {
            addInput(node.id);
          }
          // The call that made the node is the boundary: what it could not resolve inside is a problem of the node.
          return true;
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

        /** A model enumerates its own functions, including namespace imports and their spreads. */
        function modelMembers(value: MemberValue): ExportEntry[] {
          const exported = (node: Node, env: Environment) =>
            sourceNamespace(node, env)?.filter(({ declaration, value }) => {
              const member = value?.node ?? declaration;
              if (!member) {
                return false;
              }
              if (isFunctionLikeDeclaration(member)) {
                return true;
              }
              const { checker } = projectFor(member);
              const type = checker.getTypeAtLocation(member);
              return !!type && checker.getSignaturesOfType(type, SignatureKind.Call).length > 0;
            });
          const literal = objectProperties(value.node, value.env);
          if (!literal) {
            return exported(value.node, value.env) ?? [];
          }
          const members = new Map<string, ExportEntry>();
          for (const item of literal) {
            const name = itemKey(item);
            if (name !== undefined) {
              members.set(name, { name, declaration: item.node, value: finalPropertyValue(item, name) });
              continue;
            }
            const spread = isSpreadAssignment(item.node) ? exported(item.node.expression, item.env) : undefined;
            if (!spread) {
              unknown(item.node);
              return [];
            }
            for (const member of spread) {
              members.set(member.name, member);
            }
          }
          return [...members.values()];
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
          const group = compositionCall(node, env)?.api;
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
          const symbol = exported.flags & SymbolFlags.Alias ? aliasTarget(project, exported) : exported;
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
          // The namespace of a module has its names sorted, as the namespace that Wire lists is; what CommonJS assigns is in its order.
          const named = [...entries.values()];
          return {
            entries: commonJs ? named : named.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
            uncertain,
            ambiguous,
          };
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
              const entry = definitionAt(id);
              if (sourcePolicy && entry) {
                recordProvider(entry.id);
              }
              if (sourcePolicy?.name === "provideFlow" && graph.inputs && entry && inputKinds.has(entry.kind)) {
                addInput(entry.id);
              }
              if (sourcePolicy && entry && !sourcePolicy.allowed.has(entry.kind)) {
                graph.problems.push(`${sourcePolicy.name} does not accept ${entry.kind}: ${name}`);
              } else if (sourcePolicy && !entry) {
                const group = compositionCall(value.node, value.env);
                const api = group?.api;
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
          const entry = definitionAt(id);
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

        function ensureRoots(): void {
          if (!rootsWalked) {
            rootsWalked = true;
            walkRoots();
          }
        }

        /** Walk the roots, and apply the overrides to what they reach. */
        function walkRoots(): void {
          if (roots) {
            for (const root of roots) {
              const at = destructuredValue(root.declaration, scope(root.declaration, rootEnv)) ?? {
                node: root.value,
                env: root.env ?? rootEnv,
              };
              const id = walk(at.node, at.env, root.label);
              if (id !== undefined) {
                recordProvider(id);
              }
            }
          } else {
            walk(rootNode, rootEnv, rootLabel);
          }
          if (overrides) {
            // Overrides replace what is reached; they add no definition.
            const before = allowNew;
            allowNew = false;
            try {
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
            } finally {
              allowNew = before;
            }
          }
        }

        /** A selection cuts what it takes out from the nodes that use it, and removes none. */
        function settle(): void {
          if (unavailableProviders.size) {
            if (graph.inputs) {
              graph.inputs = graph.inputs.filter((id) => !unavailableProviders.has(id));
            }
            for (const entry of graph.definitions) {
              for (const edge of entry.dependencies) {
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
                  for (const key of ["errors", "throws"] as const) {
                    if (item[key]) {
                      item[key] = item[key].filter((id) => !unavailableProviders.has(id));
                    }
                  }
                }
              }
            }
          }
        }

        /** A node requires what implements each contract that it requires through what has no node, when one node does. */
        function implementNeeds(): void {
          const implementations = new Map<Project, { contract: Type; ids: number[] }[]>();
          const implementationsIn = (project: Project) => {
            const known = implementations.get(project);
            if (known) {
              return known;
            }
            const found = [...seen].flatMap(([node, instances]) => {
              const ids = [...instances.values()].filter(
                (id) => definitionAt(id)?.kind === "unit" && !unavailableProviders.has(id),
              );
              const type =
                ids.length && projectFor(node) === project ? project.checker.getTypeAtLocation(node) : undefined;
              const contract = type && typeOfMember(project, type, "provides");
              return contract ? [{ contract, ids }] : [];
            });
            implementations.set(project, found);
            return found;
          };
          for (const [id, needs] of packageNeeds) {
            const entry = definitionAt(id)!;
            for (const { project, contracts } of needs) {
              for (const contract of contracts) {
                const [implementation, another] = implementationsIn(project)
                  .filter((one) => isSameType(project, one.contract, contract))
                  .flatMap(({ ids }) => ids);
                if (
                  implementation === undefined ||
                  another !== undefined ||
                  entry.dependencies.some((edge) => edge.id === implementation)
                ) {
                  continue;
                }
                const required = { name: nodeName(definitionAt(implementation)!), id: implementation };
                entry.dependencies.push({ ...required, optional: false });
                entry.sections?.find(({ name }) => name === "requirements")?.entries.push(required);
              }
            }
          }
        }

        /** What the nodes up to `limit` that no selection took out wire, and whatever that uses. */
        function wiredFrom(limit: number): Set<number> {
          // Wire's output adapters supply the port, so a requirement for the port also reaches its listed plug.
          const implementations = new Map<number, number[]>();
          for (const id of providers.available) {
            const entry = definitionAt(id);
            if (entry?.kind === "plug") {
              for (const port of entry.references) {
                if (!outputPortKinds.has(definitionAt(port)?.kind ?? "")) {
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
              .filter(
                (entry) =>
                  entry.id <= limit &&
                  !unavailableProviders.has(entry.id) &&
                  (!inactiveSelectionNodes.has(entry.id) || providers.roots.has(entry.id)),
              )
              .map((entry) => entry.id),
          );
          for (const id of reachable) {
            const entry = definitionAt(id);
            if (!entry) {
              continue;
            }
            for (const edge of entry.dependencies) {
              if (edge.id !== undefined) {
                reachable.add(edge.id);
              }
            }
            for (const ref of entry.references) {
              reachable.add(ref);
            }
            for (const plug of implementations.get(id) ?? []) {
              reachable.add(plug);
            }
            for (const section of entry.sections ?? []) {
              for (const item of section.entries) {
                if (item.id !== undefined) {
                  reachable.add(item.id);
                }
                for (const error of item.errors ?? []) {
                  reachable.add(error);
                }
                for (const raised of item.throws ?? []) {
                  reachable.add(raised);
                }
              }
            }
          }
          // Reaching a composition through one member does not wire its other members.
          includeOwners(
            reachable,
            graph.definitions.flatMap(({ kind, id, members }) =>
              kind === "composition" && members ? [[id, members] as const] : [],
            ),
          );
          return reachable;
        }

        type Member = NonNullable<GraphNode["sections"]>[number]["entries"][number];
        function membersOfModel(model: GraphNode) {
          const members = new Map<string, Member>();
          for (const section of model.sections ?? []) {
            if (section.name === "queries" || section.name === "mutations") {
              for (const entry of section.entries) {
                members.set(entry.name, entry);
              }
            }
          }
          return members;
        }
        function recordUse(member: Member, use: MemberUse) {
          const list = (member.usedBy ??= []);
          if (
            !list.some((old) =>
              "id" in old && "id" in use
                ? old.id === use.id && old.name === use.name && old.section === use.section
                : "source" in old &&
                  "source" in use &&
                  old.source.uri === use.source.uri &&
                  old.source.column === use.source.column,
            )
          ) {
            list.push(use);
          }
        }
        // A destructured member belongs to the code that uses the binding, not its declaration.
        function memberAccess(node: Node): { receiver: Node; key: string | undefined } | undefined {
          let fn: Node;
          if (isCallExpression(node)) {
            fn = unwrap(node.expression);
            // Direct member expressions are visited separately, including references passed as callbacks.
            if (!isIdentifier(fn)) {
              return;
            }
          } else if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            // Binding a member to a local name is not a use. Resolve it at the call site.
            let parent = node.parent;
            while (unwrap(parent) === node) {
              parent = parent.parent;
            }
            if (
              isVariableDeclaration(parent) &&
              parent.initializer &&
              unwrap(parent.initializer) === node &&
              isIdentifier(parent.name) &&
              constantBinding(parent)
            ) {
              return;
            }
            fn = node;
          } else {
            return;
          }
          const visited = new Set<Node>();
          while (isIdentifier(fn)) {
            const decl = declaration(fn);
            if (!decl || visited.has(decl) || !constantBinding(decl)) {
              return;
            }
            visited.add(decl);
            if (isBindingElement(decl) && isObjectBindingPattern(decl.parent)) {
              const variable = decl.parent.parent;
              if (isVariableDeclaration(variable) && variable.initializer) {
                const name = decl.propertyName ?? decl.name;
                return { receiver: variable.initializer, key: name && propertyKey(name) };
              }
            }
            if (!isVariableDeclaration(decl) || !decl.initializer) {
              return;
            }
            fn = unwrap(decl.initializer);
          }
          if (isPropertyAccessExpression(fn)) {
            return { receiver: fn.expression, key: fn.name.text };
          }
          if (isElementAccessExpression(fn)) {
            return { receiver: fn.expression, key: elementKey(fn.argumentExpression) };
          }
          return undefined;
        }
        function modelReceiver(receiver: Node, env: Environment) {
          let actual = unwrap(receiver);
          const visited = new Set<Node>();
          while (!visited.has(actual)) {
            visited.add(actual);
            const decl =
              declaration(actual) ??
              ((isPropertyAccessExpression(actual) || isElementAccessExpression(actual)) &&
              moduleSymbol(actual.expression)
                ? declaration(isPropertyAccessExpression(actual) ? actual.name : actual.argumentExpression)
                : undefined);
            if (!decl) {
              return;
            }
            const bound = env.get(decl);
            if (bound) {
              actual = unwrap(bound.node);
              env = bound.env;
              continue;
            }
            if (!isVariableDeclaration(decl) || !decl.initializer || !constantBinding(decl)) {
              return;
            }
            const init = unwrap(decl.initializer);
            if (isCallExpression(init)) {
              const api = apiCall(init);
              return api?.package === "@openknot-ts/behavior" && api.name === "model"
                ? { decl, actual, env }
                : undefined;
            }
            actual = init;
          }
          return undefined;
        }
        // Resolve the receiver before matching a member. Two models may export the same name.
        function indexMemberUses(declared: Map<Node, number>, packages: ReadonlySet<string>) {
          if (!memberOwners.size) {
            return;
          }
          const models = new Map<string, Map<string, Member>>();
          const membersById = new Map<number, Map<string, Member>>();
          const names = new Set<string>();
          for (const [node, id] of declared) {
            const model = definitionAt(id);
            if (model?.kind !== "model") {
              continue;
            }
            const members = membersOfModel(model);
            for (const name of members.keys()) {
              names.add(name);
            }
            models.set(candidateKey(node), members);
            membersById.set(id, members);
          }
          const callers = new Map<string, MemberUse[]>();
          for (const [node, instances] of seen) {
            callers.set(
              candidateKey(node),
              [...instances.values()].map((id) => ({ id })),
            );
          }
          const byFunction = new Map<string, Member[]>();
          for (const [node, owners] of memberOwners) {
            const key = candidateKey(node);
            callers.set(key, owners);
            if ((isFunctionDeclaration(node) || isVariableDeclaration(node)) && node.name && isIdentifier(node.name)) {
              names.add(node.name.text);
            }
            byFunction.set(
              key,
              owners.flatMap(({ id, name }) => membersById.get(id)?.get(name) ?? []),
            );
          }
          const addUse = (node: Node, member: Member) => {
            let owner: Node | undefined;
            let label: string | undefined;
            let uses: MemberUse[] | undefined;
            for (let parent = node.parent; parent; parent = parent.parent) {
              if (isFunctionDeclaration(parent) || isVariableDeclaration(parent) || isMethodDeclaration(parent)) {
                owner = parent;
                label = parent.name?.getText();
              }
              if (isCallExpression(parent) || owner === parent || isPropertyAssignment(parent)) {
                uses = callers.get(candidateKey(parent));
                if (uses) {
                  break;
                }
              }
            }
            if (!uses) {
              const site = owner ?? node;
              const source = sourceOf(site);
              uses = [
                {
                  name: label || node.getText(),
                  source: { ...source, uri: `${pathToFileURL(source.file)}#L${source.line}` },
                  value: sourcePreview(site),
                },
              ];
            }
            for (const use of uses) {
              recordUse(member, use);
            }
          };
          const visit = (node: Node): void => {
            if (isTypeNode(node)) {
              return;
            }
            // Query modules also call their own functions directly, or through a namespace import.
            if (isCallExpression(node)) {
              const fn = unwrapExpression(node.expression);
              if (isIdentifier(fn) || (isPropertyAccessExpression(fn) && names.has(fn.name.text))) {
                const target = declaration(isIdentifier(fn) ? fn : fn.name);
                if (target) {
                  for (const member of byFunction.get(candidateKey(target)) ?? []) {
                    addUse(node, member);
                  }
                }
              }
            }
            const access = memberAccess(node);
            if (access?.key && names.has(access.key)) {
              const model = modelReceiver(access.receiver, rootEnv);
              const member = model && models.get(candidateKey(model.decl))?.get(access.key);
              if (member) {
                addUse(node, member);
              }
            }
            node.forEachChild(visit);
          };
          for (const file of readerPaths()) {
            if (!packages.has(packageOf(file))) {
              continue;
            }
            const module = projectForFile(file)?.program.getSourceFile(file);
            if (module) {
              visit(module);
            }
          }
        }

        function describe(target: Target): Graph {
          ensureRoots();
          // Walk declarations after the roots so that reached nodes retain their identities and provider selection.
          const walked = graph.definitions.length;
          const home = projectFor(rootNode);
          const { held, all } = packagesOf(target);
          /** What declares each node that the packages declare: a constant, a literal member, a default export or a CommonJS export. */
          const declaredAs = new Map<Node, number>();
          const declareAll = (files: string[]) => {
            for (const { declaration, value, label } of declaredBy(files, home)) {
              const env = scope(declaration, rootEnv);
              const id = nodeOf(value, env) ?? walk(value, env, label);
              if (id !== undefined) {
                declaredAs.set(declaration, id);
              }
            }
          };
          declareAll(filesOf(held));
          const owned = graph.definitions.length;
          declareAll(filesOf(new Set([...all].filter((directory) => !held.has(directory)))));
          settle();
          implementNeeds();
          indexMemberUses(declaredAs, all);
          // What the roots walked and no selection took out is wired. A target that is a package has no container, so what its own
          // packages declare is wired.
          const reachable = wiredFrom(roots ? owned : walked);
          // Code refers to a model or an error without wiring it, so what some code names is no less used for being wired by none.
          const referred = referredTo(
            new Map(
              [...declaredAs].filter(([, id]) => !reachable.has(id) && valueKinds.has(definitionAt(id)?.kind ?? "")),
            ),
            all,
          );
          const unused = graph.definitions
            .filter(({ id }) => !reachable.has(id) && !referred.has(id))
            .map(({ id }) => id);
          if (unused.length) {
            graph.unused = unused;
          }
          // A selection that another one excludes is decided for what it removes: its nodes are no longer undecided.
          const unresolved = unused.filter((id) => undecidedNodes.has(id) && !unavailableProviders.has(id));
          if (unresolved.length) {
            graph.unresolved = unresolved;
          }
          // Wire applies the decorations that the modules list, in the order that they list them, the first being the innermost.
          for (const id of providers.roots) {
            const decoration = definitionAt(id);
            const target = definitionAt(decoration?.sections?.find(({ name }) => name === "target")?.entries[0]?.id);
            if (decoration?.kind === "decoration" && target) {
              target.decorations.push(id);
            }
          }
          const inputs = new Set(graph.inputs);
          if (graph.inputs) {
            const effective = graph.inputs;
            const declared = [...inputSources.keys()].filter((id) => definitionAt(id));
            if (declared.length !== effective.length || declared.some((id, at) => id !== effective[at])) {
              graph.declaredInputs = declared;
            }
          }
          const entries = graph.definitions
            .filter(({ id }) => providers.roots.has(id) && !inputs.has(id))
            .map((node) => ({ name: nodeName(node), id: node.id }));
          for (const section of graph.composition ?? []) {
            for (const entry of section.entries) {
              if (entry.id !== undefined && !definitionAt(entry.id)) {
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
      let standaloneAnalysis: ReturnType<typeof createAnalysis> | undefined;
      const discoveryAnalysis = () => (standaloneAnalysis ??= createAnalysis(source, new Map()));
      const ranks = new Map<string, number>();
      const short = relative(root, file).replaceAll("\\", "/");
      /** The names that a declaration binds, in source order: its name, or those of the elements of its pattern, however deep. */
      const boundNames = (name: BindingName): string[] =>
        isIdentifier(name)
          ? [name.text]
          : name.elements.flatMap((element) =>
              isBindingElement(element) && element.name ? boundNames(element.name) : [],
            );
      /** The enclosing declaration that names a start, skipping those that bind no names, or the module when nothing does. */
      const startAnchor = (node: Node): string => {
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (isVariableDeclaration(parent)) {
            const names = boundNames(parent.name);
            if (names.length) {
              return names.join(", ");
            }
          }
          if (isExportAssignment(parent)) {
            return "default";
          }
        }
        return "(module)";
      };
      /**
       * The application that a start starts, which names a container with the file and the declaration that starts it: the identifier
       * that the outermost call is given as its first argument, as it is written. What is no identifier names none.
       */
      const startedApplication = (origin: Node): string => {
        const argument =
          isCallExpression(origin) && origin.arguments[0] ? unwrapExpression(origin.arguments[0]) : undefined;
        return argument && isIdentifier(argument) ? argument.text : "";
      };
      /**
       * A launch is identified by what names it in the source, apart from its own wiring, which a Plan of its container edits: the
       * declaration that starts it, the application that it starts, and its rank among the launches that share both. It is called
       * by the same parts: the application, or else the short path of its file, with the declaration beside it, and ` #n` for the
       * nth of the launches that share both, so a launch added elsewhere renames none.
       */
      const launchOf = (anchor: string, application: string) => {
        const sharing = `${anchor}\0${application}`;
        const rank = (ranks.get(sharing) ?? 0) + 1;
        ranks.set(sharing, rank);
        const name = texts.studio.containerName(application || shortPath(short), anchor, rank);
        return { name, invocation: { anchor, application, rank } };
      };
      const add = (
        node: Node,
        name: string,
        kind: DiscoveredKind,
        analysis: () => Analysis,
        invocation?: { anchor: string; application: string; rank: number },
        startupBody?: string,
      ) => {
        const loc = location(node);
        const target: Target = {
          application: {
            // A declaration's ID is set once its duplicate candidates are gone.
            id: invocation
              ? `static:${kind}:${short}:${encodeURIComponent(invocation.anchor)}:${encodeURIComponent(invocation.application)}:${invocation.rank}`
              : "",
            kind,
            name,
            file: short,
            line: loc.line,
            ...(invocation ? { launch: { file: short, name, anchor: invocation.anchor } } : {}),
          },
          position: node.getStart(),
          ...(startupBody !== undefined
            ? { startupBody, startupSource: sourcePreview(node), startupRange: declarationRange(node, node, node) }
            : {}),
        };
        targets.push(target);
        analyses.set(target, analysis);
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
        const scan = (current: Node): void => {
          if (
            isCallExpression(current) &&
            isPropertyAccessExpression(current.expression) &&
            isIdentifier(current.expression.expression) &&
            ["push", "unshift", "splice", "fill", "copyWithin"].includes(current.expression.name.text) &&
            declaration(current.expression.expression) === decl
          ) {
            changed = true;
          }
          if (
            isBinaryExpression(current) &&
            isElementAccessExpression(current.left) &&
            isIdentifier(current.left.expression) &&
            current.operatorToken.kind === SyntaxKind.EqualsToken &&
            declaration(current.left.expression) === decl
          ) {
            changed = true;
          }
          if (!changed) {
            current.forEachChild(scan);
          }
        };
        scan(decl.getSourceFile());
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
      const inClass = (node: Node): boolean => {
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (isClassLikeDeclaration(parent)) {
            return true;
          }
        }
        return false;
      };
      const isShortCircuitOperator = (op: SyntaxKind) =>
        isLogicalOperator(op) || op === SyntaxKind.QuestionQuestionToken;
      const shortCircuits = (operator: SyntaxKind, left: Node): boolean | undefined => {
        const state = literalState(left);
        if (!state) {
          return undefined;
        }
        return operator === SyntaxKind.QuestionQuestionToken
          ? !state.nullish
          : operator === SyntaxKind.BarBarToken
            ? state.truthy
            : !state.truthy;
      };
      const discoverCall = (
        call: Node,
        origin: Node,
        env: Environment,
        stack: Set<Node>,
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
            discoverCall(current.whenTrue, origin, env, stack, issues);
          }
          if (state?.truthy !== true) {
            discoverCall(current.whenFalse, origin, env, stack, issues);
          }
          if (!state) {
            issues.add(texts.analysis.wrapperControlFlow);
          }
          return;
        }
        if (isBinaryExpression(current)) {
          const op = current.operatorToken.kind;
          if (isShortCircuitOperator(op)) {
            const left = unwrapExpression(current.left);
            discoverCall(left, origin, env, stack, issues);
            const skip = shortCircuits(op, left);
            if (!skip) {
              if (skip === undefined) {
                issues.add(texts.analysis.wrapperControlFlow);
              }
              discoverCall(current.right, origin, env, stack, issues);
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
          current.arguments.forEach((argument) => {
            discoverCall(argument, origin, env, stack, issues);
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
        while (calleeEnv.size > 0 && isIdentifier(callee) && !visitedCallees.has(callee)) {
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
          const { name, invocation } = launchOf(startAnchor(origin), startedApplication(origin));
          add(
            origin,
            name,
            "app",
            () => createAnalysis(current.arguments[0]!, startupEnv, current.arguments[1], undefined, true),
            invocation,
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
            fn = unwrapExpression(returned.node);
            calleeEnv = returned.env;
          } else {
            break;
          }
        }
        if (
          !fn ||
          !(isArrowFunction(fn) || isFunctionExpression(fn) || isFunctionDeclaration(fn) || isMethodDeclaration(fn)) ||
          !fn.body ||
          inClass(fn)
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
        const follow = (expression: Node) => discoverCall(expression, origin, next, nested, issues);
        if (!isBlock(fn.body)) {
          follow(fn.body);
        } else {
          const visitStatement = (statement: Node): boolean => {
            if (isBreakStatement(statement) || isContinueStatement(statement)) {
              return true;
            } else if (isThrowStatement(statement)) {
              follow(statement.expression);
              return true;
            } else if (isReturnStatement(statement) && statement.expression) {
              follow(statement.expression);
              return true;
            } else if (isReturnStatement(statement)) {
              return true;
            } else if (isExpressionStatement(statement)) {
              follow(statement.expression);
              if (!next.size) {
                return false;
              }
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
                  if (!next.size) {
                    return;
                  }
                  if (isIdentifier(node)) {
                    const target = declaration(node);
                    if (target) {
                      next.delete(target);
                    }
                  } else {
                    node.forEachChild(invalidate);
                  }
                };
                expression.arguments.forEach(invalidate);
                if (!next.size) {
                  return false;
                }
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
                  follow(variable.initializer);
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
              follow(statement.expression);
              const start = switchStart(statement, next, (expression, uncertain) => {
                if (uncertain) {
                  issues.add(texts.analysis.wrapperControlFlow);
                }
                follow(expression);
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
              follow(condition);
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
              follow(statement.expression);
              if (!emptyIterable(statement.expression, next)) {
                issues.add(texts.analysis.wrapperControlFlow);
                visitStatement(statement.statement);
              }
            } else if (isWhileStatement(statement) || isForStatement(statement)) {
              if (isForStatement(statement) && statement.initializer) {
                if (isVariableDeclarationList(statement.initializer)) {
                  for (const variable of statement.initializer.declarations) {
                    if (variable.initializer) {
                      follow(variable.initializer);
                    }
                  }
                } else {
                  follow(statement.initializer);
                }
              }
              const condition = isWhileStatement(statement) ? statement.expression : statement.condition;
              if (condition) {
                follow(condition);
              }
              if (!condition || literalState(condition)?.truthy !== false) {
                issues.add(texts.analysis.wrapperControlFlow);
                const before = new Map(next);
                visitStatement(statement.statement);
                if (isForStatement(statement) && statement.incrementor && reachesIncrement(statement.statement)) {
                  follow(statement.incrementor);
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
      ): { kind: "flow" | "behavior"; composes?: Composition["composes"] } | undefined => {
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
            return { kind: "flow", composes: "provide" };
          }
          if (inputKinds.has(match.name) || match.name === "command" || match.name === "query") {
            return { kind: "flow" };
          }
        }
        if (match?.complete && match.package === "@openknot-ts/behavior") {
          if (match.name === "provideBehavior" || match.name === "standalone") {
            return { kind: "behavior", composes: match.name === "provideBehavior" ? "provide" : "standalone" };
          }
          if (match.name === "operation" || match.name === "model") {
            return { kind: "behavior" };
          }
        }
        const composed = composedApi(node);
        if (composed?.package === "@openknot-ts/flow" && composed.name === "expose") {
          return { kind: "flow" };
        }
        if (composed?.package === "@openknot-ts/behavior" && composed.name === "operation") {
          return { kind: "behavior" };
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
      /**
       * What a module defines at its top level: each constant that has a value, its literal members, the default export,
       * and each CommonJS export that the module finally has. Destructured bindings of factory calls are left out of the
       * unreached-primitives pass and resolved only when reached or as Flow/Behavior target roots.
       */
      const moduleValues = (module: SourceFile) => {
        const known = moduleValueCache.get(module);
        if (known) {
          return known;
        }
        const owner = projectFor(module);
        const commonJs = isCommonJs(owner, module) ? commonJsState(module, owner) : undefined;
        const effectiveExports = commonJs ? commonJsObjectExports(module, owner) : undefined;
        const commonJsEntries = [...(effectiveExports ?? [])].flatMap(([name, entry]) => {
          const resolved = commonJsEntryValue(owner, entry);
          return resolved ? [{ name, anchor: entry.anchor, origin: resolved.anchor, value: resolved.value }] : [];
        });
        const values = new Map<Node, ModuleValue>();
        const enumerate = (declaration: Node, entry: ModuleValue): void => {
          const value = unwrapExpression(entry.value);
          if (isObjectLiteralExpression(value)) {
            for (const property of value.properties) {
              if (isPropertyAssignment(property)) {
                enumerate(property, {
                  ...entry,
                  anchor: property.name,
                  name: propertyKey(property.name) ?? property.name.getText(),
                  value: property.initializer,
                });
              } else if (isSpreadAssignment(property)) {
                enumerate(property, { ...entry, value: property.expression });
              }
            }
          } else if (isArrayLiteralExpression(value)) {
            for (const [index, element] of value.elements.entries()) {
              enumerate(element, {
                ...entry,
                anchor: element,
                name: `${entry.name}[${index}]`,
                value: isSpreadElement(element) ? element.expression : element,
              });
            }
          } else {
            values.set(declaration, entry);
          }
        };
        const consider = (node: Node) => {
          const commonJsEntry = commonJsEntries.find((entry) => entry.anchor === node);
          const variable =
            isVariableDeclaration(node) &&
            node.initializer &&
            isVariableDeclarationList(node.parent) &&
            isVariableStatement(node.parent.parent) &&
            node.parent.parent.parent === module &&
            constantBinding(node);
          const literalInit =
            variable &&
            (isObjectLiteralExpression(unwrapExpression(node.initializer!)) ||
              isArrayLiteralExpression(unwrapExpression(node.initializer!)));
          const declared =
            (variable && (isIdentifier(node.name) || literalInit)) ||
            (isExportAssignment(node) && !node.isExportEquals && node.parent === module);
          if (!declared && !commonJsEntry) {
            return;
          }
          enumerate(node, {
            anchor: isVariableDeclaration(node) ? node.name : node,
            name: isVariableDeclaration(node) ? node.name.getText() : commonJsEntry ? commonJsEntry.name : "default",
            value: isVariableDeclaration(node)
              ? node.initializer!
              : commonJsEntry
                ? commonJsEntry.value
                : (node as ExportAssignment).expression,
            ...(commonJsEntry ? { commonJsEntry } : {}),
          });
        };
        for (const statement of module.statements) {
          if (isVariableStatement(statement)) {
            for (const declaration of statement.declarationList.declarations) {
              consider(declaration);
            }
          } else if (isExportAssignment(statement)) {
            consider(statement);
          }
        }
        for (const entry of commonJsEntries) {
          consider(entry.anchor);
        }
        moduleValueCache.set(module, values);
        return values;
      };
      /** Whether what a graph makes of a value is a node: a primitive, or a composition of them, or what a factory returns of either. */
      const makesDeclaredNode = (input: Node, env: Environment, visited = new Set<Node>()): boolean => {
        const node = unwrapExpression(input);
        if (visited.has(node)) {
          return false;
        }
        visited.add(node);
        const match = apiCall(node);
        if (match) {
          return makesNode(match) && match.complete;
        }
        if (composedApi(node)) {
          return true;
        }
        const returned = isCallExpression(node) ? discoveryAnalysis().followCall(node, env) : undefined;
        return !!returned && makesDeclaredNode(returned.node, returned.env, visited);
      };
      /** The primitives that a module declares at its top level and never reassigns, which each have a node. */
      const declaredIn = (module: SourceFile): Declared[] => {
        const known = declaredCache.get(module);
        if (known) {
          return known;
        }
        const found = [...moduleValues(module)].flatMap(([declaration, { value, name }]) => {
          if (!makesDeclaredNode(value, new Map())) {
            return [];
          }
          const match = apiCall(value);
          return [
            {
              declaration,
              value,
              label: name,
              ...(match ? { api: { package: match.package, name: match.name } } : {}),
            },
          ];
        });
        declaredCache.set(module, found);
        return found;
      };
      /** What the files of a project declare, where types can be compared. */
      const declaredInProject = (owner: Project): Declared[] => {
        const known = declaredInProjects.get(owner);
        if (known) {
          return known;
        }
        const found = [...workspaceFiles].flatMap((file) => {
          const module = projectForFile(file) === owner ? owner.program.getSourceFile(file) : undefined;
          return module ? declaredIn(module) : [];
        });
        declaredInProjects.set(owner, found);
        return found;
      };
      /**
       * A model or error is used when a production source consumes its binding. CommonJS
       * reads follow the effective runtime member, and literals retain their owning constant.
       */
      const referredTo = (wanted: Map<Node, number>, packages: ReadonlySet<string>): Set<number> => {
        const found = new Set<number>();
        if (!wanted.size) {
          return found;
        }
        const constants = new Map<string, number[]>();
        for (const [declaration, id] of wanted) {
          const entry = moduleValues(declaration.getSourceFile()).get(declaration)?.commonJsEntry;
          const key = candidateKey(constantOf(entry?.origin ?? declaration));
          const ids = constants.get(key) ?? [];
          ids.push(id);
          constants.set(key, ids);
        }
        /** The wanted primitives that a declaration is of, or that its origin is of when it is a workspace file's. */
        const wantedIn = ({ key, origin }: ReturnType<typeof readerBinding>) =>
          constants.get(key) ?? (origin === undefined ? undefined : constants.get(origin));
        const symbolFor = (owner: Project, node: Node) =>
          isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? shorthandValue(owner, node.parent)
            : symbolAt(owner, node);
        const resolveSymbol = (
          owner: Project,
          symbol: TypeScriptSymbol | undefined,
          declared = declarationsOf(symbol),
        ) => {
          // In JavaScript the checker makes a destructured binding an alias of what it requires. The binding is what the reader
          // wrote, so it is the one source of which member is read: a write to it changes what is read, and the alias target
          // has no declarations for a renamed member, a member with a default value, or a member of a `.cjs` barrel.
          return symbol && symbol.flags & SymbolFlags.Alias && !declared.some((decl) => isBindingElement(decl))
            ? declarationsOf(aliasTarget(owner, symbol))
            : declared;
        };
        type Required = { file: string; project: Project };
        const required = (input: Node, seen?: Set<Node>): Required | undefined => {
          const node = unwrapExpression(input);
          if (!isCallExpression(node) && !isIdentifier(node)) {
            return undefined;
          }
          const owner = projectFor(node);
          if (isCallExpression(node)) {
            const specifier = moduleRequireSpecifier(owner, node);
            if (specifier === undefined) {
              return undefined;
            }
            const importer = node.getSourceFile().fileName;
            const probe = commonjsModule(owner, importer, specifier);
            const file = probe?.runtime ?? resolveRuntime(owner, importer, specifier, "require");
            return file ? { file, project: probe?.project ?? owner } : undefined;
          }
          const decl = symbolFor(owner, node)?.declarations[0]?.resolve();
          if (decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            const visited = seen ?? new Set<Node>();
            if (visited.has(decl)) {
              return undefined;
            }
            visited.add(decl);
            return required(decl.initializer, visited);
          }
          if (
            decl &&
            isImportEqualsDeclaration(decl) &&
            !decl.isTypeOnly &&
            isExternalModuleReference(decl.moduleReference)
          ) {
            const literal = decl.moduleReference.expression;
            const symbol = literal && symbolAt(owner, literal);
            const file = literal && isStringLiteral(literal) && symbol && runtimeRequire(literal, symbol);
            return file ? { file, project: owner } : undefined;
          }
          return undefined;
        };
        const access = (node: Node) =>
          isPropertyAccessExpression(node)
            ? node.name.text
            : isElementAccessExpression(node)
              ? elementKey(node.argumentExpression)
              : undefined;
        /** The object that a node reads a member of, and the member: `object.name`, `object[key]`, or a binding of a destructuring of the object. */
        const memberRead = (node: Node): { object: Node; name: string | undefined } | undefined => {
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            return { object: node.expression, name: access(node) };
          }
          if (!isBindingElement(node)) {
            return undefined;
          }
          // A pattern inside a pattern reads the member of the outermost one, by the binding that is read.
          const root = bindingRoot(node);
          const element = root?.element;
          const variable = root?.variable;
          const key = element && (element.propertyName ?? element.name);
          return element &&
            variable &&
            key &&
            !element.dotDotDotToken &&
            isObjectBindingPattern(element.parent) &&
            variable.initializer &&
            constantBinding(node)
            ? {
                object: variable.initializer,
                name: isComputedPropertyName(key) ? elementKey(key.expression) : propertyKey(key),
              }
            : undefined;
        };
        const requiredMember = (node: Node) => {
          const read = memberRead(node);
          const target = read && required(read.object);
          return read && target && read.name !== undefined ? { target, name: read.name } : undefined;
        };
        const within = (node: Node, container: Node) =>
          node.getSourceFile().fileName === container.getSourceFile().fileName &&
          container.getStart() <= node.getStart() &&
          node.getEnd() <= container.getEnd();
        const mark = (declaration: Node) => {
          const ids = wantedIn(readerBinding(declaration));
          for (const id of ids ?? []) {
            found.add(id);
          }
          return ids !== undefined;
        };
        const readDeclaration = (decl: Node, seen: Set<Node>, visited: Set<Node>): void => {
          // A declaration is read once for each reader, whichever way a cycle of re-exports leads back to it.
          if (visited.has(decl)) {
            return;
          }
          visited.add(decl);
          if (mark(decl)) {
            return;
          }
          if (isExportAssignment(decl)) {
            read(decl.expression, seen, visited);
          } else if (isVariableDeclaration(decl) && decl.initializer && constantBinding(decl)) {
            const member = requiredMember(unwrapExpression(decl.initializer));
            if (member) {
              readExport(member.target, member.name, seen, visited);
            }
          } else if (isBindingElement(decl)) {
            // A binding of a destructuring reads a member of what it destructures.
            const member = requiredMember(decl);
            if (member) {
              readExport(member.target, member.name, seen, visited);
            }
          }
        };
        function readExport(
          target: Required,
          name: string,
          seen: Set<Node>,
          visited: Set<Node>,
          forwarded = new Set<string>(),
        ): void {
          const key = commonJsObjectKey(target.file, name);
          if (forwarded.has(key)) {
            return;
          }
          forwarded.add(key);
          const owner = projectForFile(target.file) ?? target.project;
          const module = owner.program.getSourceFile(target.file);
          if (!module) {
            return;
          }
          if (isCommonJs(owner, module)) {
            const state = commonJsState(module, owner);
            const entries = commonJsObjectExports(module, owner);
            const entry = entries.get(name);
            if (entry?.unreadable) {
              return;
            }
            const next =
              entry?.forwarded ??
              (!entry && state.forwarded && !state.forwarded.touched.has(name)
                ? { file: state.forwarded.file, name }
                : undefined);
            if (next) {
              readExport({ file: next.file, project: owner }, next.name, seen, visited, forwarded);
              return;
            }
            const value = commonJsEntryValue(owner, entry);
            if (value && !value.undefinedValue && !value.emittedMarker) {
              if (!mark(value.anchor)) {
                read(value.captured ?? value.value, seen, visited);
              }
              return;
            }
            if (commonJsShadowsExport(state, entries, name)) {
              return;
            }
          }
          const symbol = symbolAt(owner, module);
          const exported = symbol && moduleExports(owner, symbol).find((item) => item.name === name);
          if (symbol && exported && runtimeExport(owner, symbol, exported)) {
            for (const decl of resolveSymbol(owner, exported)) {
              readDeclaration(decl, seen, visited);
            }
          }
        }
        function read(input: Node, seen: Set<Node>, visited: Set<Node>): boolean {
          const node = unwrapExpression(input);
          if (
            seen.has(node) ||
            !(isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node))
          ) {
            return false;
          }
          seen.add(node);
          const member = requiredMember(node);
          if (member) {
            readExport(member.target, member.name, seen, visited);
            return true;
          }
          const name = isPropertyAccessExpression(node) ? node.name : node;
          if (!isIdentifier(name)) {
            return false;
          }
          if (name === node && !isReaderName(name)) {
            return false;
          }
          const owner = projectFor(node);
          const symbol = symbolFor(owner, name);
          const declared = declarationsOf(symbol);
          // A use within the declaration of a model or an error that is wanted is no use of it, whichever declaration of the symbol
          // that is: the type that a model declares for itself, or a member of a literal that reads a member of its own, says
          // nothing of the model being used. A binding of the reader that merely holds one is not wanted, and is followed.
          if (
            declared.some((decl) => wantedIn(readerBinding(decl))) &&
            declared.some((decl) => within(name, readerBinding(decl).constant))
          ) {
            return false;
          }
          if (symbol && symbol.flags & SymbolFlags.Alias) {
            const reference = commonJsReference(owner, symbol);
            if (reference && typeof reference.member === "string") {
              readExport(
                { file: reference.source.fileName, project: reference.project },
                reference.member,
                seen,
                visited,
              );
              return true;
            }
          }
          for (const decl of resolveSymbol(owner, symbol, declared)) {
            readDeclaration(decl, seen, visited);
          }
          return false;
        }
        const forwarding = (input: Node): boolean => {
          const node = unwrapExpression(input);
          if (isIdentifier(node)) {
            return true;
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            return access(node) !== undefined && forwarding(node.expression);
          }
          return isCallExpression(node) && moduleRequireSpecifier(projectFor(node), node) !== undefined;
        };
        for (const file of readerPaths()) {
          if (!packages.has(packageOf(file))) {
            continue;
          }
          const owner = projectForFile(file);
          const module = owner?.program.getSourceFile(file);
          if (!module || !owner) {
            continue;
          }
          indexSymbols(owner, module, "readers");
          const assignments = isCommonJs(owner, module) ? commonJsState(module, owner).exportAssignments : undefined;
          for (const statement of module.statements) {
            if (
              isImportDeclaration(statement) ||
              isImportEqualsDeclaration(statement) ||
              isExportDeclaration(statement)
            ) {
              continue;
            }
            const seen = new Set<Node>();
            const visited = new Set<Node>();
            const visit = (node: Node): void => {
              if (isExportAssignment(node) || (isBinaryExpression(node) && assignments?.has(node))) {
                const value = isExportAssignment(node) ? node.expression : node.right;
                if (!forwarding(value)) {
                  visit(value);
                }
                return;
              }
              if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
                const target = unwrapExpression(node.left);
                if (isIdentifier(target) || isPropertyAccessExpression(target) || isElementAccessExpression(target)) {
                  if (isPropertyAccessExpression(target) || isElementAccessExpression(target)) {
                    visit(target.expression);
                  }
                  if (isElementAccessExpression(target)) {
                    visit(target.argumentExpression);
                  }
                  visit(node.right);
                  return;
                }
              }
              if (
                isVariableDeclaration(node) &&
                node.initializer &&
                (required(node.initializer) || requiredMember(unwrapExpression(node.initializer)))
              ) {
                visit(node.name);
                return;
              }
              if (!read(node, seen, visited)) {
                node.forEachChild(visit);
              }
            };
            visit(statement);
          }
        }
        return found;
      };
      /**
       * What the files declare, in their order. A walk reaches a declaration in the project of the entry, so a file that this
       * project has is read there, and one that it does not is read in its own.
       */
      const declaredBy = (files: string[], home: Project): Declared[] =>
        files.flatMap((file) => {
          const module = home.program.getSourceFile(file) ?? projectForFile(file)?.program.getSourceFile(file);
          return module ? declaredIn(module) : [];
        });
      const calls = new Map<CallExpression, boolean>();
      const values = moduleValues(source);
      // Calls enter their wrappers through discoverCall. Only a final CommonJS export can be a root inside a function.
      const exportingFunctions = new Set<Node>();
      for (const [node, value] of values) {
        if (value.commonJsEntry) {
          for (let parent = node.parent; parent; parent = parent.parent) {
            if (isFunctionLikeDeclaration(parent)) {
              exportingFunctions.add(parent);
            }
          }
        }
      }
      const visit = (node: Node, inFunction = false, uncertain = false, withinClass = false): void => {
        if (isCallExpression(node) && node.questionDotToken && literalState(node.expression)?.nullish === true) {
          return;
        }
        if (isSwitchStatement(node)) {
          visit(node.expression, inFunction, uncertain, withinClass);
          const start = switchStart(node, new Map(), (expression, possible) =>
            visit(expression, inFunction, uncertain || possible, withinClass),
          );
          if (start !== undefined) {
            if (start >= 0) {
              for (const clause of node.caseBlock.clauses.slice(start)) {
                for (const statement of clause.statements) {
                  visit(statement, inFunction, uncertain, withinClass);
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
              visit(statement, inFunction, true, withinClass);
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
            visit(statement, inFunction, uncertain, withinClass);
            if (abrupt(statement)) {
              break;
            }
          }
          return;
        }
        if (isTryStatement(node)) {
          visit(node.tryBlock, inFunction, uncertain, withinClass);
          if (node.catchClause && mayThrow(node.tryBlock)) {
            visit(node.catchClause.block, inFunction, true, withinClass);
          }
          if (node.finallyBlock) {
            visit(node.finallyBlock, inFunction, uncertain, withinClass);
          }
          return;
        }
        if (isForStatement(node)) {
          if (node.initializer) {
            visit(node.initializer, inFunction, uncertain, withinClass);
          }
          if (node.condition) {
            visit(node.condition, inFunction, uncertain, withinClass);
          }
          const state = node.condition ? literalState(node.condition) : { truthy: true };
          if (state?.truthy !== false) {
            visit(node.statement, inFunction, uncertain || !state, withinClass);
            if (node.incrementor && reachesIncrement(node.statement)) {
              visit(node.incrementor, inFunction, uncertain || !state, withinClass);
            }
          }
          return;
        }
        if (isForOfStatement(node)) {
          visit(node.expression, inFunction, uncertain, withinClass);
          if (emptyIterable(node.expression)) {
            return;
          }
          visit(node.statement, inFunction, true, withinClass);
          return;
        }
        if (isWhileStatement(node) && literalState(node.expression)?.truthy === false) {
          visit(node.expression, inFunction, uncertain, withinClass);
          return;
        }
        if (isIfStatement(node)) {
          const condition = unwrapExpression(node.expression);
          const state = literalState(condition);
          if (state) {
            visit(node.expression, inFunction, uncertain, withinClass);
            const branch = state.truthy ? node.thenStatement : node.elseStatement;
            if (branch) {
              visit(branch, inFunction, uncertain, withinClass);
            }
            return;
          }
          visit(node.expression, inFunction, uncertain, withinClass);
          visit(node.thenStatement, inFunction, true, withinClass);
          if (node.elseStatement) {
            visit(node.elseStatement, inFunction, true, withinClass);
          }
          return;
        }
        if (isBinaryExpression(node)) {
          const op = node.operatorToken.kind;
          if (isShortCircuitOperator(op)) {
            const skip = shortCircuits(op, node.left);
            visit(node.left, inFunction, uncertain, withinClass);
            if (!skip) {
              visit(node.right, inFunction, uncertain || skip === undefined, withinClass);
            }
            return;
          }
        }
        if (isConditionalExpression(node)) {
          const state = literalState(node.condition);
          visit(node.condition, inFunction, uncertain, withinClass);
          if (state?.truthy !== false) {
            visit(node.whenTrue, inFunction, uncertain || !state, withinClass);
          }
          if (state?.truthy !== true) {
            visit(node.whenFalse, inFunction, uncertain || !state, withinClass);
          }
          return;
        }
        if (isCallExpression(node) && !inFunction && !withinClass) {
          calls.set(node, uncertain);
        }
        // A module defines what it declares at its top level. A Flow or a Behavior is a root where it is, exported or not.
        const bindingName = isBindingElement(node) && node.name && isIdentifier(node.name) ? node.name : undefined;
        const bindingOwner = bindingName && bindingRoot(node)?.variable;
        let bound: { node: Node; env: Environment } | undefined;
        if (
          !inFunction &&
          bindingOwner?.initializer &&
          isVariableDeclarationList(bindingOwner.parent) &&
          isVariableStatement(bindingOwner.parent.parent) &&
          bindingOwner.parent.parent.parent === source &&
          constantBinding(node)
        ) {
          const bindings: Environment = new Map();
          bindParameter(bindingOwner, bindingOwner.initializer, new Map(), bindings, discoveryAnalysis().followCall);
          bound = bindings.get(node);
        }
        const top = values.get(node);
        const commonJsEntry = top?.commonJsEntry;
        if ((top && (!inFunction || commonJsEntry)) || bound) {
          const value = bound?.node ?? top!.value;
          const anchor = bound && bindingName ? bindingName : top!.anchor;
          const name = bound && bindingName ? bindingName.text : top!.name;
          const valueEnv = bound?.env ?? new Map();
          const root = standaloneRoot(value, valueEnv);
          if (root) {
            const { kind, composes } = root;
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
            if (composes) {
              add(anchor, name, kind, () => createAnalysis(value, valueEnv, undefined, name));
              candidates.push({ kind, declaration: node, origin, composes, target: targets.at(-1)! });
            } else if (!aliasedValue(unwrapExpression(bound ? bindingOwner!.initializer! : value))) {
              // A name or a member of what is made elsewhere is an alias, which declares nothing.
              candidates.push({
                kind,
                declaration: node,
                origin,
                value,
                env: bound?.env,
                label: name,
                analyzeGroup: (members) => {
                  const shared: Environment = new Map();
                  return createAnalysis(value, shared, undefined, undefined, false, members);
                },
              });
            }
          }
        }
        const fn = isFunctionLikeDeclaration(node);
        if (fn && !exportingFunctions.has(node)) {
          return;
        }
        const nestedClass = withinClass || isClassLikeDeclaration(node);
        node.forEachChild((child) => visit(child, inFunction || fn, uncertain, nestedClass));
      };
      visit(source);
      moduleCalls.set(source, calls);
      indexCallSymbols(project, calls.keys());
      for (const [node, uncertain] of calls) {
        const start = targets.length;
        const issues = new Set<string>();
        if (uncertain) {
          issues.add(texts.analysis.controlFlow);
        }
        discoverCall(node, node, new Map(), new Set(), issues);
        if (issues.size) {
          for (let i = start; i < targets.length; i++) {
            launchIssues.set(targets[i]!, issues);
          }
        }
      }
    }
    // A declaration that another one aliases is one candidate: the one that is its own origin, else the first in the source.
    const byOrigin = new Map<string, Standalone>();
    for (const entry of candidates) {
      const key = candidateKey(entry.origin);
      const prior = byOrigin.get(key);
      if (!prior || (candidateKey(entry.declaration) === key && candidateKey(prior.declaration) !== key)) {
        byOrigin.set(key, entry);
      }
    }
    const declared = candidates.filter((entry) => byOrigin.get(candidateKey(entry.origin)) === entry);
    // A declaration and its alias are one candidate, so ordinals count what remains.
    const ordinals = new Map<string, number>();
    for (const entry of candidates) {
      if (!entry.composes) {
        continue;
      }
      const { application } = entry.target;
      if (!declared.includes(entry)) {
        targets.splice(targets.indexOf(entry.target), 1);
        continue;
      }
      const key = `${application.kind}:${application.file}:${encodeURIComponent(application.name)}`;
      const ordinal = (ordinals.get(key) ?? 0) + 1;
      ordinals.set(key, ordinal);
      application.id = `static:${key}:${ordinal}`;
      // Its ID keeps the name of the declaration, which tells the compositions of a package apart.
      if (entry.composes === "provide") {
        application.name = packageLabel(packageOf(entry.declaration.getSourceFile().fileName));
      }
    }
    // A package that declares roots which no composition of its own gathers is a target of its own, whatever it exports.
    const inPackage = new Map<string, Loose[]>();
    const provided = new Set<string>();
    for (const entry of declared) {
      const directory = packageOf(entry.declaration.getSourceFile().fileName);
      if (entry.composes === "provide") {
        provided.add(`${directory}\0${entry.kind}`);
      } else if (!entry.composes) {
        const members = inPackage.get(directory) ?? [];
        members.push(entry);
        inPackage.set(directory, members);
      }
    }
    for (const [directory, members] of inPackage) {
      const kind = members.some((member) => member.kind === "flow") ? "flow" : "behavior";
      if (provided.has(`${directory}\0${kind}`)) {
        continue;
      }
      const manifest = join(directory, "package.json");
      const file = existsSync(manifest) ? relative(root, manifest).replaceAll("\\", "/") : ".";
      const target: Target = {
        application: {
          // It is no more of its kind than of any: the Behavior that gains a query is the same target, as a Flow.
          id: `static:package:${file}:module`,
          kind,
          name: packageLabel(directory),
          file,
          line: 1,
        },
      };
      analyses.set(target, () => members[0]!.analyzeGroup(members));
      targets.push(target);
    }
    const sorted = targets.sort(targetOrder);
    const launches = sorted.filter((target) => target.application.kind === "app");
    /**
     * The containers of a Flow: the launches that wire a node of its own, and those that an unresolved selection may have taken it from.
     * Its own are its roots and what its package declares. What it only depends on, such as an error of the framework, is every Flow's.
     */
    const containersOf = (target: Target): ContainerMatch[] => {
      if (target.application.kind !== "flow") {
        return [];
      }
      const flow = describe(target);
      const flowUnused = new Set(flow.unused);
      const roots = new Set(flow.composition?.find(({ name }) => name === "providers")?.entries.map(({ id }) => id));
      const directory = declaringPackage(target);
      const own = flow.definitions.filter(
        ({ id, location }) =>
          !flowUnused.has(id) && (roots.has(id) || (location !== undefined && packageOf(location.file) === directory)),
      );
      const flowNodes = new Set(own.flatMap((node) => nodeIdentity(node, undefined) ?? []));
      return launches.flatMap((launch) => {
        const graph = describe(launch);
        const unused = new Set(graph.unused);
        const unresolved = new Set(graph.unresolved);
        const matched = graph.definitions.filter((node) => flowNodes.has(nodeIdentity(node, undefined) ?? ""));
        const ambiguous = matched.some(({ id }) => unresolved.has(id));
        return ambiguous || matched.some(({ id }) => !unused.has(id))
          ? [{ target: launch, ...(ambiguous ? { ambiguous: true as const } : {}) }]
          : [];
      });
    };
    return await use(sorted, describe, importersOf, inspect, containersOf, inputs, running);
  } finally {
    snapshot.dispose();
    api.close();
  }
}
