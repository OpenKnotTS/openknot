import { Inputs, isScriptSource } from "./analysis-inputs.ts";
import type { Stamp } from "./analysis-inputs.ts";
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
  writtenBinding,
} from "./api-symbols.ts";
import type { CommonJsReference } from "./api-symbols.ts";
import {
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
  moduleSource as symbolSource,
  requiredFile,
  runtimeOf,
} from "./commonjs-snapshot.ts";
import type { Runtime } from "./commonjs-snapshot.ts";
import { startCompiler } from "./compiler.ts";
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
import { nodeIdentity, placesOf } from "./identity.ts";
import { dependencyFields, dependencyOn, inOpenKnotScope, readManifest, workspaceDependencies } from "./manifest.ts";
import { isMissing } from "./missing.ts";
import { packageReach } from "./package-reach.ts";
import { shortPath } from "./short-path.ts";
import { mappedSourceFile } from "./source-map.ts";
import {
  constant,
  declarationIdentity,
  forEachWriteTarget,
  isPrototypeSetter,
  memberKey,
  nameKey,
  qualifiedDeclaration,
  singleReturn,
  singleVariableStatement,
  unwrapExpression,
  writeTarget,
} from "./syntax.ts";
import type { Constant } from "./syntax.ts";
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
import type {
  BinaryExpression,
  BreakStatement,
  CallExpression,
  ContinueStatement,
  DoStatement,
  ForInStatement,
  ForOfStatement,
  ForStatement,
  SwitchStatement,
  ThrowStatement,
  WhileStatement,
} from "typescript/unstable/ast";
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
  isForInStatement,
  isForStatement,
  isDoStatement,
  isLabeledStatement,
  isSourceFile,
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
  isStringLiteral,
  isNumericLiteral,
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
  ElementAccessExpression,
  ExportAssignment,
  Expression as TypeScriptExpression,
  FunctionLikeDeclaration,
  Node,
  ObjectLiteralExpression,
  PropertyAccessExpression,
  SourceFile,
  VariableDeclaration,
} from "typescript/unstable/ast";
import { SignatureKind, SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import type { Project, Symbol as TypeScriptSymbol, Type } from "typescript/unstable/sync";

type Environment = Map<Node, { node: Node; env: Environment }>;
type ObjectProperty = {
  node: Node;
  env: Environment;
  /** A member that something else than its own literal gives. A plain one has no expression, and is known to be no definition. */
  captured?: { key: string; value?: Node; plain?: true };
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
const itself = (names: Iterable<string>) => [...names].map((name) => [name, name] as const);
/** The primitives that are nodes of a graph, by their packages, and the kind of the node that each makes. */
const nodeKinds = new Map<string, ReadonlyMap<string, string>>([
  [
    "@openknot-ts/flow",
    new Map([
      ...itself(["command", "query", "guard", ...inputKinds, "publisher", "writer"]),
      ["hook", "flow-hook"],
      ["unitOfWork", "unit-of-work"],
      ["actorResolver", "unit"],
    ]),
  ],
  ["@openknot-ts/behavior", new Map(itself(["operation", "reader", "capability", "model", "error"]))],
  [
    "@openknot-ts/wire",
    new Map([...itself(["unit", "resource", "hook", "config", "plug"]), ["decorate", "decoration"]]),
  ],
]);
type Api = { package: string; name: string };
/** The kind of the node that a call of OpenKnot makes, when it is a primitive that makes one. */
const kindOf = (api: Api) => nodeKinds.get(api.package)?.get(api.name);
/** What each function that composes a module accepts in its sources, as Wire checks it: definitions by their kinds, and compositions of a primitive. */
const composers = [
  {
    package: "@openknot-ts/flow",
    name: "provideFlow",
    kinds: new Set([...inputKinds, "publisher", "reader", "writer", "unit"]),
    compositions: new Set(["expose", "reader", "writer"]),
  },
  {
    package: "@openknot-ts/behavior",
    name: "provideBehavior",
    kinds: new Set(["operation", "unit"]),
    compositions: new Set(["operation"]),
  },
  {
    package: "@openknot-ts/wire",
    name: "providePlugs",
    kinds: new Set(["plug", "decoration", "unit", "resource"]),
    compositions: new Set<string>(),
  },
] as const;
type Composer = (typeof composers)[number];
const composerOf = (api: Api) => composers.find((one) => one.package === api.package && one.name === api.name);
const isApi = (api: Api | undefined, name: "behavior" | "flow" | "wire", ...names: string[]) =>
  api?.package === `@openknot-ts/${name}` && names.includes(api.name);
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

const skippedNames = ["node_modules", "dist", "build", "coverage"];
const isDeclarationFile = (name: string) => /\.d\.[cm]?ts$/.test(name);
const isSourceName = (name: string) => /\.[cm]?tsx?$/.test(name);
const isWorkspaceName = (name: string) => !name.startsWith(".") && name !== "node_modules";
/** Whether a file of the workspace may define a target or read what one has: neither what is built nor a test does. */
const targetSource = (file: string) => {
  const parts = file.split(sep);
  return !isDeclarationFile(file) && !isTestFile(parts) && !parts.some((part) => skippedNames.includes(part));
};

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
      if (isMissing(error) && dir !== root) {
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
        if (!isMissing(error)) {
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

/** The `exports.name` that an expression of a CommonJS module is. */
const exportsMember = (node: Node) =>
  isPropertyAccessExpression(node) && isIdentifier(node.expression) && node.expression.text === "exports"
    ? node
    : undefined;
/** The `exports.name` that an assignment writes, and the value that it gives it. */
const assignedExport = (node: Node) => {
  const target =
    isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken
      ? exportsMember(unwrapExpression(node.left))
      : undefined;
  return target && { target, name: target.name.text, value: (node as BinaryExpression).right };
};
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
  /** How Node loads the files of the snapshot. */
  runtime: Runtime;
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

/** A target that a read of a part of the workspace does not hold: it is described by a read that holds the packages that it is of. */
export class Uncovered extends Error {
  /** The IDs of the targets that are asked for. */
  readonly targets: string[];
  constructor(targets: string[]) {
    super(`Not read: ${targets.join(", ")}`);
    this.targets = targets;
  }
}

/**
 * Whether what was read from targets still holds, when these paths are not what they were then: the targets are there, and no
 * package that one of them is described from has a path among them.
 */
export type Holds = (from: readonly string[], changed: readonly Readonly<Stamp>[] | undefined) => boolean;

/** What a workspace was read as last, for a read of what changed since: the rest of it is taken as it was read then. */
export type ReadBefore = {
  /** The targets that it had. */
  targets: Target[];
  /** The paths that are not what they were when they were read, each as it was then. */
  changed: readonly Readonly<Stamp>[];
  /** The IDs of the targets that this read is to describe, whatever changed. */
  wanted(holds: Holds): Iterable<string>;
};

/** What a read says of the part of the workspace that it holds. */
export type Scope = {
  /** Whether the read holds every package of the workspace. */
  whole: boolean;
  /** Whether the read holds everything that a target is described from. */
  covers(target: Target): boolean;
  /** The launches that can be containers of a Flow: those that can hold a node of its own. One that the read does not hold is `Uncovered`. */
  candidates(target: Target): Target[];
  holds: Holds;
};

/**
 * Discover targets, then describe whichever ones the caller needs while the snapshot is open. Only declarations are analyzed: no
 * workspace module is imported or evaluated. With what the workspace was read as `before`, only the packages that a change can be
 * seen in are read, and those that the targets it wants are described from: the targets of the others are as they were.
 */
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
    scope: Scope,
  ) => T | Promise<T>,
  before?: ReadBefore,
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
  const workspaceFiles = new Set(files);
  const index = targetIndex(files, inputs);
  const { importers, generatedModule } = index;
  const { packages } = index.runtime;
  let analysis: ReturnType<typeof analysisSnapshot> | undefined;
  const snapshotFor = () =>
    (analysis ??= analysisSnapshot(
      [...new Set([...openFiles, ...readerPaths().filter((file) => !isSourceName(file))])],
      inputs,
      index,
    ));
  const projectForFile = (file: string) => snapshotFor().projectForFile(file);
  /** A compiler that nothing has needed yet is started when it is. */
  const running = () => analysis?.running() ?? true;
  const workspaceSourcesSet = new Set(workspacePaths);
  const workspaceRoot = resolve(root);
  const inWorkspace = (path: string) => path === workspaceRoot || path.startsWith(workspaceRoot + sep);
  /**
   * The package that a file belongs to: the folder of its nearest manifest, and for a file of the workspace that no manifest of it is
   * above, the workspace folder. A file outside the workspace (of a package that the workspace uses) is of the package that it is.
   */
  const packageOf = (file: string) => {
    const directory = packages.directory(dirname(file));
    if (directory !== undefined && (inWorkspace(directory) || !inWorkspace(file))) {
      return directory;
    }
    return inWorkspace(file) ? workspaceRoot : dirname(file);
  };
  /** What a target that is of a whole package is called: the name of the package without its scope, or its folder's when it has none. */
  const packageLabel = (directory: string): string => {
    const name = packages.manifest(directory)?.name;
    return typeof name === "string" ? name.replace(/^@[^/]+\//, "") : basename(directory);
  };
  /** The files of the workspace that are of these packages. */
  const filesOf = (packages: ReadonlySet<string>) =>
    [...workspaceFiles].filter((file) => packages.has(packageOf(file)));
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
  const reach = packageReach({
    root: workspaceRoot,
    packageOf,
    leads: index.leads,
    configured: index.configured,
    dependencies,
    closure,
    packages: workspacePackages,
  });
  /** Whether what was read from targets of a catalogue holds after a change (see `Holds`). */
  const holdsIn =
    (catalogue: readonly Target[]): Holds =>
    (from, changed) => {
      const touched = changed && reach.touched(changed);
      return (
        !!touched &&
        from.length > 0 &&
        from.every((id) => {
          const target = catalogue.find(({ application }) => application.id === id);
          return !!target && [...reach.of(declaringPackage(target))].every((directory) => !touched.has(directory));
        })
      );
    };
  /**
   * The packages that are read, or nothing when all of them are: those that what changed can be seen in and that can have a
   * target, with what they can be changed by, and those that the targets which are wanted are described from. A change that
   * cannot be placed, and a workspace that was not read before, is a read of all of it.
   */
  const region = ((): ReadonlySet<string> | undefined => {
    const touched = before && sources.dependencies && reach.touched(before.changed);
    if (!before || !touched) {
      return undefined;
    }
    const declaring = new Map(before.targets.map((target) => [target.application.id, declaringPackage(target)]));
    const bearing = new Set([...index.possibleRoots.map(packageOf), ...declaring.values()]);
    const found = reach.held([...reach.holders(touched)].filter((directory) => bearing.has(directory)));
    for (const id of before.wanted(holdsIn(before.targets))) {
      for (const directory of reach.of(declaring.get(id) ?? "")) {
        found.add(directory);
      }
    }
    found.delete("");
    return found;
  })();
  const inRegion = (file: string) => !region || region.has(packageOf(file));
  const openFiles = index.openFiles.filter(inRegion);
  const possibleRoots = index.possibleRoots.filter(inRegion);
  let readers: string[] | undefined;
  const readerPaths = () =>
    (readers ??= sources.scripts
      .filter(
        (file) =>
          isScriptSource(file) &&
          targetSource(relative(root, file)) &&
          inRegion(file) &&
          (isSourceName(file) || !generatedModule(file)?.hasMap),
      )
      .sort());
  /** The workspace module that the map of a generated one names. */
  const mappedSource = (generated: string, code?: string) => {
    const map = generatedModule(generated, code)?.map;
    return map && mappedSourceFile(map.mapFile, map.data);
  };
  // The declarations that a project emits: the source that its configuration emits each file from, when it is one. That is enough to
  // count who refers to a source, and not to say what a node is: another configuration, or a build before it changed, writes there too.
  let outputs: Map<string, string | undefined> | undefined;
  const outputIndex = () => {
    if (!outputs) {
      outputs = new Map();
      for (const file of openFiles.filter((path) => !isDeclarationFile(path))) {
        const project = projectForFile(file);
        const options = project?.compilerOptions;
        const declares = options?.declaration || options?.composite || options?.emitDeclarationOnly;
        if (!project || !options || options.noEmit || !declares) {
          continue;
        }
        // The compiler that is installed takes the folder of a configuration for its root when it names none.
        const directory = options.declarationDir ?? options.outDir;
        const name = directory ? relative(options.rootDir ?? dirname(project.configFileName), file) : file;
        if (name.startsWith(`..${sep}`)) {
          continue;
        }
        const emitted = name.replace(/\.([cm]?)tsx?$/, (_, mode: string) => `.d.${mode}ts`);
        const path = directory ? resolve(directory, emitted) : emitted;
        outputs.set(path, outputs.has(path) ? undefined : file);
      }
    }
    return outputs;
  };
  /** The source of a declaration file. Project-reference redirects already return the node of the source, and what is installed is built from none. */
  const outputSource = (file: string) =>
    generatedModule(file)?.hasMap || file.split(sep).includes("node_modules")
      ? mappedSource(file)
      : outputIndex().get(file);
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
    const { api, close } = startCompiler();
    try {
      using snapshot = api.updateSnapshot({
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
      close();
    }
  };
  const inspect: SourceInspection = {
    runtime: index.runtime,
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
  if (!possibleRoots.length && !region) {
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
        { whole: true, covers: () => true, candidates: () => [], holds: holdsIn([]) },
      );
    } finally {
      analysis?.close();
    }
  }
  /** The target that is being described: what is found for it is found in its packages. */
  let describing: Target | undefined;
  const indexedErrors = new Map<Target, ReturnType<typeof errorDefinitions>>();
  /**
   * The `error()` definitions of the packages of the target that is described, by type, indexed once when its first operation needs
   * them: an error of a package that the target has nothing of is none of its own, however alike its type is.
   */
  const errorIndex = () => {
    const target = describing!;
    let found = indexedErrors.get(target);
    if (!found) {
      found = errorDefinitions(
        filesOf(packagesOf(target).all).flatMap((file) => {
          const project = projectForFile(file);
          const source = project?.program.getSourceFile(file);
          return project && source ? [{ source, project }] : [];
        }),
      );
      indexedErrors.set(target, found);
    }
    return found;
  };
  const mappedDeclarations = new Map<Node, Node | undefined>();
  /** A generated file, with the declarations of the workspace module that its map names. */
  const readGenerated = (generated: string, code?: string) => {
    const module = generatedModule(generated, code);
    if (module) {
      const origin = mappedSource(generated, code);
      return {
        ...module,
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
      if (isExpressionStatement(statement)) {
        const assigned = assignedExport(statement.expression);
        if (assigned && exportedAs(assigned.name) === name) {
          return statement.expression;
        }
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
  /** The `exports.name` that a declaration of a CommonJS module is or assigns. */
  const exportAccessOf = (decl: Node) => assignedExport(decl)?.target ?? exportsMember(decl);
  /** Whether a generated module makes an export that the source of its map does not declare: the module is of another text than the source is. */
  const isOutdatedExport = (decl: Node, value: Node) => {
    const { fileName, text } = decl.getSourceFile();
    const access = /\.[cm]?js$/.test(fileName) && isCallExpression(value) ? exportAccessOf(decl) : undefined;
    const generated = access && readGenerated(fileName, text);
    return !!generated?.hasMap && !generated.declaration(exportedAs(access!.name.text));
  };
  // A map only locates the workspace module a generated one came from; its declaration is read there by name. A generated
  // module that cannot be mapped names no declaration, whereas a module without a source map is its own source.
  const sourceDeclaration = (decl: Node, exactExport = false): Node | undefined => {
    const file = decl.getSourceFile();
    const declarationFile = isDeclarationFile(file.fileName);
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
    const exportAccess = generated?.hasMap ? exportAccessOf(decl) : undefined;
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
  /** Whether everything that a target is described from is read: its analysis is of this read, with all the packages that it is of. */
  const covers = (target: Target) =>
    !region ||
    (analyses.has(target) && [...reach.of(declaringPackage(target))].every((directory) => region.has(directory)));
  const describe = (target: Target): Graph => {
    let graph = described.get(target);
    if (!graph) {
      if (!covers(target)) {
        throw new Uncovered([target.application.id]);
      }
      const outer = describing;
      describing = target;
      try {
        graph = analyses.get(target)!().describe(target);
      } finally {
        describing = outer;
      }
      const { file, line } = target.application;
      for (const message of launchIssues.get(target) ?? []) {
        graph.problems.push({ message, source: { file: resolve(root, file), line } });
      }
      described.set(target, graph);
    }
    return graph;
  };
  type Analysis = {
    describe: (target: Target) => Graph;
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
      const commonJsAssignmentName = (node: Node): string | undefined => {
        const name = assignedExport(node)?.name;
        return name !== undefined &&
          isExpressionStatement(node.parent) &&
          commonJsState(node.getSourceFile(), projectFor(node)).exports.get(name)?.anchor === node
          ? name
          : undefined;
      };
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
            if (index < 0 || elementsOf(parent, rootScope)?.[index]?.node !== current) {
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
      const declaration = (node: Node): Node | undefined => {
        const owner = projectFor(node);
        let symbol =
          isIdentifier(node) && isShorthandPropertyAssignment(node.parent) && node.parent.name === node
            ? shorthandValue(owner, node.parent)
            : symbolAt(owner, node);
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
      /** The initializer of a variable that holds one value. */
      const initialOf = (decl: Node | undefined): Node | undefined =>
        decl && isVariableDeclaration(decl) && decl.initializer && constantBinding(decl) ? decl.initializer : undefined;
      /** The key that an expression is, as a member is read by it. */
      const elementKey = (node: Node, env: Environment = rootScope): string | undefined => {
        const key = primitive(node, env);
        return key && String(key.value);
      };
      const propertyKey = (name: Node, env?: Environment): string | undefined =>
        nameKey(name, (key) => elementKey(key, env));
      const itemKey = ({ captured, node, env }: ObjectProperty): string | undefined =>
        captured
          ? captured.key
          : isPropertyAssignment(node) ||
              isShorthandPropertyAssignment(node) ||
              isMethodDeclaration(node) ||
              isGetAccessorDeclaration(node) ||
              isSetAccessorDeclaration(node)
            ? propertyKey(node.name, env)
            : undefined;
      // Properties are already expanded in source order. A spread or computed key whose
      // name is unknown can shadow any earlier property.
      const finalProperty = (properties: ObjectProperty[], key: string) =>
        properties.findLast((item) => {
          const name = itemKey(item);
          return name === undefined || name === key;
        });
      const apiCall = (
        input: Node,
      ):
        | { name: string; package: string; named?: string; call: CallExpression; complete: boolean; declared?: true }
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
            const initializer = initialOf(declaration(current));
            if (!initializer) {
              break;
            }
            const initial = unwrapExpression(initializer);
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
      const owners = new WeakMap<Environment, { fn: Node; parent: Environment; closure: Environment; call: Node }>();
      const mapCaches = new Map<
        Node,
        Map<Environment, Map<string | number | boolean | null | undefined, MemberValue>>
      >();
      const entered = new WeakMap<Environment, Map<Node, Environment>>();
      let compositionObservation: Node | undefined;
      /** The environment of what modules declare at their top level: that of the graph that is described, or of one use of an operation in it. */
      let rootScope: Environment = new Map();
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
        return rootScope;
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
      const within = (node: Node, container: Node) =>
        node.getSourceFile().fileName === container.getSourceFile().fileName &&
        container.getStart() <= node.getStart() &&
        node.getEnd() <= container.getEnd();
      /** The object or the array that a variable is declared with, which are the values that a write can change. */
      const literalOf = (decl: Node) => {
        const initial =
          isVariableDeclaration(decl) &&
          decl.initializer &&
          isIdentifier(decl.name) &&
          unwrapExpression(decl.initializer);
        return initial && (isObjectLiteralExpression(initial) || isArrayLiteralExpression(initial))
          ? initial
          : undefined;
      };
      /** What may change the object that a declaration holds: the member that it writes, when it is one, and where. */
      type Write = { key?: Node | string; at: Node; statement: Node | undefined };
      const arrayWriters = new Set([
        "push",
        "pop",
        "shift",
        "unshift",
        "splice",
        "sort",
        "reverse",
        "fill",
        "copyWithin",
      ]);
      const writesByFile = new Map<SourceFile, Map<Node, Write[]>>();
      /** The declarations whose object an expression is or is a member of, through the names of it, each with the member of the object. */
      function* objectsOf(input: Node): Generator<{ decl: Node; key?: Node | string }> {
        let current = unwrapExpression(input);
        let key: Node | string | undefined;
        for (const visited = new Set<Node>(); !visited.has(current);) {
          visited.add(current);
          let decl: Node | undefined;
          if (isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
            decl = declaration(isPropertyAccessExpression(current) ? current.name : current.argumentExpression);
            if (decl) {
              yield { decl, ...(key !== undefined && { key }) };
            }
            key = isPropertyAccessExpression(current) ? current.name.text : current.argumentExpression;
            current = unwrapExpression(current.expression);
            continue;
          }
          decl = isIdentifier(current) ? declaration(current) : undefined;
          if (!decl) {
            return;
          }
          yield { decl, ...(key !== undefined && { key }) };
          const root = bindingRoot(decl);
          if (root) {
            // What a destructuring binds is of the member that the outermost pattern takes; a rest has every other one.
            const { element } = root;
            key = element.dotDotDotToken
              ? undefined
              : isArrayBindingPattern(element.parent)
                ? String(element.parent.elements.indexOf(element))
                : (element.propertyName ?? element.name);
            if (key && typeof key !== "string") {
              key = isIdentifier(key) ? key.text : isComputedPropertyName(key) ? key.expression : key;
            }
          }
          const variable = root?.variable ?? decl;
          if (!isVariableDeclaration(variable) || !variable.initializer) {
            return;
          }
          current = unwrapExpression(variable.initializer);
        }
      }
      /** Whether a call changes nothing of what it is given: one of OpenKnot, or of a local function that only reads its parameters. */
      const onlyReads = (call: CallExpression, active = new Set<Node>()): boolean => {
        if (apiCall(call) || composedApi(call) || isObjectKeysRead(projectFor(call), call)) {
          return true;
        }
        const callee = unwrapExpression(call.expression);
        const decl = isIdentifier(callee) ? declaration(callee) : callee;
        const fn = initialOf(decl) ?? decl;
        const body = fn && unwrapExpression(fn);
        if (!body || !isLocalFunction(body)) {
          return false;
        }
        if (active.has(body)) {
          return true;
        }
        active.add(body);
        const isOwn = (node: Node): boolean =>
          isIdentifier(node)
            ? within(declaration(node) ?? node.getSourceFile(), body)
            : !!node.forEachChild((child) => isOwn(child) || undefined);
        const changes = (node: Node): boolean => {
          let found = false;
          const target = writeTarget(node);
          if (target) {
            forEachWriteTarget(target, (written) => {
              found ||= !isIdentifier(written) && !isShorthandPropertyAssignment(written) && isOwn(written);
            });
          } else if (isCallExpression(node)) {
            found = isOwn(node) && !onlyReads(node, active);
          }
          return found || !!node.forEachChild((child) => changes(child) || undefined);
        };
        return !changes(body.body);
      };
      const writesIn = (file: SourceFile): Map<Node, Write[]> => {
        const known = writesByFile.get(file);
        if (known) {
          return known;
        }
        const writes = new Map<Node, Write[]>();
        writesByFile.set(file, writes);
        const changeable = (written: Node, except?: Node) =>
          [...objectsOf(written)].filter(({ decl }) => decl !== except && literalOf(decl));
        const record = (changed: ReturnType<typeof changeable>, at: Node, statement: Node | undefined) => {
          for (const { decl, key } of changed) {
            const found = writes.get(decl) ?? [];
            found.push({ at, statement, ...(key !== undefined && { key }) });
            writes.set(decl, found);
          }
        };
        const scan = (node: Node, statement: Node | undefined): void => {
          const target = writeTarget(node);
          if (target) {
            const except = emittedExport(node);
            forEachWriteTarget(target, (written) => {
              const value = unwrapExpression(written);
              if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
                record(changeable(value, except), node, statement);
              }
            });
          } else if (isCallExpression(node)) {
            const callee = unwrapExpression(node.expression);
            const receiver = isPropertyAccessExpression(callee) ? callee.expression : undefined;
            const method = isPropertyAccessExpression(callee) ? callee.name.text : "";
            const assigns = method === "assign" && receiver && isIdentifier(receiver) && receiver.text === "Object";
            if (receiver && arrayWriters.has(method)) {
              record(changeable(receiver), node, statement);
            }
            const given = (assigns ? node.arguments.slice(0, 1) : node.arguments).flatMap((node) => changeable(node));
            // What a call is costs the types of its whole chain, so only a call that is given such an object is asked.
            if (given.length && !onlyReads(node)) {
              record(given, node, statement);
            }
          }
          node.forEachChild((child) => scan(child, statement));
        };
        for (const statement of file.statements) {
          // What a function declaration changes, it changes whenever the function is called.
          scan(statement, isFunctionDeclaration(statement) ? undefined : statement);
        }
        return writes;
      };
      /**
       * The declaration that a write to `exports` in a compiled module initializes: TypeScript emits a placeholder, and then the
       * initialization that the map tells. Without the proof of a fresh map the write remains one.
       */
      const emittedExport = (node: Node): Node | undefined => {
        const assigned = assignedExport(node);
        const file = node.getSourceFile().fileName;
        if (!assigned || !/\.[cm]?js$/.test(file)) {
          return undefined;
        }
        const mapped = generatedExport(file, exportedAs(assigned.name));
        const { target, value } = assigned;
        const start = target.name.getStart();
        const placeholder =
          isVoidExpression(value) &&
          isNumericLiteral(value.expression) &&
          value.expression.text === "0" &&
          start < (mapped?.generatedStart ?? -1);
        return mapped && (start === mapped.generatedStart || placeholder) ? mapped.declaration : undefined;
      };
      let changers: SourceFile[] | undefined;
      /** Whether the object a declaration holds may change; with a key, only changes that can reach that key count. */
      const mutated = (decl: Node, key?: string): boolean => {
        if (!literalOf(decl)) {
          return false;
        }
        changers ??= [...reachableModules(projectFor(source), source)].flatMap(
          (file) => projectForFile(file)?.program.getSourceFile(file) ?? [],
        );
        const observed = mutationObservation;
        const last = observed && topLevelObservation(observed) ? observed : undefined;
        const counts = ({ key: written, at, statement }: Write): boolean => {
          if (at === observed || at === selectionObservation || entering.has(at)) {
            return false;
          }
          if (
            last &&
            statement &&
            statement.getSourceFile() === last.getSourceFile() &&
            statement.getStart() > last.getStart()
          ) {
            return false;
          }
          const name = written === undefined || typeof written === "string" ? written : elementKey(written);
          return key === undefined || name === undefined || name === key;
        };
        return [...new Set([decl.getSourceFile(), ...changers])].some((file) => writesIn(file).get(decl)?.some(counts));
      };
      type MemberRead = { object: Node; name: string | undefined };
      /** The object that a node reads a member of, and the member: `object.name`, `object[key]`, or a binding of a destructuring of the object. */
      const readOf = (node: Node): MemberRead | undefined => {
        if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
          return { object: node.expression, name: memberKey(node, elementKey) };
        }
        // A pattern inside a pattern reads the member of the outermost one, by the binding that is read.
        const { element, variable } = bindingRoot(node) ?? {};
        const key = element && (element.propertyName ?? element.name);
        return key &&
          variable?.initializer &&
          !element.dotDotDotToken &&
          isObjectBindingPattern(element.parent) &&
          constantBinding(node)
          ? { object: variable.initializer, name: propertyKey(key) }
          : undefined;
      };
      /** Reads a value as it is at a node: what the top level of its file changes after the node counts for nothing. */
      const readAt = <T>(node: Node, read: () => T): T => {
        const previous = mutationObservation;
        mutationObservation = topLevelObservation(node) ? node : previous;
        try {
          return read();
        } finally {
          mutationObservation = previous;
        }
      };
      /** Binds a parameter, or the names of a pattern, to what it is given. A default is read in the environment of the pattern. */
      const bind = (
        target: Node & { name?: Node; initializer?: Node },
        given: MemberValue | undefined,
        bindings: Environment,
        defaults: Environment,
      ): void => {
        const { name, initializer } = target;
        const value =
          initializer && !isVariableDeclaration(target) && (!given || isUndefined(given.node, given.env))
            ? { node: initializer, env: defaults }
            : given;
        if (!value) {
          return;
        }
        if (!name || (!isObjectBindingPattern(name) && !isArrayBindingPattern(name))) {
          bindings.set(target, value);
          return;
        }
        for (const [index, element] of name.elements.entries()) {
          if (!isBindingElement(element) || !element.name || element.dotDotDotToken) {
            continue;
          }
          const key = isArrayBindingPattern(name)
            ? String(index)
            : propertyKey(element.propertyName ?? element.name, defaults);
          const member = key === undefined ? undefined : givenMember(value, key);
          if (member) {
            bind(element, member.value, bindings, defaults);
          }
        }
      };
      /** A member of what a pattern takes apart: as the statements before it leave a local object, or else as the object is made. */
      const givenMember = ({ node, env }: MemberValue, key: string): { value?: MemberValue } | undefined => {
        const object = localObjectAt(projectFor(node), node);
        if (!object || (object.tupleLength === undefined && !object.changed && object.uncertain)) {
          return memberOf(node, env, key);
        }
        if (object.tupleLength !== undefined && object.uncertain && Number(key) >= object.tupleLength) {
          return undefined;
        }
        const { entry, missing } = object.read(key);
        return missing || entry?.undefinedValue
          ? {}
          : entry && !entry.unreadable
            ? { value: { node: entry.captured ?? entry.value, env } }
            : undefined;
      };
      const destructuredValue = (decl: Node | undefined, env: Environment): MemberValue | undefined => {
        const variable = decl && bindingRoot(decl)?.variable;
        if (!variable?.initializer || !constantBinding(decl!)) {
          return undefined;
        }
        const initializer = variable.initializer;
        const context = scope(variable, env);
        return once(variable, context, () => {
          const bindings: Environment = new Map();
          readAt(variable, () => bind(variable, { node: initializer, env: context }, bindings, context));
          return bindings.get(decl!);
        });
      };
      /** The reads that are in progress, by what they read: one that needs itself has no value. */
      const reading = new WeakMap<Environment, Set<Node>>();
      const once = <T>(node: Node, env: Environment, read: () => T | undefined): T | undefined => {
        const active = reading.get(env) ?? new Set<Node>();
        if (active.has(node)) {
          return undefined;
        }
        reading.set(env, active.add(node));
        try {
          return read();
        } finally {
          active.delete(node);
        }
      };
      /** What a declaration holds: what a call gives it, a destructuring binds it to or a constant is declared with, or a function itself. */
      const heldValue = (decl: Node | undefined, env: Environment, key?: string): MemberValue | undefined => {
        if (!decl) {
          return undefined;
        }
        const given = env.get(decl);
        if (given) {
          return given;
        }
        if (isExportAssignment(decl)) {
          return { node: decl.expression, env: scope(decl, env) };
        }
        // A CommonJS module declares an export by assigning it.
        if (isBinaryExpression(decl) && decl.operatorToken.kind === SyntaxKind.EqualsToken) {
          return { node: decl.right, env: scope(decl, env) };
        }
        const destructured = destructuredValue(decl, env);
        if (destructured) {
          return { ...destructured, binding: decl };
        }
        const initial = isFunctionDeclaration(decl) ? decl : mutated(decl, key) ? undefined : initialOf(decl);
        return initial && { node: initial, env: scope(decl, env), binding: decl };
      };
      /**
       * One step from an expression to its value: what a name holds, a member is or a call returns. It gives an empty object for what is
       * known to be `undefined`, and nothing where the source does not say what the value is or the expression is the value itself.
       * With a key, only that member of the value is read of it.
       */
      const step = (node: Node, env: Environment, key?: string): { value?: MemberValue } | undefined => {
        let value: MemberValue | undefined;
        if (isIdentifier(node)) {
          const imported = commonJsReference(projectFor(node), node, undefined, source);
          if (imported) {
            const entry = commonJsNamespace(imported, node) ? undefined : commonJsMember(imported, node);
            if (entry?.undefinedValue) {
              return {};
            }
            value = entry?.value;
          } else {
            const decl = declaration(node);
            if (!decl && node.text === "undefined") {
              return {};
            }
            value = heldValue(decl, env, key);
          }
        } else if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
          return memberStep(node, env);
        } else if (isCallExpression(node)) {
          value = followCall(node, env);
        } else if (
          isBinaryExpression(node) &&
          (node.operatorToken.kind === SyntaxKind.EqualsToken ||
            (node.operatorToken.kind === SyntaxKind.CommaToken && isIdentifier(unwrapExpression(node.left))))
        ) {
          // An assignment evaluates to the value that it assigns.
          value = { node: node.right, env };
        }
        return value && { value };
      };
      /** An expression, and then each of the expressions that it takes its value from, down to the one that makes the value. */
      function* valuesOf(input: Node, env: Environment, key?: string): Generator<MemberValue & { absent?: true }> {
        const seen: MemberValue[] = [];
        for (let next: { value?: MemberValue } | undefined = { value: { node: input, env } }; next?.value;) {
          const value: MemberValue = { ...next.value, node: unwrapExpression(next.value.node) };
          if (seen.some(({ node, env }) => node === value.node && env === value.env)) {
            return;
          }
          seen.push(value);
          yield value;
          next = step(value.node, value.env, key);
          if (next && !next.value) {
            yield { ...value, absent: true };
          }
        }
      }
      /** The first of the values of an expression that `accept` takes, and what it takes it for. */
      const valueAs = <T>(
        input: Node,
        env: Environment,
        accept: (node: Node, env: Environment) => T | undefined,
      ): (MemberValue & { as: T }) | undefined => {
        for (const value of valuesOf(input, env)) {
          const as = accept(value.node, value.env);
          if (as !== undefined) {
            return { ...value, as };
          }
        }
        return undefined;
      };
      const arrayOf = (input: Node, env: Environment) =>
        valueAs(input, env, (node) => (isArrayLiteralExpression(node) ? node : undefined));
      type Element = MemberValue & { absent?: true; spread?: true };
      /**
       * The elements of an array, with those of its spreads in their place. A spread of what is not known stays as itself, and the hole
       * of an array that is spread is `undefined`.
       */
      const elementsOf = (input: Node, env: Environment): Element[] | undefined => {
        const array = arrayOf(input, env);
        return (
          array &&
          once(array.node, array.env, () =>
            array.as.elements.flatMap((element): Element[] =>
              isSpreadElement(element)
                ? (elementsOf(element.expression, array.env)?.map((item) =>
                    item.node.kind === SyntaxKind.OmittedExpression ? { ...item, absent: true } : item,
                  ) ?? [{ ...[...valuesOf(element.expression, array.env)].at(-1)!, spread: true }])
                : [{ node: element, env: array.env }],
            ),
          )
        );
      };
      /** The value of an expression that is a constant which the source tells. */
      const primitive = (input: Node, env: Environment): { value: Constant } | undefined => {
        let typed: Node | undefined;
        for (const { node, env: context, absent } of valuesOf(input, env)) {
          const found = absent
            ? { value: undefined }
            : once(node, context, () => constant(node, (operand) => primitive(operand, context)));
          if (found) {
            return found;
          }
          if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            typed = node;
          }
        }
        const type = typed && projectFor(typed).checker.getTypeAtLocation(typed);
        return type?.isStringLiteralType() || type?.isNumberLiteralType() ? { value: type.value } : undefined;
      };
      const isUndefined = (input: Node, env: Environment) => {
        const constant = primitive(input, env);
        return !!constant && constant.value === undefined;
      };
      /** A constant as the source of a program writes it. */
      const primitiveText = (value: Constant) =>
        typeof value === "bigint" ? `${value}n` : (JSON.stringify(value) ?? "undefined");
      /**
       * What a module or the exports object of a CommonJS module has as its members, when an expression is one of them. With `only`, the
       * member of that name is all that is wanted of it.
       */
      const namespaceOf = (
        node: Node,
        only?: string,
      ): { entries: ExportEntry[]; uncertain?: boolean | undefined } | undefined => {
        const native = nodeCommonJsNamespace(node);
        if (native) {
          return { entries: native };
        }
        const imported = commonJsReference(projectFor(node), node, undefined, source);
        if (imported) {
          return imported.member === undefined
            ? moduleEntries(imported.module, node, imported.project, only)
            : commonJsNamespace(imported, node);
        }
        const module = moduleSymbol(node);
        return module && moduleEntries(module, node, undefined, only);
      };
      /** What an object that an expression evaluates to has as a member: an empty object when it is known to have none by that key. */
      const memberOf = (input: Node, env: Environment, key: string): { value?: MemberValue } | undefined => {
        for (const { node, env: context } of valuesOf(input, env, key)) {
          if (isObjectLiteralExpression(node)) {
            return literalMember(node, context, key);
          }
          if (isArrayLiteralExpression(node)) {
            const elements = elementsOf(node, context) ?? [];
            const index = Number(key);
            if (!/^(0|[1-9]\d*)$/.test(key) || elements.slice(0, index + 1).some(({ spread }) => spread)) {
              return undefined;
            }
            const value = elements[index];
            return !value || value.absent || value.node.kind === SyntaxKind.OmittedExpression ? {} : { value };
          }
          if (key === "members" && isCallExpression(node) && composedApi(node) && node.arguments[0]) {
            return { value: { node: node.arguments[0], env: context, key } };
          }
          if (isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            const entry = namespaceOf(node, key)?.entries.find(({ name }) => name === key);
            if (entry) {
              return entry.undefinedValue ? {} : entry.value && { value: { ...entry.value, key } };
            }
          }
        }
        return undefined;
      };
      const literalMember = (
        node: ObjectLiteralExpression,
        env: Environment,
        key: string,
      ): { value?: MemberValue } | undefined => {
        const item = finalProperty(literalProperties(node, env), key);
        if (item) {
          const value = finalPropertyValue(item, key);
          return value && { value: { ...value, key } };
        }
        const prototype = node.properties.find(isPrototypeSetter);
        if (prototype && isPropertyAssignment(prototype)) {
          const constant = primitive(prototype.initializer, env);
          if (!constant) {
            return memberOf(prototype.initializer, env, key);
          }
          if (constant.value === null) {
            return {};
          }
        }
        return key in Object.prototype ? undefined : {};
      };
      const memberStep = (node: Node, env: Environment): { value?: MemberValue } | undefined => {
        const key = memberKey(node, (key) => elementKey(key, env));
        return key === undefined
          ? undefined
          : once(node, env, () =>
              memberOf((node as PropertyAccessExpression | ElementAccessExpression).expression, env, key),
            );
      };
      const mapCacheDecl = (node: Node): VariableDeclaration | undefined => {
        if (!isIdentifier(node)) {
          return undefined;
        }
        const decl = declaration(node);
        const initial = initialOf(decl);
        if (!decl || !isVariableDeclaration(decl) || !initial || mutated(decl)) {
          return undefined;
        }
        const init = unwrapExpression(initial);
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
        const call = unwrapExpression(input);
        if (
          !isCallExpression(call) ||
          !isPropertyAccessExpression(call.expression) ||
          call.expression.name.text !== method
        ) {
          return undefined;
        }
        const cache = mapCacheDecl(unwrapExpression(call.expression.expression));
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
        const returned = unwrapExpression(body.expression);
        if (!isIdentifier(returned)) {
          return undefined;
        }
        const returnedDecl = declaration(returned);
        if (!returnedDecl) {
          return undefined;
        }
        const cond = unwrapExpression(statement.expression);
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
          const left = unwrapExpression(cond.left);
          const right = unwrapExpression(cond.right);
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
      type CachePlan = { resets: CallExpression[]; calls: CallExpression[]; cursor: number };
      const cachePlans = new WeakMap<Environment, Map<Node, CachePlan | null>>();
      const cachePlan = (cache: VariableDeclaration, read: CallExpression, write: CallExpression, fn: Node) => {
        const plans = cachePlans.get(rootScope) ?? new Map<Node, CachePlan | null>();
        cachePlans.set(rootScope, plans);
        const known = plans.get(cache);
        if (known !== undefined) {
          return known;
        }
        const file = cache.getSourceFile();
        const name = cache.name.getText();
        const factory = isVariableDeclaration(fn.parent) ? fn.parent : fn;
        const factories = new Set<Node>([factory]);
        const callsFactory = (expression: Node) => {
          const callee = unwrapExpression(expression);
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
        plans.set(cache, plan);
        return plan;
      };
      /** Whether two calls of a function are given the same: the same static values, or the same module declarations. */
      const sameArguments = (...made: { call: Node; parent: Environment }[]): boolean => {
        const [first, second] = made.map(({ call, parent }) =>
          (isCallExpression(call) ? [...call.arguments] : []).map((argument) => {
            const value = primitive(argument, parent);
            if (value) {
              return value.value;
            }
            const node = unwrapExpression(argument);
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
        const result = unwrapExpression(returned);
        const stored = unwrapExpression(setSite.call.arguments[1]!);
        const decl = isIdentifier(result) && declaration(result);
        const initial = decl ? initialOf(decl) : undefined;
        if (!initial || !isIdentifier(stored) || declaration(stored) !== decl) {
          return undefined;
        }
        let read: Node;
        let createNode: Node;
        if (statements.length === 2) {
          const hit = initialOf(cacheHitReturn(statements[0]!));
          if (!hit) {
            return undefined;
          }
          read = hit;
          createNode = result;
        } else if (statements.length === 1) {
          const init = unwrapExpression(initial);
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
        const key = primitive(setSite.call.arguments[0]!, next);
        const lookup = primitive(getSite.call.arguments[0]!, next);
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
          if (!followCall(call, rootScope)) {
            cachePlans.get(rootScope)!.set(setSite.cache, null);
            return undefined;
          }
        }
        let generation: Node = setSite.cache;
        for (const reset of plan.resets) {
          if (reset.pos >= observation.pos) {
            break;
          }
          if (reset.arguments.length) {
            const deleted = primitive(reset.arguments[0]!, rootScope);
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
      type Called = { fn: LocalFunction; env: Environment };
      type LocalFunction = Extract<FunctionLikeDeclaration, { body?: Node }> & { body: Node };
      const isLocalFunction = (node: Node): node is LocalFunction =>
        (isArrowFunction(node) ||
          isFunctionExpression(node) ||
          isFunctionDeclaration(node) ||
          isMethodDeclaration(node)) &&
        !!node.body;
      /** The function of the program that an expression evaluates to. */
      const functionOf = (input: Node, env: Environment) =>
        valueAs(input, env, (node) => (isLocalFunction(node) ? node : undefined));
      /** The calls whose functions are being entered, which change nothing of what they are given before their functions run. */
      const entering = new Set<Node>();
      /** The function that a call runs, and the environment in which its parameters are bound to what the call gives. */
      const enter = (call: CallExpression, env: Environment): Called | undefined => {
        // A call inside of itself is a recursion, which has no value that the source tells.
        for (let owner = owners.get(env); owner; owner = owners.get(owner.parent)) {
          if (owner.call === call) {
            return undefined;
          }
        }
        if (entering.has(call)) {
          return undefined;
        }
        entering.add(call);
        try {
          const called = functionOf(call.expression, env);
          if (!called) {
            return undefined;
          }
          const { as: fn, env: closure } = called;
          const byCall = entered.get(env) ?? new Map<Node, Environment>();
          entered.set(env, byCall);
          const next = byCall.get(call) ?? new Map(closure);
          byCall.set(call, next);
          owners.set(next, { fn, parent: env, closure, call });
          readAt(call, () => {
            for (const [index, parameter] of fn.parameters.entries()) {
              // No expression is what a rest takes, and what a spread gives says nothing of which argument each parameter has.
              if (parameter.dotDotDotToken || call.arguments.slice(0, index + 1).some(isSpreadElement)) {
                break;
              }
              const argument = call.arguments[index];
              bind(parameter, argument && { node: argument, env }, next, next);
            }
          });
          return { fn, env: next };
        } finally {
          entering.delete(call);
        }
      };
      /** The expression a call to a local function returns, with the arguments bound to its parameters. */
      const followCall = (node: Node, env: Environment): MemberValue | undefined => {
        const called = isCallExpression(node) ? enter(node, env) : undefined;
        if (!called || isDeferred(called.fn)) {
          return undefined;
        }
        const { fn, env: next } = called;
        if (!isBlock(fn.body)) {
          return { node: fn.body, env: next };
        }
        const statements = fn.body.statements.filter((statement) => !factoryDeclaration(statement));
        const last = statements.at(-1);
        if (!last || !isReturnStatement(last) || !last.expression) {
          return undefined;
        }
        return statements.length === 1
          ? { node: last.expression, env: next }
          : memoizedReturn(statements.slice(0, -1), last.expression, next);
      };
      /** Whether a call of a function returns a promise or a generator, and not what its body returns. */
      const isDeferred = (fn: LocalFunction) =>
        !!(
          ("asteriskToken" in fn && fn.asteriskToken) ||
          fn.modifiers?.some((modifier) => modifier.kind === SyntaxKind.AsyncKeyword)
        );
      /** What a spread of a local object copies, as the statements before it leave the object. */
      const capturedProperties = (input: Node, env: Environment, changesOnly = false): ObjectProperty[] | undefined => {
        const snapshot = localObjectAt(projectFor(input), input);
        if (!snapshot || snapshot.uncertain || (changesOnly && !snapshot.changed)) {
          return undefined;
        }
        return [...snapshot.entries]
          .filter(([, entry]) => entry.enumerable !== false)
          .map(([key, entry]) => ({
            node: entry.anchor,
            env,
            captured: { key, ...(!entry.unreadable && { value: entry.captured ?? entry.value }) },
          }));
      };
      /** The members of an expression that is an object literal, or that names a module or its exports object. */
      const membersAt = (node: Node, env: Environment): ObjectProperty[] | undefined => {
        if (isObjectLiteralExpression(node)) {
          return literalProperties(node, env);
        }
        const namespace = namespaceOf(node);
        const members = namespace?.entries
          .filter(({ enumerable }) => enumerable !== false)
          .map(({ name, value, declaration, undefinedValue, invalidFlow }) => ({
            node: declaration ?? node,
            env: value?.env ?? env,
            captured: {
              key: name,
              ...(value && { value: value.node }),
              ...((undefinedValue || invalidFlow) && { plain: true as const }),
            },
          }));
        // What may have written to the object may have written every member that is not known.
        return members && namespace?.uncertain ? [{ node, env }, ...members] : members;
      };
      /** The members of the object that an expression evaluates to. With a key, only what changes that member counts as a change. */
      const objectProperties = (input: Node, env: Environment, key?: string): ObjectProperty[] | undefined => {
        for (const { node, env: context } of valuesOf(input, env, key)) {
          const members = membersAt(node, context);
          if (members) {
            return members;
          }
        }
        return undefined;
      };
      const literalProperties = (node: ObjectLiteralExpression, env: Environment): ObjectProperty[] =>
        once(node, env, () => {
          const properties: ObjectProperty[] = [];
          const getters = new Set<string>();
          for (const prop of node.properties) {
            if (isPrototypeSetter(prop)) {
              continue;
            }
            const items: ObjectProperty[] = isSpreadAssignment(prop)
              ? (capturedProperties(prop.expression, env, true) ??
                objectProperties(prop.expression, env) ?? [{ node: prop, env }])
              : [{ node: prop, env }];
            for (const item of items) {
              const name = itemKey(item);
              if (name === undefined) {
                getters.clear();
              } else if (item.node === prop && isGetAccessorDeclaration(prop)) {
                getters.add(name);
              } else if (item.node === prop && isSetAccessorDeclaration(prop) && getters.has(name)) {
                // Replacing an accessor's setter keeps its getter.
                continue;
              } else {
                getters.delete(name);
              }
              properties.push(item);
            }
          }
          return properties;
        }) ?? [{ node, env }];
      const finalPropertyValue = (item: ObjectProperty, key: string): MemberValue | undefined => {
        const { node, env, captured } = item;
        if (captured) {
          return captured.value && { node: captured.value, env };
        }
        if (itemKey(item) !== key) {
          return undefined;
        }
        if (isPropertyAssignment(node)) {
          return { node: node.initializer, env };
        }
        if (isShorthandPropertyAssignment(node)) {
          return { node: node.name, env };
        }
        if (isGetAccessorDeclaration(node)) {
          const returned = singleReturn(node.body);
          return returned && { node: returned, env };
        }
        return isMethodDeclaration(node) ? { node, env } : undefined;
      };
      /** The last member of an object by a name, which is the one that the object has, and its value. */
      const property = (properties: ObjectProperty[], key: string) => {
        const item = finalProperty(properties, key);
        return item && { item, value: finalPropertyValue(item, key) };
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
          return binding && primitive(binding.node, binding.env)?.value;
        };
        const every = finalProperty(schedule, "every");
        if (!every) {
          const cron = read(schedule, "cron");
          const zone = read(schedule, "timeZone");
          return typeof cron === "string" && typeof zone === "string" ? `${cron} (${zone})` : undefined;
        }
        const duration = finalPropertyValue(every, "every");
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
      /** The name of the last constant that an expression names on the way to its value. */
      const declaredName = (input: Node, env: Environment): string | undefined => {
        let name: string | undefined;
        for (const { node } of valuesOf(input, env)) {
          if (!isIdentifier(node)) {
            break;
          }
          const decl = declaration(node);
          if (initialOf(decl) && decl && isVariableDeclaration(decl) && isIdentifier(decl.name)) {
            name = decl.name.text;
          }
        }
        return name;
      };
      /** The call that an expression evaluates to, through bindings and arguments, and what `accept` says that the call is of. */
      const callOf = <T>(input: Node, env: Environment, accept: (call: CallExpression) => T | undefined) => {
        const value = valueAs(input, env, (node) => {
          const api = isCallExpression(node) ? accept(node) : undefined;
          return api && { call: node as CallExpression, api };
        });
        return value && { ...value.as, env: value.env };
      };
      const compositionCall = (input: Node, env: Environment) => callOf(input, env, composedApi);
      const modelApi = (node: Node) =>
        (isCallExpression(node) && isApi(apiCall(node), "behavior", "model")) || undefined;
      /** The type that an `error()` call defines. */
      const errorType = (call: CallExpression, env: Environment): string | undefined => {
        const type = call.arguments[0] && primitive(call.arguments[0], env)?.value;
        return typeof type === "string" ? type : undefined;
      };
      /**
       * Whether an `error()` call defines an error that is expected, or nothing when the source does not tell. The runtime takes an error as
       * expected only when the `expected` of its options is `true`.
       */
      const isExpectedError = (call: CallExpression, env: Environment): boolean | undefined => {
        const options = call.arguments[2];
        if (!options || isUndefined(options, env)) {
          return false;
        }
        const expected = memberOf(options, env, "expected");
        const constant = expected?.value && primitive(expected.value.node, expected.value.env);
        return expected && !expected.value ? false : constant && constant.value === true;
      };
      const isCallable = (node: Node): boolean => {
        const { checker } = projectFor(node);
        const type = isFunctionLikeDeclaration(node) ? undefined : checker.getTypeAtLocation(node);
        return (
          isFunctionLikeDeclaration(node) || !!(type && checker.getSignaturesOfType(type, SignatureKind.Call).length)
        );
      };
      /** Whether an expression evaluates to a definition, or to a composition of them. */
      const isDefinition = (input: Node, env: Environment) =>
        !!callOf(input, env, (call) => {
          const match = apiCall(call);
          return composedApi(call) ?? (match && kindOf(match) ? match : undefined);
        });
      const loaderSpecifier = (node: Node): Node | undefined => {
        if (!isArrowFunction(node) && !isFunctionExpression(node)) {
          return undefined;
        }
        const returned = isBlock(node.body) ? singleReturn(node.body) : node.body;
        const value = returned && unwrapExpression(returned);
        const loaded = value && isAwaitExpression(value) ? unwrapExpression(value.expression) : value;
        return loaded && isCallExpression(loaded) && loaded.expression.kind === SyntaxKind.ImportKeyword
          ? loaded.arguments[0]
          : undefined;
      };
      /** The module that an expression names, as a namespace import or a loader of a fixed specifier does. */
      const moduleSymbol = (node: Node): TypeScriptSymbol | undefined => {
        const owner = projectFor(node);
        const value = unwrapExpression(node);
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
      const nodeCommonJsNamespace = (node: Node): ExportEntry[] | undefined => {
        const specifier = loaderSpecifier(node) ?? (isIdentifier(node) ? namespaceSpecifier(node) : undefined);
        if (!specifier || !isStringLiteral(specifier)) {
          return undefined;
        }
        const runtime = runtimeOf(projectFor(specifier)).resolve(
          specifier.getSourceFile().fileName,
          specifier.text,
          "import",
        );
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
      /** The call that an expression evaluates to when it composes a module, through the selections of the module. */
      const moduleCall = (input: Node, env: Environment): CallExpression | undefined => {
        for (const { node, env: context } of valuesOf(input, env)) {
          const selector = moduleSelector(node);
          if (selector) {
            return once(node, context, () => moduleCall(selector.source, context));
          }
          const api = isCallExpression(node) ? apiCall(node) : undefined;
          if (api && (composerOf(api) || isApi(api, "wire", "composeModule"))) {
            return node as CallExpression;
          }
        }
        return undefined;
      };
      const isModuleSelection = (input: Node, env: Environment): boolean => !!moduleCall(input, env);
      /** What an expression evaluates to, as far as a function that composes a module tells values apart. */
      type Sort = {
        /** The kind of the node of a definition, or a `module`. */
        kind?: string;
        composition?: { call: CallExpression; env: Environment; api: Api };
        elements?: Element[];
        members?: ObjectProperty[];
        /** A function that is no loader of a module, whose result is not known. */
        fn?: true;
        /** A constant, which is neither a definition nor an object of them. */
        plain?: true;
      };
      const sortOf = (input: Node, env: Environment): Sort => {
        for (const { node, env: context, absent } of valuesOf(input, env)) {
          if (absent) {
            return { plain: true };
          }
          if (isCallExpression(node)) {
            const api = composedApi(node);
            if (api) {
              return { composition: { call: node, env: context, api } };
            }
            const match = apiCall(node);
            const kind = moduleCall(node, context) ? "module" : match?.complete ? kindOf(match) : undefined;
            if (kind) {
              return { kind };
            }
          } else if (isArrayLiteralExpression(node)) {
            return { elements: elementsOf(node, context) ?? [] };
          }
          const members = membersAt(node, context);
          if (members || isFunctionLikeDeclaration(node)) {
            return members ? { members } : { fn: true };
          }
        }
        return primitive(input, env) ? { plain: true } : {};
      };
      function commonJsMember(reference: CommonJsReference, at: Node): ExportEntry | undefined {
        const { member, module, project, source, esmNamed } = reference;
        if (typeof member !== "string") {
          return undefined;
        }
        if (!esmNamed) {
          return moduleEntries(module, at, project, member).entries.find((entry) => entry.name === member);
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
      /** The call of a package that made the object that the callee of a call is a member of: `topology` of `topology.publisher()`. */
      const makerOf = (input: Node, env: Environment): { call: CallExpression; env: Environment } | undefined => {
        let last: MemberValue = { node: input, env };
        for (const value of valuesOf(input, env)) {
          if (isCallExpression(value.node)) {
            return { call: value.node, env: value.env };
          }
          last = value;
        }
        const { node, env: context } = last;
        if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
          return makerOf(node.expression, context);
        }
        const decl = isIdentifier(node) ? declaration(node) : undefined;
        const variable = decl && bindingRoot(decl)?.variable;
        const initial = initialOf(variable);
        return variable && initial && once(variable, context, () => makerOf(initial, scope(variable, context)));
      };
      /** What a call of a package is given: its arguments, the members of those that are objects, and what the calls before it were given. */
      const givenTo = (call: CallExpression, env: Environment): { name: string; node: Node; env: Environment }[] => {
        const maker = makerOf(call.expression, env);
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
        const known = commonJsEntryValue(owner, entry);
        const current = known && isOutdatedExport(known.anchor, unwrapExpression(known.value)) ? undefined : known;
        const resolved = current && sourceDeclaration(current.anchor, true);
        const mapped = resolved && heldValue(resolved, rootScope);
        return {
          name,
          value:
            current?.undefinedValue || current?.emittedMarker
              ? undefined
              : current?.captured && current.captured !== unwrapExpression(current.value)
                ? { node: current.captured, env: rootScope }
                : (mapped ?? (current && { node: current.value, env: rootScope })),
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
      function namespaceProperties(properties: ObjectProperty[]) {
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
              commonJs: true,
            });
          }
        }
        return { entries, uncertain };
      }
      function commonJsNamespace(reference: CommonJsReference, at: Node) {
        if (reference.member !== "default") {
          return undefined;
        }
        const selected = commonJsMember(reference, at)?.value;
        const properties = selected && objectProperties(selected.node, selected.env);
        if (!properties) {
          return undefined;
        }
        const { entries, uncertain } = namespaceProperties(properties);
        const mutated = applyCommonJsMutations(entries, reference.source.fileName, at, reference.member);
        return { entries: [...entries.values()], uncertain: uncertain || mutated };
      }
      function exportedDeclaration(project: ReturnType<typeof projectFor>, exported: TypeScriptSymbol) {
        const symbol = exported.flags & SymbolFlags.Alias ? aliasTarget(project, exported) : exported;
        return symbol.valueDeclaration?.resolve() ?? symbol.declarations[0]?.resolve();
      }
      function commonJsNamedEntries(ref: CommonJsReference, at: Node, seen = new Set<string>()): ExportEntry[] {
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
            entries.set(name, { name, declaration, value: heldValue(decl, rootScope) });
          }
        }
        // Node retains statically detected names even when module.exports is replaced.
        const addRemovedNames = (node: Node): void => {
          const name = assignedExport(node)?.name;
          if (name !== undefined && state.suppressed.has(name) && !raw.has(name)) {
            entries.set(name, { name, value: undefined, declaration: source, undefinedValue: true });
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
          value: state.replacement ? { node: state.replacement, env: rootScope } : replacement?.value,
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
        only: string | undefined,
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
          const runtime = runtimeOf(project).imported(literal.getSourceFile().fileName, literal.text);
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
            : moduleEntries(dependency, at, owner, only, new Set(seen));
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
      /** The effective runtime exports and their values in declaration order. With `only`, the export of that name is all that is wanted. */
      function moduleEntries(
        module: TypeScriptSymbol,
        at: Node,
        project = projectFor(at),
        only?: string,
        seen = new Set<TypeScriptSymbol>(),
      ): { entries: ExportEntry[]; uncertain: boolean | undefined; ambiguous?: string[] } {
        if (seen.has(module)) {
          return { entries: [], uncertain: undefined };
        }
        seen.add(module);
        const moduleFile = symbolSource(module);
        // A declaration file assigns nothing, and no write to the module is known by its name.
        const assigning = moduleFile && !moduleFile.isDeclarationFile && isCommonJs(project, moduleFile);
        const commonJs = assigning ? commonJsState(moduleFile, project) : undefined;
        const raw = commonJs && moduleFile && commonJsObjectExports(moduleFile, project);
        const entries = new Map<string, ExportEntry>();
        for (const [name, entry] of raw || []) {
          entries.set(name, commonJsValue(project, name, entry));
        }
        const stars =
          moduleFile && !moduleFile.isDeclarationFile && !commonJs
            ? starBindings(module, project, at, only, seen)
            : undefined;
        for (const exported of moduleExports(project, module)) {
          if (
            (only !== undefined && exported.name !== only) ||
            !runtimeExport(project, module, exported) ||
            commonJsShadowsExport(commonJs, raw || undefined, exported.name)
          ) {
            continue;
          }
          const declaredHere = exported.declarations.some((handle) => handle.resolve()?.getSourceFile() === moduleFile);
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
          if (typeof reference?.member === "string" && reference.member !== "default" && reference.module !== module) {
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
            value: heldValue(decl, rootScope),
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
        const tagged = new Set<number>();
        /** The contracts that each node requires through what has no node, as the definitions of packages, by their types. */
        const packageNeeds = new Map<number, { project: Project; contracts: readonly Type[] }[]>();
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
            value = unwrapExpression(value);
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
            const value = primitive(argument, parent);
            const text = value ? JSON.stringify(value.value) : isIdentifier(argument) ? argument.text : "…";
            return text ?? "undefined";
          });
          return `${call.expression.getText()}(${given.join(", ")})`;
        };
        /** The node of each composition call, by the environment that it is walked in. */
        const composed = new Map<Node, Map<Environment, number>>();
        let allowNew = true;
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
            if (!isApi(match, "flow", "defaultUnitOfWork")) {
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
        const active = new Map<Node, Set<Node | undefined>>();
        const report = (message: string, node: Node) => {
          const source = sourceOf(node);
          const told = graph.problems.some(
            (one) => one.message === message && one.source?.file === source.file && one.source.line === source.line,
          );
          if (!told) {
            graph.problems.push({ message, source });
          }
        };
        const unknown = (node: Node) => report(texts.analysis.runtimeBinding(node.getText()), node);
        const placeOf = ({ location }: GraphNode) =>
          location ? { source: { file: location.file, line: location.line } } : {};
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
        /** The effective bindings, in the order that an object has them: a name that is written again stays where it is first. */
        const inOrder = (properties: ObjectProperty[]) => {
          const first = new Map<string | undefined, number>();
          for (const [index, item] of properties.entries()) {
            const name = itemKey(item);
            if (!first.has(name)) {
              first.set(name, index);
            }
          }
          return [...bindingsOf(properties)].sort((a, b) => first.get(a.name)! - first.get(b.name)!);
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
        const walk = (input: Node, env: Environment, label?: string): number | undefined => {
          const id = walkValue(input, env, label);
          let value = input;
          while (value.parent && unwrapExpression(value.parent) === unwrapExpression(value)) {
            value = value.parent;
          }
          bindName(id, value.parent);
          return id;
        };
        const walkValue = (input: Node, env: Environment, label: string | undefined): number | undefined => {
          const node = unwrapExpression(input);
          // A value that is made of itself has none; the same expression of another call is another value.
          const walking = active.get(node) ?? new Set();
          const caller = owners.get(env)?.call;
          if (walking.has(caller)) {
            unknown(node);
            return undefined;
          }
          active.set(node, walking.add(caller));
          try {
            if (isIdentifier(node) && isApi(openKnotApi(projectFor(node), node), "flow", "defaultUnitOfWork")) {
              const id = defaultUow(node);
              if (!id) {
                unknown(node);
              }
              return id;
            }
            const value = isCallExpression(node) ? undefined : step(node, env)?.value;
            if (value) {
              const id = walk(value.node, value.env, label ?? (isIdentifier(node) ? node.text : value.key));
              bindName(id, value.binding);
              return id;
            }
            if (isBinaryExpression(node) && ["||", "??", "&&"].includes(node.operatorToken.getText())) {
              // A definition is always an object, so the first operand decides: `||` and `??` yield it, `&&` yields the second.
              const left = walk(node.left, env, label);
              if (left === undefined) {
                unknown(node);
                return undefined;
              }
              return node.operatorToken.getText() === "&&" ? walk(node.right, env, label) : left;
            }
            if (isArrayLiteralExpression(node)) {
              for (const item of node.elements) {
                walk(isSpreadElement(item) ? item.expression : item, env);
              }
              return undefined;
            }
            if (isObjectLiteralExpression(node)) {
              for (const { item, name } of bindingsOf(literalProperties(node, env))) {
                const value = finalPropertyValue(item, name);
                if (value) {
                  walk(value.node, value.env, name);
                } else {
                  unknown(item.node);
                }
              }
              return undefined;
            }
            if (isCallExpression(node)) {
              const match = apiCall(node);
              const selector = moduleSelector(node);
              if (selector) {
                const previousObservation = mutationObservation;
                const previousSelectionObservation = selectionObservation;
                mutationObservation = outerCall(env, node);
                try {
                  if (isModuleSelection(selector.source, env)) {
                    const argument = node.arguments[0];
                    const enabled = argument && selector.name === "when" ? primitive(argument, env)?.value : undefined;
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
                    const excludeList = (input: Node): boolean =>
                      elementsOf(input, env)
                        ?.map((item) => {
                          if (item.spread) {
                            return false;
                          }
                          const id = walk(item.node, item.env);
                          if (id !== undefined) {
                            recordProvider(id);
                          }
                          return id !== undefined || isModuleSelection(item.node, item.env);
                        })
                        .every(Boolean) ?? false;
                    // What the argument selects is decided only when the argument is known: its helper says so, or it is a boolean.
                    let known = false;
                    const { available: selected } = captureProviders(() => {
                      if (argument) {
                        known =
                          selector.name === "includeOnly"
                            ? provide(argument, env)
                            : selector.name === "exclude"
                              ? excludeList(argument)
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
              if (match && isApi(match, "wire", "defineApplication")) {
                if (match.call.arguments[0]) {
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
                        for (const item of elementsOf(value.node, value.env) ?? [value]) {
                          const id = walk(item.node, item.env);
                          entries.push({
                            name: item.node.getText().slice(0, 160),
                            ...(id === undefined ? {} : { id }),
                          });
                        }
                        (graph.composition ??= []).push({ name: key, entries });
                        continue;
                      }
                      provide(value.node, value.env);
                    }
                  } finally {
                    mutationObservation = priorObservation;
                  }
                }
                return undefined;
              }
              if (isApi(match, "behavior", "standalone")) {
                // Each standalone call is a separate use of the operation, even when both
                // calls resolve to the same operation declaration.
                const instanceEnv = new Map(env);
                const owner = owners.get(env);
                if (owner) {
                  owners.set(instanceEnv, owner);
                }
                const previousRoot = rootScope;
                rootScope = instanceEnv;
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
                  rootScope = previousRoot;
                }
              }
              const composer = match && composerOf(match);
              if (composer) {
                const list = node.arguments[0];
                const previous = compositionObservation;
                compositionObservation = outerCall(env, node);
                try {
                  const sources = list && elementsOf(list, env);
                  const rejected = sources && rejection(composer, sources);
                  if (rejected !== undefined) {
                    report(rejected, node);
                  } else if (sources) {
                    provide(list, env);
                  } else {
                    unknown(list ?? node);
                  }
                } finally {
                  compositionObservation = previous;
                }
                return undefined;
              }
              const callee = unwrapExpression(node.expression);
              const receiver =
                ((isPropertyAccessExpression(callee) && callee.name.text === "requiredBy") ||
                  (isElementAccessExpression(callee) && elementKey(callee.argumentExpression, env) === "requiredBy")) &&
                isModuleSelection(callee.expression, env)
                  ? callee.expression
                  : undefined;
              if (receiver || isApi(match, "wire", "requiredBy")) {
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
              if (isApi(match, "wire", "composeModule")) {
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
                      provideNamespaces(value.node, value.env);
                    } finally {
                      compositionObservation = previous;
                    }
                  } else {
                    provide(value.node, value.env);
                  }
                }
                return undefined;
              }
              const kind = match && kindOf(match);
              if (match && kind) {
                if (!match.complete) {
                  unknown(node);
                  return undefined;
                }
                const instances = seen.get(node) ?? new Map<Environment, number>();
                const prior = instances.get(env);
                if (prior) {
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
                  kind,
                  names: [...(match.named === undefined ? [] : [match.named]), ...(label ? [label] : [])],
                  binding: "unknown",
                  lifetime: "unknown",
                  dependencies: [],
                  references: [],
                  decorations: [],
                  location: loc,
                };
                graph.definitions.push(entry);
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
                if (isApi(match, "flow", "expose")) {
                  const output = exposureOutput(projectFor(node), node);
                  if (output) {
                    record("output", "output", undefined, -1, 0, undefined, output.value, undefined, output.fields);
                  }
                }
                const call: CallExpression = node;
                const handles = isApi(match, "flow", "command", "query");
                const operates = isApi(match, "behavior", "operation");
                const isModel = isApi(match, "behavior", "model");
                /** What the type arguments of the call say, of a definition whose types are not those of a package. */
                const types = match.call.typeArguments ?? [];
                const recordType = (name: string, type: Node | undefined, position: number, fields?: Field[]) => {
                  if (type) {
                    record(name, name, undefined, -1, position, undefined, type.getText(), undefined, fields);
                  }
                };
                // Curried factories declare their contracts on the first call.
                if (
                  (handles || operates || isApi(match, "flow", "guard", "hook", "expose")) &&
                  !match.declared &&
                  !match.call.arguments.length
                ) {
                  const [input, output, events] = types;
                  recordType("input", input, 0, input && inputFields(input));
                  recordType("output", handles || operates ? output : undefined, 1);
                  recordType("event type", operates ? events : undefined, 2);
                }
                // What a type argument of the call says about the node: the types of a port, and the state of a model.
                if (isModel) {
                  recordType("state", types[0], 0);
                } else if (isApi(match, "flow", "topic")) {
                  recordType("key type", types[0], 0);
                  recordType("message type", types[1], 1);
                } else if (isApi(match, "flow", "publisher", "listener", "broadcast")) {
                  recordType("message type", types[0], 0);
                }
                // The contract of a reader or of a function writer is the function type that its call declares: what it takes
                // and what it returns, when that type is resolved to one function.
                if (
                  types[0] &&
                  !match.declared &&
                  (isApi(match, "behavior", "reader") || isApi(match, "flow", "writer"))
                ) {
                  const contract = functionContract(projectFor(node), types[0]);
                  for (const [index, name] of (["input", "output"] as const).entries()) {
                    if (contract[name] !== undefined) {
                      record(name, name, undefined, -1, index, undefined, contract[name]);
                    }
                  }
                }
                // A publisher has no arguments, so that what it publishes is read here, where it is made. Only the primitive says it:
                // a function that makes a publisher, and has no source to follow, says no more than that it does.
                if (isApi(match, "flow", "publisher") && !match.declared) {
                  entry.events = publisherEvents(projectFor(node), node);
                }
                if (isApi(match, "flow", "listener") && !match.declared) {
                  entry.listens = listenerEvents(projectFor(node), node);
                }
                // A decoration says its target first, and its options after it. The target says the decoration back, once the
                // modules are read (see `describe`).
                const decorating = isApi(match, "wire", "decorate");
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
                const writes = isApi(match, "flow", "writer");
                if (options && writes) {
                  const model = walk(options, env);
                  const target = definitionAt(model);
                  if (target?.kind === "model") {
                    record("model", nodeName(target), model, options.getStart());
                    entry.dependencies.push({ name: "model", id: target.id, optional: false });
                  }
                }
                const typedError = isApi(match, "behavior", "error");
                if (typedError) {
                  const type = errorType(node, env);
                  if (type !== undefined) {
                    record("type", "type", undefined, 0, 0, undefined, type);
                  }
                  const expected = isExpectedError(node, env);
                  if (expected !== undefined) {
                    entry.expected = expected;
                  }
                }
                const properties = options && !typedError && !writes ? objectProperties(options, env) : undefined;
                if (options && !typedError && !writes && !properties) {
                  unknown(options);
                }
                if (properties) {
                  recordOptions(properties);
                }
                declared.sort((a, b) => a.order - b.order || a.suborder - b.suborder);
                if (operates) {
                  entry.models = declared.flatMap(({ section, name, id }) => {
                    const target = section === "models" ? definitionAt(id) : undefined;
                    return target ? [{ name, id: target.id, ...placeOf(target) }] : [];
                  });
                }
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
                return id;

                /** What the options of the call say of the node. */
                function recordOptions(properties: ObjectProperty[]): void {
                  const orders = new Map(properties.map((item, index) => [item, index]));
                  /** An option that the graph reads, which is a problem when it is there and its value is not known. */
                  const option = (key: string) => {
                    const found = property(properties, key);
                    if (!found) {
                      return undefined;
                    }
                    handled.add(key);
                    if (!found.value) {
                      unknown(found.item.node);
                    }
                    return { ...found, order: orders.get(found.item)! };
                  };
                  const depend = (name: string, dependency: number | undefined, optional = false) =>
                    entry.dependencies.push({ name, optional, ...(dependency ? { id: dependency } : {}) });
                  let position = 0;
                  const recordList = ({ node, env }: MemberValue, relation: string, order: number) => {
                    const elements = elementsOf(node, env);
                    if (!elements) {
                      unknown(node);
                    }
                    for (const element of elements ?? []) {
                      if (element.spread) {
                        unknown(element.node);
                        continue;
                      }
                      const dependency = walk(element.node, element.env);
                      record(relation, relation, dependency, order, position++);
                      depend(relation, dependency);
                    }
                  };
                  const recordUnitOfWork = (value?: MemberValue, order = properties.length) => {
                    const explicit = value && !isUndefined(value.node, value.env);
                    const dependency = explicit ? walk(value.node, value.env, "unitOfWork") : defaultUow(call);
                    if (value || dependency) {
                      record("unitOfWork", explicit ? "unitOfWork" : "defaultUnitOfWork", dependency, order);
                    }
                    depend("unitOfWork", dependency);
                    if (!dependency && !explicit) {
                      report(texts.analysis.defaultUnitOfWork, call);
                    }
                  };
                  if (handles) {
                    const unit = option("unitOfWork");
                    if (!unit) {
                      recordUnitOfWork();
                    } else if (unit.value) {
                      recordUnitOfWork(unit.value, unit.order);
                    }
                  }
                  const capabilities = isModel ? option("capabilities") : undefined;
                  if (capabilities?.value) {
                    recordList(capabilities.value, "capabilities", capabilities.order);
                  }
                  const hooks = isApi(match, "flow", "unitOfWork") ? option("hooks") : undefined;
                  if (hooks?.value) {
                    const phases = objectProperties(hooks.value.node, hooks.value.env);
                    if (!phases) {
                      unknown(hooks.value.node);
                    }
                    for (const { item, name } of inOrder(phases ?? [])) {
                      const value = finalPropertyValue(item, name);
                      if (!value) {
                        unknown(item.node);
                      } else if (hookPhases.some((phase) => phase === name)) {
                        recordList(value, `hooks.${name}`, hooks.order);
                      }
                    }
                  }
                  const port = isApi(match, "wire", "plug") ? option("port") : undefined;
                  if (port?.value) {
                    recordPorts(port.value, port.order);
                  }
                  if (match!.package === "@openknot-ts/flow" && (!loc.name || entry.instance)) {
                    const tag = property(properties, "tag")?.value;
                    const text = tag && primitive(tag.node, tag.env)?.value;
                    if (typeof text === "string" && text.trim()) {
                      delete loc.name;
                      entry.names = [text];
                      delete entry.made;
                      tagged.add(id);
                    }
                  }
                  if (inputKinds.has(kind!)) {
                    const wrapped = isApi(match, "flow", "expose") ? ["handler", "view"] : ["handler"];
                    for (const key of wrapped) {
                      const found = option(key);
                      if (!found?.value) {
                        continue;
                      }
                      const { value, order } = found;
                      const label = declaredName(value.node, value.env);
                      const dependency = walk(value.node, value.env, label);
                      const actual = definitionAt(dependency);
                      // expose wraps a forwarded reader in a query with its default scope.
                      if (key === "handler" && actual?.kind === "reader" && isApi(match, "flow", "expose")) {
                        recordUnitOfWork();
                      }
                      record(key, actual ? nodeName(actual) : (label ?? key), dependency, order);
                      depend(key, dependency);
                    }
                  }
                  const guards = isApi(match, "flow", "expose", "topic", "broadcast") ? option("guards") : undefined;
                  if (guards?.value) {
                    const listed = objectProperties(guards.value.node, guards.value.env);
                    if (!listed) {
                      unknown(guards.value.node);
                    }
                    for (const { item, name, index } of bindingsOf(listed ?? [])) {
                      const value = finalPropertyValue(item, name);
                      if (!value) {
                        unknown(item.node);
                        continue;
                      }
                      const dependency = walk(value.node, value.env, name);
                      record("guards", name, dependency, guards.order, index, item.node);
                      if (dependency) {
                        entry.references.push(dependency);
                      }
                    }
                  }
                  const requirements = option("requirements");
                  if (requirements?.value) {
                    const listed = objectProperties(requirements.value.node, requirements.value.env);
                    if (!listed) {
                      unknown(requirements.value.node);
                    }
                    for (const { item, name, index } of bindingsOf(listed ?? [])) {
                      const value = finalPropertyValue(item, name);
                      if (!value) {
                        unknown(item.node);
                        record("requirements", name, undefined, requirements.order, index);
                        depend(name, undefined);
                        continue;
                      }
                      const expression = unwrapExpression(value.node);
                      const optional =
                        isCallExpression(expression) &&
                        isApi(openKnotApi(projectFor(expression), expression.expression), "wire", "optional")
                          ? expression.arguments[0]
                          : undefined;
                      const dependency = walk(optional ?? expression, value.env, name);
                      if (dependency === undefined && !optional) {
                        needThrough(id, expression);
                      }
                      record("requirements", name, dependency, requirements.order, index);
                      depend(name, dependency, !!optional);
                    }
                  }
                  const run = property(properties, "run");
                  const body = run?.value && functionOf(run.value.node, run.value.env);
                  const project = projectFor(call);
                  // What the checker of the node types `run` at: its function, or else the option, for a function of another program.
                  const typedRun = body && projectFor(body.as) === project ? body.as : run?.item.node;
                  const runOrder = run ? orders.get(run.item)! : 0;
                  if (body && typedRun) {
                    // An error that `run` fails with, `failure(X())`, is told apart from one that it throws, `throw X()`.
                    for (const { section, name, id, at } of raisedIn(
                      body.as,
                      body.env,
                      failureTypes(project, typedRun),
                    )) {
                      record(section, name, id, runOrder, at);
                    }
                  }
                  if (operates) {
                    const found = new Map<Node, number | undefined>();
                    const recordModel = (
                      { node: model, env: context }: MemberValue,
                      name: string,
                      order: number,
                      at?: number,
                    ) => {
                      const dependency = walk(model, context, name);
                      const target = definitionAt(dependency);
                      if (target && entry.dependencies.some((edge) => edge.id === target.id)) {
                        return dependency;
                      }
                      const called = target ? nodeName(target) : name;
                      record("models", called, dependency, order, at);
                      depend(called, dependency);
                      return dependency;
                    };
                    const visitModel = (current: Node): void => {
                      if (isTypeNode(current)) {
                        return;
                      }
                      const access = memberAccess(current);
                      const receiver = access && modelReceiver(access.object, body!.env);
                      if (receiver) {
                        let model = found.get(receiver.node);
                        if (!found.has(receiver.node)) {
                          model = recordModel(receiver, access.object.getText(), runOrder, current.getStart());
                          found.set(receiver.node, model);
                        }
                        // The same factory body can refer to a different model at every call.
                        const target = definitionAt(model);
                        const member = target && access.name && membersOfModel(target).get(access.name);
                        if (member) {
                          recordUse(member, { id: entry.id });
                        }
                      }
                      current.forEachChild(visitModel);
                    };
                    if (body) {
                      visitModel(body.as);
                    } else if (run) {
                      unknown(run.value?.node ?? run.item.node);
                    }
                    // The model that the outcome of the operation is the state of is a model that it has, as one that its run
                    // refers to is.
                    const outcomes = modelsOfOutcome(
                      project,
                      call,
                      declaredInProject(project).flatMap(({ declaration, api }) =>
                        isVariableDeclaration(declaration) && isApi(api, "behavior", "model") ? [declaration] : [],
                      ),
                    );
                    // If several models share a state, prefer the declarations actually used by this run.
                    const [outcome, another] = outcomes;
                    if (outcome?.initializer && !another && isIdentifier(outcome.name)) {
                      recordModel(
                        { node: outcome.initializer, env: scope(outcome, env) },
                        outcome.name.text,
                        call.getStart(),
                      );
                    }
                    // What a generic factory was given as the model of the outcome is one too, whether or not the run calls it.
                    for (const [parameter, given] of env) {
                      const model =
                        isParameterDeclaration(parameter) && callOf(given.node, given.env, (call) => modelApi(call));
                      if (model && isOfOutcome(project, call, parameter.name)) {
                        recordModel({ node: model.call, env: model.env }, parameter.name.getText(), call.getStart());
                      }
                    }
                    entry.events = operationEvents(project, call, typedRun);
                    if (typedRun && operationChanges(project, typedRun)) {
                      entry.changes = true;
                    }
                    entry.raises = typedRun ? outcomeErrors(typedRun, env) : [];
                    // The models that the declared return type is: a `typeof` of a declaration whose initializer is a
                    // `model()` call, and that has a node. A return type that says no declaration is none.
                    entry.returns = returnedValues(project, call, typedRun).flatMap((value) => {
                      if (!isIdentifier(value.name) || !value.initializer || !modelApi(value.initializer)) {
                        return [];
                      }
                      const target = definitionAt(walk(value.initializer, scope(value, env), value.name.text));
                      return target ? [{ name: value.name.text, id: target.id, ...placeOf(target) }] : [];
                    });
                  }
                  // Model members can be an object literal or the runtime exports of a module.
                  if (isModel) {
                    for (const key of ["mutations", "queries"]) {
                      const members = option(key);
                      if (members?.value) {
                        recordMembers(key, members.value, members.order);
                      }
                    }
                    const invariants = option("invariants");
                    const value = invariants?.value?.node;
                    const checked = value && invariantsKind(projectFor(call), value);
                    if (invariants && checked) {
                      const text = unwrapExpression(value).getText();
                      record("invariants", text, undefined, invariants.order, 0, undefined, checked);
                    }
                  }
                  for (const { item, name } of bindingsOf(properties)) {
                    const { node: written, captured } = item;
                    const assigned = isPropertyAssignment(written) ? written.initializer : written;
                    if (handled.has(name) || isGetAccessorDeclaration(written) || isSetAccessorDeclaration(written)) {
                      continue;
                    }
                    const schedule = kind === "scheduler" && name === "schedule" ? scheduleText(item) : undefined;
                    const text = schedule ?? (captured ? captured.value : assigned)?.getText();
                    if (text !== undefined) {
                      const order = orders.get(item)!;
                      record(name, name, undefined, order, order, undefined, text.replace(/\s+/g, " ").slice(0, 160));
                    }
                  }
                }
                /** The functions that a model has as its mutations or as its queries. */
                function recordMembers(section: string, { node: object, env: context }: MemberValue, order: number) {
                  const members = objectProperties(object, context);
                  // A map with a member that has no known name is not enumerated: any of the others may be another than it seems.
                  const open = members ? members.find((item) => itemKey(item) === undefined)?.node : object;
                  if (open) {
                    unknown(open);
                    return;
                  }
                  for (const [position, { item, name }] of inOrder(members!).entries()) {
                    const { node: site, env: memberEnv, captured } = item;
                    const value = finalPropertyValue(item, name);
                    const body = value?.node ?? site;
                    // A module exports more than the functions of the model.
                    if (captured && (captured.plain || !isCallable(body))) {
                      continue;
                    }
                    const addOwner = (target: Node) => {
                      const owners = memberOwners.get(target) ?? [];
                      if (!owners.some((old) => old.id === id && old.section === section && old.name === name)) {
                        owners.push({ id, section, name });
                      }
                      memberOwners.set(target, owners);
                    };
                    addOwner(site);
                    // The member is its function too, and each name that the function has on the way to it.
                    for (const { node, binding } of valuesOf(body, value?.env ?? memberEnv)) {
                      addOwner(node);
                      if (binding) {
                        addOwner(binding);
                      }
                    }
                    const fn = functionOf(body, value?.env ?? memberEnv);
                    const raised = fn ? raisedIn(fn.as, fn.env) : [];
                    record(section, name, undefined, order, position, site, sourcePreview(site), {
                      errors: outcomeErrors(site, memberEnv).flatMap(({ id }) => (id === undefined ? [] : [id])),
                      throws: raised.filter(({ section }) => section === "throws").map(({ id }) => id),
                    });
                  }
                }
              }
              const target = followCall(node, env);
              if (target) {
                return walk(target.node, target.env, label);
              }
              unknown(node);
              return undefined;
            }
            unknown(node);
            return undefined;
          } finally {
            walking.delete(caller);
          }
        };
        /**
         * The errors that the function of a `run` or of a member of a model can fail with, as the type of its result says
         * (see `operationErrors`), each with the node of its definition when the graph has one. An error is the definition at
         * the place that its type alias leads to, or the only one of its type in the workspace: two of a type say nothing of
         * which this one is. Walking a definition makes its node, as it does for what any knot requires.
         */
        const outcomeErrors = (run: Node, env: Environment): ErrorRelation[] =>
          operationErrors(
            projectFor(run),
            run,
            (type) => errorIndex().get(type)?.length ?? 0,
            (definition) => isExpectedError(definition.initializer, scope(definition, env)),
          ).map((error) => {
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
                  ...placeOf(defined),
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
              const called = isCallExpression(current) ? enter(current, env) : undefined;
              const raisings =
                called && !followed.has(called.fn) ? raisedIn(called.fn, called.env, failures, followed) : [];
              for (const raised of raisings) {
                if (raised.section === "errors" && raised.type !== undefined && failures.has(raised.type)) {
                  add({ ...raised, at: current.getStart() });
                }
              }
            }
            const candidate = isThrowStatement(current)
              ? current.expression
              : isCallExpression(current) &&
                  isApi(openKnotApi(projectFor(current), current.expression), "behavior", "failure")
                ? current.arguments[0]
                : undefined;
            const invocation = candidate && unwrapExpression(candidate);
            const error =
              invocation && isCallExpression(invocation)
                ? callOf(invocation.expression, env, (call) => isApi(apiCall(call), "behavior", "error") || undefined)
                : undefined;
            const id = error && walk((invocation as CallExpression).expression, env);
            if (id !== undefined) {
              const type = errorType(error!.call, error!.env);
              add({
                section: isThrowStatement(current) ? "throws" : "errors",
                name: (invocation as CallExpression).expression.getText(),
                id,
                at: current.getStart(),
                ...(type !== undefined && { type }),
              });
            }
            current.forEachChild(visit);
          };
          visit(body);
          return found;
        };
        /** Walk the members of a composition call, and name the definitions that they are. */
        const memberIds = (call: CallExpression, env: Environment): number[] => {
          const members = call.arguments[0] && objectProperties(call.arguments[0], env);
          if (!members) {
            unknown(call);
            return [];
          }
          const ids: number[] = [];
          // What the composition groups: its members, and the compositions that are among them.
          const grouped: number[] = [];
          for (const { item, name } of bindingsOf(members)) {
            const value = finalPropertyValue(item, name);
            const id = value && walk(value.node, value.env, name);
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
          const node = unwrapExpression(input);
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
        /** Walks what a module lists: the definitions are its providers, and the ports among them its inputs. It tells whether each is known. */
        const provide = (input: Node, env: Environment, label?: string): boolean => {
          const { composition, elements, members } = sortOf(input, env);
          if (composition) {
            const ids = memberIds(composition.call, composition.env);
            const source = nodeOf(composition.call, composition.env);
            // A group of input ports is declared by what lists it, whether or not it has members; a group of anything else is no input.
            if (
              graph.inputs &&
              source !== undefined &&
              inputKinds.has(composition.api.name) &&
              !inputSources.has(source)
            ) {
              inputSources.set(source, new Set());
            }
            for (const id of ids.reverse()) {
              listProvider(id, source);
            }
            // A composition is identified, and its members are the fact of their own nodes.
            return true;
          }
          if (elements) {
            return elements
              .map(({ node, env, spread }) => {
                if (spread) {
                  unknown(node);
                }
                return !spread && provide(node, env);
              })
              .every(Boolean);
          }
          if (members) {
            const bindings = inOrder(members);
            return bindings
              .map(({ item, name }) => {
                const value = finalPropertyValue(item, name);
                if (!value) {
                  unknown(item.node);
                }
                return !!value && provide(value.node, value.env, name);
              })
              .every(Boolean);
          }
          const id = walk(input, env, label);
          if (id !== undefined) {
            listProvider(id);
          }
          return id !== undefined;
        };
        const listProvider = (id: number, source?: number) => {
          recordProvider(id);
          if (inputKinds.has(definitionAt(id)!.kind)) {
            addInput(id, source);
          }
        };
        /** Wire lists the enumerable members of each namespace, and passes over those that are no definitions. */
        const provideNamespaces = (input: Node, env: Environment): void => {
          for (const { node, env: context, spread } of elementsOf(input, env) ?? [
            { node: input, env, spread: false },
          ]) {
            const members = spread ? undefined : objectProperties(node, context);
            if (!members) {
              unknown(node);
              continue;
            }
            for (const { item, name } of inOrder(members)) {
              const value = finalPropertyValue(item, name);
              if (value) {
                const { kind, plain, fn, members, elements } = sortOf(value.node, value.env);
                if (!plain && !fn && !members && !elements && kind !== "module") {
                  provide(value.node, value.env, name);
                }
              } else if (!item.captured?.plain) {
                unknown(item.node);
              }
            }
          }
        };
        /** Why a function that composes a module throws for its sources, as Wire checks them, as far as the source tells what they are. */
        const rejection = ({ name, kinds, compositions }: Composer, sources: Element[]): string | undefined => {
          const accepts = ({ kind, composition }: Sort): boolean | undefined =>
            kind ? kinds.has(kind) : composition && compositions.has(composition.api.name);
          for (const { node, env, absent, spread } of sources) {
            if (node.kind === SyntaxKind.OmittedExpression && !absent) {
              return texts.analysis.loaderExpected(name);
            }
            const sort: Sort = absent ? { plain: true } : sortOf(node, env);
            const text = spread && primitive(node, env)?.value;
            if (spread && typeof text !== "string") {
              if (sort.plain || sort.members) {
                return texts.analysis.notIterable(name, node.getText());
              }
              continue;
            }
            if (text !== "" && (sort.plain || sort.elements)) {
              return texts.analysis.invalidSource(name);
            }
            // Wire takes an object for a definition by its `kind`, whoever makes it.
            const written = sort.members && property(sort.members, "kind")?.value;
            const kind = sort.kind ?? (written && primitive(written.node, written.env)?.value);
            if (accepts(sort) === false || (typeof kind === "string" && !kinds.has(kind))) {
              const given = kind ?? `${sort.composition!.api.name} composition`;
              return texts.analysis.notAccepted(name, String(given), node.getText());
            }
            for (const { item, name: key } of inOrder(sort.members ?? [])) {
              const value = finalPropertyValue(item, key);
              const member: Sort = value
                ? sortOf(value.node, value.env)
                : { ...(item.captured?.plain && { plain: true }) };
              const known = member.members?.every((item) => itemKey(item) !== undefined);
              if (member.plain || member.fn || member.elements || known || accepts(member) === false) {
                return texts.analysis.invalidExport(name, key);
              }
            }
          }
          return undefined;
        };

        /** What an override gives, as the source of a value that is a constant, or an array or an object of them, writes it. */
        const overrideText = (input: Node, env: Environment): string | undefined => {
          const constant = primitive(input, env);
          if (constant) {
            return primitiveText(constant.value);
          }
          const elements = elementsOf(input, env);
          const members = elements ? undefined : objectProperties(input, env);
          const values: (MemberValue | undefined)[] | undefined =
            elements ?? members?.map((item) => finalPropertyValue(item, itemKey(item) ?? ""));
          return values?.every((value) => value && overrideText(value.node, value.env) !== undefined)
            ? valueAs(input, env, (node) =>
                isArrayLiteralExpression(node) || isObjectLiteralExpression(node) ? node : undefined,
              )?.as.getText()
            : undefined;
        };
        const applyOverrides = (input: Node, env: Environment): void => {
          for (const { node, env: context, spread } of elementsOf(input, env) ?? [{ node: input, env, spread: true }]) {
            if (spread) {
              unknown(node);
            } else {
              applyOverride(node, context);
            }
          }
        };
        const applyOverride = (input: Node, env: Environment): void => {
          const call = callOf(input, env, (call) => isApi(apiCall(call), "wire", "override") || undefined);
          const [first, second] = call?.call.arguments ?? [];
          const properties = call ? undefined : objectProperties(input, env);
          const target = first && call ? { node: first, env: call.env } : property(properties ?? [], "target")?.value;
          const value = second && call ? { node: second, env: call.env } : property(properties ?? [], "value")?.value;
          const entry = definitionAt(target && walk(target.node, target.env));
          if (!entry) {
            unknown(target?.node ?? input);
            return;
          }
          entry.binding = "override";
          const text = value && overrideText(value.node, value.env);
          if (text === undefined) {
            delete entry.overrideValue;
            unknown(value?.node ?? input);
          } else {
            entry.overrideValue = text;
          }
        };
        return { describe };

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
        function memberAccess(node: Node): MemberRead | undefined {
          let fn: Node;
          if (isCallExpression(node)) {
            fn = unwrapExpression(node.expression);
            // Direct member expressions are visited separately, including references passed as callbacks.
            if (!isIdentifier(fn)) {
              return;
            }
          } else if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
            // Binding a member to a local name is not a use. Resolve it at the call site.
            let parent = node.parent;
            while (unwrapExpression(parent) === node) {
              parent = parent.parent;
            }
            if (
              isVariableDeclaration(parent) &&
              parent.initializer &&
              unwrapExpression(parent.initializer) === node &&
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
            if (!decl || visited.has(decl)) {
              return;
            }
            visited.add(decl);
            if (isBindingElement(decl)) {
              return readOf(decl);
            }
            const initial = initialOf(decl);
            if (!initial) {
              return;
            }
            fn = unwrapExpression(initial);
          }
          return readOf(fn);
        }
        /** The model that an expression evaluates to. */
        function modelReceiver(receiver: Node, env: Environment): MemberValue | undefined {
          return valueAs(receiver, env, modelApi);
        }
        // Resolve the receiver before matching a member. Two models may export the same name.
        function indexMemberUses(declared: Iterable<number>, packages: ReadonlySet<string>) {
          if (!memberOwners.size) {
            return;
          }
          const membersById = new Map<number, Map<string, Member>>();
          const names = new Set<string>();
          for (const id of declared) {
            const model = definitionAt(id);
            if (model?.kind !== "model") {
              continue;
            }
            const members = membersOfModel(model);
            for (const name of members.keys()) {
              names.add(name);
            }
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
            if (access?.name && names.has(access.name)) {
              const model = modelReceiver(access.object, rootEnv);
              const member = model && membersById.get(nodeOf(model.node, model.env) ?? 0)?.get(access.name);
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
          rootScope = rootEnv;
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
          indexMemberUses(declaredAs.values(), all);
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
            const declared = [...inputSources.keys()];
            if (declared.length !== effective.length || declared.some((id, at) => id !== effective[at])) {
              graph.declaredInputs = declared;
            }
          }
          const entries = graph.definitions
            .filter(({ id }) => providers.roots.has(id) && !inputs.has(id))
            .map((node) => ({ name: nodeName(node), id: node.id }));
          if (entries.length) {
            (graph.composition ??= []).unshift({ name: "providers", entries });
          }
          return graph;
        }
      };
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
      const literalState = (
        input: Node,
        env: Environment = rootScope,
      ): { truthy: boolean; nullish: boolean } | undefined => {
        const constant = primitive(input, env);
        return constant && { truthy: !!constant.value, nullish: (constant.value ?? undefined) === undefined };
      };
      const switchStart = (
        statement: SwitchStatement,
        env: Environment,
        evaluate: (expression: Node, uncertain: boolean) => void,
      ): number | undefined => {
        const value = primitive(statement.expression, env);
        let uncertain = value === undefined;
        let fallback = -1;
        for (const [index, clause] of statement.caseBlock.clauses.entries()) {
          if (!isCaseClause(clause)) {
            fallback = index;
            continue;
          }
          evaluate(clause.expression, uncertain);
          const candidate = primitive(clause.expression, env);
          if (candidate === undefined) {
            uncertain = true;
          } else if (value && candidate.value === value.value) {
            return uncertain ? undefined : index;
          }
        }
        return uncertain ? undefined : fallback;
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
      type Loop = WhileStatement | DoStatement | ForStatement | ForOfStatement | ForInStatement;
      const isLoop = (node: Node): node is Loop =>
        isWhileStatement(node) ||
        isDoStatement(node) ||
        isForStatement(node) ||
        isForOfStatement(node) ||
        isForInStatement(node);
      const isShortCircuitOperator = (op: SyntaxKind) =>
        isLogicalOperator(op) || op === SyntaxKind.QuestionQuestionToken;
      const shortCircuits = (operator: SyntaxKind, left: Node, env: Environment): boolean | undefined => {
        const state = literalState(left, env);
        if (!state) {
          return undefined;
        }
        return operator === SyntaxKind.QuestionQuestionToken
          ? !state.nullish
          : operator === SyntaxKind.BarBarToken
            ? state.truthy
            : !state.truthy;
      };
      /**
       * The statement that a jump ends, in the function that it is in: for a `break` the loop, the `switch` or the labelled statement,
       * for a `continue` the body of the loop, whose turn ends, and for a `throw` the block of the `try` that catches it.
       */
      const endedBy = (jump: BreakStatement | ContinueStatement | ThrowStatement): Node | undefined => {
        const label = isThrowStatement(jump) ? undefined : jump.label?.text;
        let inner: Node = jump;
        for (let node = jump.parent; node && !isFunctionLikeDeclaration(node); node = node.parent) {
          if (isThrowStatement(jump)) {
            if (isTryStatement(node) && node.catchClause && node.tryBlock === inner) {
              return inner;
            }
          } else if (label === undefined ? isLoop(node) : isLabeledStatement(node) && node.label.text === label) {
            let ended = node;
            while (isContinueStatement(jump) && isLabeledStatement(ended)) {
              ended = ended.statement;
            }
            return isContinueStatement(jump) && isLoop(ended) ? ended.statement : ended;
          } else if (isBreakStatement(jump) && label === undefined && isSwitchStatement(node)) {
            return node;
          }
          inner = node;
        }
        return undefined;
      };
      /** What reads the parts that `runs` finds to run: a statement or an expression that decides nothing, and whether it is known to run once. */
      type Reader = { read: (part: Node, uncertain: boolean) => void; unsure?: () => void };
      const setBindings = (env: Environment, bindings: Environment) => {
        env.clear();
        for (const [key, value] of bindings) {
          env.set(key, value);
        }
      };
      /** The bindings that are the same in each. */
      const shared = (first: Environment, ...others: Environment[]): Environment =>
        new Map([...first].filter(([key, value]) => others.every((other) => other.get(key) === value)));
      /** Runs what may run in the place of each other, and keeps of the bindings those that each one that goes on leaves the same. */
      const alternatives = (env: Environment, ...branches: (() => boolean)[]): boolean => {
        const before = new Map(env);
        const open = branches.flatMap((branch) => {
          setBindings(env, before);
          return branch() ? [new Map(env)] : [];
        });
        const [first, ...others] = open;
        if (first) {
          setBindings(env, shared(first, ...others));
        }
        return !!first;
      };
      /**
       * Reads the parts of a statement or of an expression that run, in the order in which they run, as far as constants decide it. What
       * runs only in some cases, or in the turns of a loop, is uncertain, and so is what a jump may have passed over: `ended` has the
       * statements that jumps end, until each is left, with the bindings that hold there. It tells whether what follows the part runs.
       */
      const runs = (
        input: Node,
        env: Environment,
        uncertain: boolean,
        reader: Reader,
        ended = new Map<Node, Environment>(),
      ): boolean => {
        const on = (part: Node | undefined, unsure = false): boolean => {
          if (unsure) {
            reader.unsure?.();
          }
          return !part || runs(part, env, uncertain || unsure || ended.size > 0, reader, ended);
        };
        const list = (statements: readonly Node[], unsure = false) =>
          statements.every((statement) => on(statement, unsure));
        const either = (
          truthy: boolean | undefined,
          whenTrue: Node | undefined,
          whenFalse: Node | undefined,
        ): boolean =>
          truthy === undefined
            ? alternatives(
                env,
                () => on(whenTrue, true),
                () => on(whenFalse, true),
              )
            : on(truthy ? whenTrue : whenFalse);
        /** Leaves a statement, which jumps may have ended too. */
        const leave = (statement: Node, reached: boolean): boolean => {
          const bindings = ended.get(statement);
          if (!bindings) {
            return reached;
          }
          ended.delete(statement);
          setBindings(env, reached ? shared(env, bindings) : bindings);
          return true;
        };
        /** Runs a turn of a loop whose turns are not counted, and tells whether it may end by itself. */
        const turn = (body: Node, next?: Node): boolean => {
          let ends = false;
          alternatives(
            env,
            () => true,
            () => (ends = leave(body, on(body, true)) && on(next, true)),
          );
          return ends;
        };
        const node = unwrapExpression(input);
        if (isReturnStatement(node)) {
          on(node.expression);
          return false;
        }
        if (isThrowStatement(node) || isBreakStatement(node) || isContinueStatement(node)) {
          if (isThrowStatement(node)) {
            on(node.expression);
          }
          const statement = endedBy(node);
          if (statement) {
            const bindings = ended.get(statement);
            ended.set(statement, bindings ? shared(env, bindings) : new Map(env));
          }
          return false;
        }
        if (isBlock(node) || isSourceFile(node)) {
          return list(node.statements);
        }
        if (isLabeledStatement(node)) {
          return leave(node, on(node.statement));
        }
        if (isIfStatement(node)) {
          on(node.expression);
          return either(literalState(node.expression, env)?.truthy, node.thenStatement, node.elseStatement);
        }
        if (isConditionalExpression(node)) {
          on(node.condition);
          return either(literalState(node.condition, env)?.truthy, node.whenTrue, node.whenFalse);
        }
        if (isBinaryExpression(node) && isShortCircuitOperator(node.operatorToken.kind)) {
          on(node.left);
          const skipped = shortCircuits(node.operatorToken.kind, node.left, env);
          return either(skipped, undefined, node.right);
        }
        if (isTryStatement(node)) {
          const { tryBlock, catchClause } = node;
          const goesOn =
            catchClause && mayThrow(tryBlock)
              ? alternatives(
                  env,
                  () => {
                    const reached = on(tryBlock);
                    ended.delete(tryBlock);
                    return reached;
                  },
                  () => on(catchClause.block, true),
                )
              : on(tryBlock);
          return on(node.finallyBlock) && goesOn;
        }
        if (isSwitchStatement(node)) {
          on(node.expression);
          const { clauses } = node.caseBlock;
          const start = switchStart(node, env, on);
          return leave(
            node,
            start === undefined
              ? alternatives(
                  env,
                  ...clauses.map((clause) => () => list(clause.statements, true)),
                  ...(clauses.every(isCaseClause) ? [() => true] : []),
                )
              : start < 0 || list(clauses.slice(start).flatMap((clause) => [...clause.statements])),
          );
        }
        if (isWhileStatement(node) || isForStatement(node)) {
          const condition = isForStatement(node) ? node.condition : node.expression;
          if (isForStatement(node)) {
            on(node.initializer);
          }
          on(condition);
          const truthy = condition ? literalState(condition, env)?.truthy : true;
          if (truthy === false) {
            return true;
          }
          turn(node.statement, isForStatement(node) ? node.incrementor : undefined);
          return leave(node, !truthy);
        }
        if (isDoStatement(node)) {
          const truthy = literalState(node.expression, env)?.truthy;
          return leave(
            node,
            truthy === false
              ? leave(node.statement, on(node.statement)) && on(node.expression)
              : turn(node.statement, node.expression) && !truthy,
          );
        }
        if (isForOfStatement(node) || isForInStatement(node)) {
          on(node.expression);
          if (!isForOfStatement(node) || elementsOf(node.expression, env)?.length !== 0) {
            turn(node.statement);
          }
          return leave(node, true);
        }
        if (!(isCallExpression(node) && node.questionDotToken && literalState(node.expression, env)?.nullish)) {
          reader.read(input, uncertain);
        }
        return true;
      };
      /** Whether a function writes to one of its bindings before a node of its body. */
      const writtenBefore = (binding: Node, at: Node): boolean => {
        let fn: Node | undefined = binding.parent;
        while (fn && !isFunctionLikeDeclaration(fn)) {
          fn = fn.parent;
        }
        let written = false;
        const scan = (node: Node): void => {
          if (written || node.getStart() >= at.getStart() || isFunctionLikeDeclaration(node)) {
            return;
          }
          const target = writeTarget(node);
          if (target) {
            forEachWriteTarget(target, (value) => {
              written ||= writtenBinding(projectFor(value), value) === binding;
            });
          }
          node.forEachChild(scan);
        };
        if (fn && isLocalFunction(fn)) {
          fn.body.forEachChild(scan);
        }
        return written;
      };
      /** What a statement that is an expression makes of the bindings of the function that it is in. */
      const rebind = (expression: Node, env: Environment): void => {
        /** Forgets each binding that a part of the program names, since it may be written there. */
        const forget = (node: Node): void => {
          if (isIdentifier(node)) {
            env.delete(declaration(node)!);
          } else {
            node.forEachChild(forget);
          }
        };
        if (!env.size) {
          return;
        }
        if (isBinaryExpression(expression) && expression.operatorToken.kind === SyntaxKind.EqualsToken) {
          const target = isIdentifier(expression.left) ? declaration(expression.left) : undefined;
          if (target && env.has(target)) {
            env.set(target, { node: expression.right, env: new Map(env) });
          } else if (isPropertyAccessExpression(expression.left) || isElementAccessExpression(expression.left)) {
            forget(expression.left.expression);
          }
        } else if (
          isCallExpression(expression) &&
          !openKnotApi(projectFor(expression), expression.expression) &&
          !isObjectKeysRead(projectFor(expression), expression)
        ) {
          expression.arguments.forEach(forget);
          const called = functionOf(expression.expression, env);
          if (called) {
            forget(called.as.body);
          }
        }
      };
      /** Finds the launches that a part of a program runs, for the call of its module that `origin` is. */
      const discover = (part: Node, origin: Node, env: Environment, stack: Set<Node>, issues: Set<string>): boolean =>
        runs(part, env, false, {
          unsure: () => issues.add(texts.analysis.wrapperControlFlow),
          read: (input) => {
            const read = (part: Node) => discover(part, origin, env, stack, issues);
            const node = unwrapExpression(input);
            const list = isVariableStatement(node) ? node.declarationList : node;
            if (isVariableDeclarationList(list)) {
              for (const { initializer } of list.declarations) {
                if (initializer) {
                  read(initializer);
                }
              }
            } else if (isExpressionStatement(node)) {
              read(node.expression);
              rebind(unwrapExpression(node.expression), env);
            } else if (isAwaitExpression(node) || isVoidExpression(node)) {
              read(node.expression);
            } else if (isCallExpression(node)) {
              node.arguments.forEach(read);
              discoverCall(node, origin, env, stack, issues);
            }
          },
        });
      const discoverCall = (
        current: CallExpression,
        origin: Node,
        env: Environment,
        stack: Set<Node>,
        issues: Set<string>,
      ): void => {
        for (const { node: callee, env: context } of valuesOf(current.expression, env)) {
          const binding = isIdentifier(callee) ? declaration(callee) : undefined;
          if (binding && context.has(binding) && writtenBefore(binding, current)) {
            issues.add(texts.analysis.wrapperControlFlow);
            return;
          }
          const [application, overrides] = current.arguments;
          if (application && isApi(openKnotApi(projectFor(callee), callee, origin), "wire", "runApplication")) {
            const startupEnv = new Map(env);
            const { name, invocation } = launchOf(startAnchor(origin), startedApplication(origin));
            add(
              origin,
              name,
              "app",
              () => createAnalysis(application, startupEnv, overrides, undefined, true),
              invocation,
              declarationBody(current, current),
            );
            return;
          }
        }
        const called = enter(current, env);
        if (!called || inClass(called.fn) || ("asteriskToken" in called.fn && called.fn.asteriskToken)) {
          return;
        }
        const { fn } = called;
        if (stack.has(fn) || stack.size >= 16) {
          issues.add(texts.analysis.wrapperRecursion);
          return;
        }
        // What the body assigns to its parameters is told by the order of its statements, and is not of the call elsewhere.
        const next = new Map(called.env);
        owners.set(next, owners.get(called.env)!);
        entering.add(current);
        const nested = new Set(stack).add(fn);
        discover(fn.body, origin, next, nested, issues);
        entering.delete(current);
      };
      /** Whether an expression names what something else declares or makes: an alias of it, which declares nothing. */
      const isAlias = (input: Node, env: Environment): boolean => {
        const node = unwrapExpression(input);
        return (
          (isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node)) &&
          !!step(node, env)?.value
        );
      };
      const standaloneRoot = (
        input: Node,
        env: Environment,
      ): { kind: "flow" | "behavior"; composes?: Composition["composes"] } | undefined => {
        for (const { node, env: context } of valuesOf(input, env)) {
          const selected = selectionSource(node);
          if (selected) {
            return once(node, context, () => standaloneRoot(selected, context));
          }
          const match = apiCall(node);
          const api = match?.complete ? match : isCallExpression(node) ? composedApi(node) : undefined;
          if (isApi(api, "flow", "provideFlow")) {
            return { kind: "flow", composes: "provide" };
          }
          if (isApi(api, "flow", ...inputKinds, "command", "query")) {
            return { kind: "flow" };
          }
          if (isApi(api, "behavior", "provideBehavior", "standalone")) {
            return { kind: "behavior", composes: api!.name === "standalone" ? "standalone" : "provide" };
          }
          if (isApi(api, "behavior", "operation", "model")) {
            return { kind: "behavior" };
          }
        }
        return undefined;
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
      const makesDeclaredNode = (input: Node, env: Environment): boolean =>
        isCallExpression(unwrapExpression(input)) &&
        !!callOf(input, env, (call) => {
          const match = apiCall(call);
          return composedApi(call) ?? (match?.complete && kindOf(match) ? match : undefined);
        });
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
        // A file of a package that is not read is of no project that is.
        const found = [...workspaceFiles].filter(inRegion).flatMap((file) => {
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
            const file = probe?.runtime ?? runtimeOf(owner).resolve(importer, specifier, "require");
            return file ? { file, project: probe?.project ?? owner } : undefined;
          }
          const decl = symbolFor(owner, node)?.declarations[0]?.resolve();
          const initial = initialOf(decl);
          if (initial) {
            const visited = seen ?? new Set<Node>();
            return visited.has(initial) ? undefined : required(initial, visited.add(initial));
          }
          if (
            decl &&
            isImportEqualsDeclaration(decl) &&
            !decl.isTypeOnly &&
            isExternalModuleReference(decl.moduleReference)
          ) {
            const literal = decl.moduleReference.expression;
            const symbol = literal && symbolAt(owner, literal);
            const file = literal && isStringLiteral(literal) && symbol && requiredFile(owner, literal, symbol);
            return file ? { file, project: owner } : undefined;
          }
          return undefined;
        };
        const requiredMember = (node: Node) => {
          const read = readOf(node);
          const target = read && required(read.object);
          return read && target && read.name !== undefined ? { target, name: read.name } : undefined;
        };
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
            return memberKey(node, elementKey) !== undefined && forwarding(node.expression);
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
      const topBindings: Environment = new Map();
      const readModule = (node: Node, uncertain: boolean, inFunction: boolean, withinClass: boolean): void => {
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
          bound = destructuredValue(node, rootScope);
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
            for (const { node: held, env, binding, absent } of valuesOf(value, valueEnv)) {
              // What a call makes is of the declaration that calls: another one that calls the same function has another.
              if (owners.has(env)) {
                break;
              }
              if (!absent && held !== unwrapExpression(value)) {
                origin = binding ?? held;
              }
              if (!isAlias(held, env)) {
                break;
              }
            }
            if (composes) {
              add(anchor, name, kind, () => createAnalysis(value, valueEnv, undefined, name));
              candidates.push({ kind, declaration: node, origin, composes, target: targets.at(-1)! });
            } else if (!isAlias(bound ? bindingOwner!.initializer! : value, valueEnv)) {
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
        const reader: Reader = {
          read: (part, uncertain) => readModule(part, uncertain, inFunction || fn, nestedClass),
        };
        node.forEachChild((child) => {
          runs(child, topBindings, uncertain, reader);
        });
      };
      runs(source, topBindings, false, { read: (part, uncertain) => readModule(part, uncertain, false, false) });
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
    // The targets of the packages that are not read are what they were read as last.
    for (const target of region && before ? before.targets : []) {
      if (!region!.has(declaringPackage(target))) {
        targets.push(target);
      }
    }
    const sorted = targets.sort(targetOrder);
    const launches = sorted.filter((target) => target.application.kind === "app");
    const flowCandidates = new Map<Target, Target[]>();
    /**
     * The nodes of a Flow that are its own, which a container of it wires: its roots and what its package declares. What it only
     * depends on, such as an error of the framework, is every Flow's.
     */
    const ownNodes = (target: Target) => {
      const flow = describe(target);
      const flowUnused = new Set(flow.unused);
      const roots = new Set(flow.composition?.find(({ name }) => name === "providers")?.entries.map(({ id }) => id));
      const directory = declaringPackage(target);
      return flow.definitions.filter(
        ({ id, location }) =>
          !flowUnused.has(id) && (roots.has(id) || (location !== undefined && packageOf(location.file) === directory)),
      );
    };
    /**
     * The launches that can hold a node of a Flow's own: a node is declared in a file, and a launch has the nodes of the files of the
     * packages that it is described from. A node that is declared outside the workspace, in a package that is installed, may be
     * any launch's.
     */
    const containerCandidates = (target: Target): Target[] => {
      let found = flowCandidates.get(target);
      if (!found) {
        const files = ownNodes(target).flatMap((node) => placesOf(node).map(({ file }) => file));
        const anywhere = files.some((file) => !inWorkspace(file) || file.split(sep).includes("node_modules"));
        const own = new Set(files.map(packageOf));
        found = launches.filter(
          (launch) => anywhere || [...reach.of(declaringPackage(launch))].some((directory) => own.has(directory)),
        );
        flowCandidates.set(target, found);
      }
      const missing = found.filter((launch) => !covers(launch));
      if (missing.length) {
        throw new Uncovered(missing.map(({ application }) => application.id));
      }
      return found;
    };
    /**
     * The containers of a Flow: the launches that wire a node of its own, and those that an unresolved selection may have taken it from.
     * Its own are its roots and what its package declares. What it only depends on, such as an error of the framework, is every Flow's.
     */
    const containersOf = (target: Target): ContainerMatch[] => {
      if (target.application.kind !== "flow") {
        return [];
      }
      const flowNodes = new Set(ownNodes(target).flatMap((node) => nodeIdentity(node, undefined) ?? []));
      return containerCandidates(target).flatMap((launch) => {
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
    return await use(sorted, describe, importersOf, inspect, containersOf, inputs, running, {
      whole: !region,
      covers,
      candidates: containerCandidates,
      holds: holdsIn(sorted),
    });
  } finally {
    analysis?.close();
  }
}
