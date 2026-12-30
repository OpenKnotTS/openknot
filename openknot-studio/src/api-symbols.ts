import {
  commonjsModule,
  moduleSource,
  relativeRuntime,
  resolveRequire,
  resolveRuntime,
  runtimeProject,
  runtimeRequire,
  staticImportMode,
} from "./commonjs-snapshot.ts";
import { readManifest } from "./manifest.ts";
import { forEachWriteTarget, isPrototypeSetter, singleReturn, staticString, writeTarget } from "./syntax.ts";
import { findPackageJSON } from "node:module";
import { dirname, join, parse, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import {
  isAsExpression,
  isArrayBindingPattern,
  isArrayLiteralExpression,
  isBigIntLiteral,
  isPrefixUnaryExpression,
  isVoidExpression,
  isBindingElement,
  isCallExpression,
  isClassLikeDeclaration,
  isComputedPropertyName,
  isConstructorDeclaration,
  isDecorator,
  isElementAccessExpression,
  isIdentifier,
  isIfStatement,
  isJsxElement,
  isJsxFragment,
  isJsxSelfClosingElement,
  isImportDeclaration,
  isImportClause,
  isImportSpecifier,
  isImportEqualsDeclaration,
  isExternalModuleReference,
  isExpressionWithTypeArguments,
  isHeritageClause,
  isNamedImports,
  isNamespaceImport,
  isNamespaceExport,
  isNamedExports,
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isFunctionLikeDeclaration,
  isNonNullExpression,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isSpreadAssignment,
  isSatisfiesExpression,
  isTypeAssertion,
  isTypeLiteralNode,
  isTypeNode,
  isTypeReferenceNode,
  isVariableDeclaration,
  isVariableDeclarationList,
  NodeFlags,
  SyntaxKind,
  isArrowFunction,
  isBinaryExpression,
  isBlock,
  isDeleteExpression,
  isExpressionStatement,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isSetAccessorDeclaration,
  isMethodDeclaration,
  isNumericLiteral,
  isReturnStatement,
  isSpreadElement,
  isThrowStatement,
  isVariableStatement,
} from "typescript/unstable/ast";
import type {
  CallExpression,
  Node,
  ObjectLiteralExpression,
  BindingElement,
  PropertyAssignment,
  PropertyDeclaration,
  PropertySignatureDeclaration,
  ShorthandPropertyAssignment,
  SourceFile,
} from "typescript/unstable/ast";
import { ModuleKind, SignatureKind, SymbolFlags } from "typescript/unstable/sync";
import type { Project, Type } from "typescript/unstable/sync";
import type { Symbol as TypeScriptSymbol } from "typescript/unstable/sync";

const packages = new Set(["@openknot-ts/wire", "@openknot-ts/flow", "@openknot-ts/behavior"]);

const moduleReachability = new WeakMap<Project, Map<string, Set<string>>>();
const symbolCache = new WeakMap<
  Project,
  {
    locations: WeakMap<Node, TypeScriptSymbol | null>;
    shorthands: WeakMap<Node, TypeScriptSymbol | null>;
    aliases: WeakMap<TypeScriptSymbol, TypeScriptSymbol>;
    commonJs: WeakMap<TypeScriptSymbol, CommonJsReference | undefined>;
    declared: WeakMap<CallExpression, DeclaredApi | undefined>;
    factoryTypes: WeakMap<Type, boolean>;
    indexed: WeakMap<SourceFile, "readers" | "all">;
  }
>();
const exportCache = new WeakMap<Project, WeakMap<TypeScriptSymbol, readonly TypeScriptSymbol[]>>();
const importUses = new WeakMap<Project, WeakMap<Node, boolean>>();
const jsxUses = new WeakMap<Project, WeakMap<SourceFile, Set<TypeScriptSymbol>>>();
const commonJsFormats = new WeakMap<Project, WeakMap<SourceFile, boolean>>();

/** Checker results belong to a project snapshot and may be reused throughout that request. */
function symbolsOf(project: Project) {
  let cache = symbolCache.get(project);
  if (!cache) {
    cache = {
      locations: new WeakMap(),
      shorthands: new WeakMap(),
      aliases: new WeakMap(),
      commonJs: new WeakMap(),
      declared: new WeakMap(),
      factoryTypes: new WeakMap(),
      indexed: new WeakMap(),
    };
    symbolCache.set(project, cache);
  }
  return cache;
}

export function symbolAt(project: Project, node: Node): TypeScriptSymbol | undefined {
  const cache = symbolsOf(project).locations;
  if (!cache.has(node)) {
    cache.set(node, project.checker.getSymbolAtLocation(node) ?? null);
  }
  return cache.get(node) ?? undefined;
}

/** Declaration names and literal property keys introduce names. Shorthand properties still read a value. */
export function isReaderName(name: Node) {
  const parent = name.parent;
  return !(
    ((isVariableDeclaration(parent) || isPropertyAssignment(parent)) && parent.name === name) ||
    (isBindingElement(parent) && (parent.name === name || parent.propertyName === name))
  );
}

function loadSymbols(project: Project, names: Node[]) {
  if (names.length) {
    const { locations } = symbolsOf(project);
    const symbols = project.checker.getSymbolAtLocation(names);
    names.forEach((name, i) => locations.set(name, symbols[i] ?? null));
  }
}

/** Resolve reachable calls in one checker request per module, reusing bindings already read for its declarations. */
export function indexCallSymbols(project: Project, calls: Iterable<CallExpression>) {
  const { locations } = symbolsOf(project);
  const names: Node[] = [];
  const add = (node: Node) => {
    if (!locations.has(node)) {
      names.push(node);
    }
  };
  for (const call of calls) {
    const callee = unwrapExpression(call.expression);
    if (isIdentifier(callee)) {
      add(callee);
    } else if (isPropertyAccessExpression(callee) || isElementAccessExpression(callee)) {
      add(callee);
      add(isPropertyAccessExpression(callee) ? callee.name : callee.argumentExpression);
      if (isIdentifier(callee.expression)) {
        add(callee.expression);
      }
    }
  }
  loadSymbols(project, names);
}

/** Request each file's symbols in bulk. Conformance also compares bindings at declaration sites. */
export function indexSymbols(project: Project, file: SourceFile, mode: "readers" | "all") {
  const { indexed, locations } = symbolsOf(project);
  const known = indexed.get(file);
  if (known === "all" || known === mode) {
    return;
  }
  const names: Node[] = [];
  const collect = (node: Node): void => {
    if (isIdentifier(node)) {
      if (
        !locations.has(node) &&
        (mode === "all" || isReaderName(node)) &&
        !isShorthandPropertyAssignment(node.parent)
      ) {
        names.push(node);
      }
    } else {
      node.forEachChild(collect);
    }
  };
  for (const statement of file.statements) {
    if (
      mode === "all" ||
      (!isImportDeclaration(statement) && !isImportEqualsDeclaration(statement) && !isExportDeclaration(statement))
    ) {
      collect(statement);
    }
  }
  loadSymbols(project, names);
  indexed.set(file, mode);
}

export function shorthandValue(project: Project, node: Node): TypeScriptSymbol | undefined {
  const cache = symbolsOf(project).shorthands;
  if (!cache.has(node)) {
    cache.set(node, project.checker.getShorthandAssignmentValueSymbol(node) ?? null);
  }
  return cache.get(node) ?? undefined;
}

export function aliasTarget(project: Project, symbol: TypeScriptSymbol): TypeScriptSymbol {
  const cache = symbolsOf(project).aliases;
  let target = cache.get(symbol);
  if (!target) {
    target = project.checker.getAliasedSymbol(symbol);
    cache.set(symbol, target);
  }
  return target;
}

export function moduleExports(project: Project, symbol: TypeScriptSymbol): readonly TypeScriptSymbol[] {
  let cache = exportCache.get(project);
  if (!cache) {
    exportCache.set(project, (cache = new WeakMap()));
  }
  let result = cache.get(symbol);
  if (!result) {
    result = project.checker.getExportsOfModule(symbol);
    cache.set(symbol, result);
  }
  return result;
}

export function isCommonJs(project: Project, file: SourceFile): boolean {
  let cache = commonJsFormats.get(project);
  if (!cache) {
    commonJsFormats.set(project, (cache = new WeakMap()));
  }
  const cached = cache.get(file);
  if (cached !== undefined) {
    return cached;
  }
  let commonJs = project.program.getSourceFileMetadata(file.fileName)?.impliedNodeFormat === ModuleKind.CommonJS;
  if (!/\.[cm][jt]s$/.test(file.fileName)) {
    // Without a package scope, the compiler's module format stands.
    const manifest = findPackageJSON(pathToFileURL(file.fileName));
    if (manifest && readManifest(manifest)?.type === "module") {
      commonJs = false;
    }
    const module = project.compilerOptions.module;
    if (
      file.externalModuleIndicator &&
      module !== undefined &&
      ((module >= ModuleKind.ES2015 && module <= ModuleKind.ESNext) || module === ModuleKind.Preserve)
    ) {
      commonJs = false;
    }
  }
  cache.set(file, commonJs);
  return commonJs;
}

type RequiredMember = { file: string; name: string };
type CommonJsEntry = {
  anchor: Node;
  value: Node;
  captured?: Node;
  forwarded?: RequiredMember;
  enumerable?: boolean;
  configurable?: boolean;
  writable?: boolean;
  getter?: true;
  setter?: Node;
  unreadable?: true;
  undefinedValue?: true;
  emittedMarker?: true;
};
type PropertyRead = { entry?: CommonJsEntry; missing: boolean };
type LocalObject = {
  entries: ReadonlyMap<string, CommonJsEntry>;
  tupleLength: number | undefined;
  uncertain: boolean;
  changed: boolean;
  read(key: string): PropertyRead;
};
type MarkerEffect =
  | { load: string; uncertain: boolean }
  | { file: string; entry: CommonJsEntry | undefined; uncertain: boolean; inherited?: true };
type CommonJsState = {
  exports: Map<string, CommonJsEntry>;
  /** Direct export assignments, including writes that a later assignment replaces. */
  exportAssignments: Set<Node>;
  suppressed: Set<string>;
  forwarded?: { file: string; touched: ReadonlySet<string> };
  markerEffects: MarkerEffect[];
  written: boolean;
  uncertain: boolean;
  replaced: boolean;
  replacement?: Node;
  inheritedMarker?: PropertyRead;
  localObject?: (node: Node) => LocalObject | undefined;
  mutations: Map<string, { entries: ReadonlyMap<string, CommonJsEntry | undefined>; unknown: boolean }>;
};
const commonJsCache = new WeakMap<Project, WeakMap<Node, CommonJsState>>();
/** Interpret synchronous writes, keeping the identity of each object and lexical binding. */
export function commonJsState(source: Node, project: Project, before?: Node): CommonJsState {
  const file = source.getSourceFile();
  const cutoff = before?.getSourceFile() === file ? before.getStart(file) : undefined;
  const checkpoint = cutoff === undefined ? file : before!;
  let cache = commonJsCache.get(project);
  if (!cache) {
    commonJsCache.set(project, (cache = new WeakMap()));
  }
  const cached = cache.get(checkpoint);
  if (cached) {
    return cached;
  }
  const state: CommonJsState = {
    exports: new Map(),
    exportAssignments: new Set(),
    suppressed: new Set(),
    markerEffects: [],
    written: false,
    uncertain: false,
    replaced: false,
    mutations: new Map(),
  };
  cache.set(checkpoint, state);
  const commonJs = isCommonJs(project, file);
  const emittedMarker = commonJs && emitsCommonJsMarker(file);

  type ObjectValue = {
    entries: Map<string, CommonJsEntry>;
    touched: Set<string>;
    uncertain: boolean;
    required?: string;
    member?: "default";
    tupleLength?: number;
    modified?: Set<string>;
    escaped?: true;
    prototype?: ObjectValue | null;
    unknownPrototype?: true;
    replacement?: Node;
    copiedWrites?: true;
  };
  const object = (uncertain = false): ObjectValue => ({ entries: new Map(), touched: new Set(), uncertain });
  let moduleValue = object();
  const originalExports = moduleValue;
  if (emittedMarker) {
    originalExports.touched.add("__esModule");
    originalExports.entries.set("__esModule", {
      anchor: file,
      value: file,
      emittedMarker: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  let exportsValue = moduleValue;
  const published = new Set([moduleValue]);
  const aliases = new Map<Node, ObjectValue | undefined>();
  const moduleAliases = new Set<Node>();
  const possibleAliases = new Map<Node, Set<ObjectValue>>();
  const requiredObjects = new Map<string, ObjectValue>();
  const capturedMembers = new Map<Node, RequiredMember>();
  type CapturedValue = {
    object: ObjectValue | undefined;
    undefinedValue: boolean | undefined;
    possible?: Set<ObjectValue>;
  };
  const bindingValues = new Map<Node, boolean | undefined>();
  const valueExpressions = new Map<Node, Node>();
  const entryObjects = new WeakMap<CommonJsEntry, CapturedValue>();
  let failed = false;
  const binding = (node: Node): Node | undefined => {
    const symbol =
      isIdentifier(node) && isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? shorthandValue(project, node.parent)
        : symbolAt(project, node);
    const declaration = symbol?.valueDeclaration?.resolve() ?? symbol?.declarations[0]?.resolve();
    // TypeScript binds JavaScript's synthetic CommonJS wrappers to the source file itself.
    return declaration !== file && declaration?.getSourceFile() === file ? declaration : undefined;
  };
  const wrapperBinding = (node: Node, name: string): boolean =>
    commonJs && isIdentifier(node) && node.text === name && !binding(node);
  const propertyKey = (node: Node): string | undefined =>
    isPropertyAccessExpression(node)
      ? node.name.text
      : isElementAccessExpression(node)
        ? literalKey(node.argumentExpression)
        : undefined;
  const isModuleObject = (node: Node): boolean => {
    if (!isIdentifier(node)) {
      return false;
    }
    const decl = binding(node);
    return decl ? moduleAliases.has(decl) : wrapperBinding(node, "module");
  };
  const moduleExports = (node: Node): boolean =>
    (isPropertyAccessExpression(node) || isElementAccessExpression(node)) &&
    isModuleObject(unwrapExpression(node.expression)) &&
    propertyKey(node) === "exports";
  const exportAlias = (node: Node): boolean => wrapperBinding(node, "exports");
  const owner = (node: Node): ObjectValue | undefined => {
    if (exportAlias(node)) {
      return exportsValue;
    }
    if (moduleExports(node)) {
      return moduleValue;
    }
    const decl = isIdentifier(node) && binding(node);
    if (decl && aliases.has(decl)) {
      return aliases.get(decl);
    }
    if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      const receiver = owner(unwrapExpression(node.expression));
      const name = propertyKey(node);
      const entry = name === undefined || !receiver ? undefined : bindingProperty(receiver, name).entry;
      if (entry && !entry.unreadable && !entry.getter) {
        return entryObjects.get(entry)?.object;
      }
      if (name !== undefined && receiver?.touched.has(name)) {
        return undefined;
      }
    }
    return requiredObject(node);
  };
  const objectMethod = (node: CallExpression, name: string): boolean => {
    const callee = unwrapExpression(node.expression);
    if (
      (!isPropertyAccessExpression(callee) && !isElementAccessExpression(callee)) ||
      !isIdentifier(callee.expression) ||
      callee.expression.text !== "Object" ||
      propertyKey(callee) !== name
    ) {
      return false;
    }
    const declaration = symbolAt(project, callee.expression)?.valueDeclaration?.resolve();
    return !!declaration && /(?:^|[/\\])lib\.es5\.d\.ts$/.test(declaration.getSourceFile().fileName);
  };
  const forget = (target: ObjectValue): void => {
    state.written ||= published.has(target);
    target.entries.clear();
    target.uncertain = true;
    target.escaped = true;
    delete target.tupleLength;
    if (target.required && !target.member) {
      state.markerEffects.push({ file: target.required, entry: undefined, uncertain: true });
    }
    delete target.required;
  };
  function captureValue(input: Node, uncertain = false): CapturedValue {
    const node = unwrapExpression(input);
    const object = evaluateObject(node, uncertain);
    if (uncertain && !object) {
      inspect(node);
    }
    const decl = isIdentifier(node) && binding(node);
    const undefinedValue = decl
      ? bindingValues.get(decl)
      : isVoidExpression(node) || (isIdentifier(node) && node.text === "undefined")
        ? true
        : object || literalTruthiness(node) !== undefined
          ? false
          : undefined;
    const possible = decl ? possibleAliases.get(decl) : undefined;
    return { object, undefinedValue, ...(possible && { possible }) };
  }
  function capturedExpression(input: Node): Node {
    let value = unwrapExpression(input);
    const seen = new Set<Node>();
    while (isIdentifier(value)) {
      const decl = binding(value);
      const captured = decl && valueExpressions.get(decl);
      if (!captured || seen.has(captured)) {
        break;
      }
      seen.add(captured);
      value = unwrapExpression(captured);
    }
    return value;
  }
  function dataEntry(anchor: Node, value: Node, captured = captureValue(value)): CommonJsEntry {
    const forwarded = requiredMember(value);
    const entry: CommonJsEntry = {
      anchor,
      value,
      captured: capturedExpression(value),
      ...(forwarded && { forwarded }),
      ...(captured.undefinedValue === true && { undefinedValue: true }),
    };
    entryObjects.set(entry, captured);
    return entry;
  }
  function literalKey(name: Node): string | undefined {
    const node = capturedExpression(name);
    return isNumericLiteral(node) ? String(Number(node.text.replaceAll("_", ""))) : staticString(node);
  }
  function readObject(target: ObjectValue, node: ObjectLiteralExpression, uncertain: boolean): void {
    for (const property of node.properties) {
      if (isPrototypeSetter(property) && isPropertyAssignment(property)) {
        setPrototype(target, property.initializer, uncertain);
        continue;
      }
      if (isSpreadAssignment(property)) {
        const source = evaluateObject(property.expression, uncertain);
        if (!source || source.uncertain) {
          forget(target);
        }
        if (source) {
          if (source.modified?.size || source.copiedWrites) {
            target.copiedWrites = true;
          }
          for (const [key, entry] of rawEntries(source)) {
            if (entry.enumerable !== false) {
              target.touched.add(key);
              target.entries.set(key, copyEntry(entry));
            }
          }
        }
        continue;
      }
      const name = "name" in property ? property.name : undefined;
      const key =
        name && (isIdentifier(name) ? name.text : literalKey(isComputedPropertyName(name) ? name.expression : name));
      if (key === undefined) {
        forget(target);
        continue;
      }
      const previous = target.entries.get(key);
      target.touched.add(key);
      if (isPropertyAssignment(property) || isShorthandPropertyAssignment(property) || isMethodDeclaration(property)) {
        const value = isPropertyAssignment(property)
          ? property.initializer
          : isShorthandPropertyAssignment(property)
            ? property.name
            : property;
        target.entries.set(key, dataEntry(property, value, captureValue(value, uncertain)));
      } else if (isSetAccessorDeclaration(property)) {
        target.entries.set(
          key,
          previous?.getter
            ? { ...previous, setter: property }
            : { anchor: property, value: property, getter: true, setter: property, unreadable: true },
        );
      } else if (isGetAccessorDeclaration(property)) {
        const returned = singleReturn(property.body);
        target.entries.set(key, {
          anchor: property,
          value: returned ?? property,
          getter: true,
          ...(previous?.getter && previous.setter && { setter: previous.setter }),
          ...(!returned && { unreadable: true }),
        });
      }
    }
  }
  function requiredObject(input: Node): ObjectValue | undefined {
    const reference = commonJsReference(project, input);
    const specifier = moduleRequireSpecifier(project, input);
    const resolved =
      reference && (reference.member === undefined || reference.member === "default")
        ? reference.source.fileName
        : specifier &&
          (resolveRequire(file.fileName, specifier) ?? commonjsModule(project, file.fileName, specifier)?.runtime);
    if (!resolved) {
      return undefined;
    }
    const member = reference?.member === "default" ? reference.member : undefined;
    const identity = commonJsObjectKey(resolved, member);
    let target = requiredObjects.get(identity);
    if (!target) {
      target = { ...object(true), required: resolved, ...(member && { member }) };
      requiredObjects.set(identity, target);
    }
    return target;
  }
  const requiredProperty = (target: ObjectValue | undefined, name: string | undefined): RequiredMember | undefined =>
    name !== undefined && target?.required !== undefined && !target.member && !target.touched.has(name)
      ? { file: target.required, name }
      : undefined;
  function requiredMember(input: Node): RequiredMember | undefined {
    const node = unwrapExpression(input);
    if (isIdentifier(node)) {
      const decl = binding(node);
      return decl && capturedMembers.get(decl);
    }
    if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      return requiredProperty(owner(unwrapExpression(node.expression)), propertyKey(node));
    }
    return undefined;
  }
  function inheritedPrototypeSetter(target: ObjectValue, seen = new Set<ObjectValue>()): boolean {
    if (seen.has(target) || target.entries.has("__proto__")) {
      return false;
    }
    seen.add(target);
    return (
      target.prototype === undefined || (target.prototype !== null && inheritedPrototypeSetter(target.prototype, seen))
    );
  }
  function setPrototype(target: ObjectValue, input: Node, uncertain = false): void {
    const node = capturedExpression(input);
    const proto = evaluateObject(input, uncertain);
    if (node.kind === SyntaxKind.NullKeyword || proto) {
      target.prototype = proto ?? null;
      delete target.unknownPrototype;
    } else if (
      isFunctionLikeDeclaration(node) ||
      (literalTruthiness(node) === undefined && !(isIdentifier(node) && node.text === "undefined" && !binding(node)))
    ) {
      target.unknownPrototype = true;
    } else {
      // A primitive value leaves the ordinary prototype in place.
      return;
    }
    if (target.required && !target.member) {
      const result = inheritedProperty(target, "__esModule", new Set());
      state.markerEffects.push({
        file: target.required,
        entry: result.entry,
        uncertain: !result.entry && !result.missing,
        inherited: true,
      });
    }
  }
  function inheritedProperty(target: ObjectValue, key: string, seen: Set<ObjectValue>): PropertyRead {
    if (target.unknownPrototype) {
      return { missing: false };
    }
    if (target.prototype) {
      return bindingProperty(target.prototype, key, seen);
    }
    return { missing: target.prototype === null || !(key in Object.prototype) };
  }
  function bindingProperty(target: ObjectValue, key: string, seen = new Set<ObjectValue>()): PropertyRead {
    if (seen.has(target)) {
      return { missing: false };
    }
    seen.add(target);
    const entry = target.entries.get(key);
    if (entry) {
      return { entry, missing: false };
    }
    const knownIndex =
      target.tupleLength !== undefined && /^(0|[1-9]\d*)$/.test(key) && Number(key) < target.tupleLength;
    if (target.uncertain && !knownIndex) {
      return { missing: false };
    }
    return inheritedProperty(target, key, seen);
  }
  function rawEntries(target: ObjectValue): Map<string, CommonJsEntry> {
    const entries =
      target.required && !target.member
        ? commonJsRuntimeExports(project, target.required)
        : new Map<string, CommonJsEntry>();
    for (const key of target.touched) {
      entries.delete(key);
    }
    for (const [key, entry] of target.entries) {
      entries.set(key, entry);
    }
    return entries;
  }
  function copyEntry(entry: CommonJsEntry): CommonJsEntry {
    const forwarded =
      entry.forwarded ?? (entry.value.getSourceFile() === file ? requiredMember(entry.value) : undefined);
    const copy: CommonJsEntry = {
      anchor: entry.anchor,
      value: entry.value,
      ...(entry.captured && { captured: entry.captured }),
      ...(forwarded && { forwarded }),
      ...(entry.unreadable && { unreadable: true }),
      ...(entry.undefinedValue && { undefinedValue: true }),
    };
    const captured = entryObjects.get(entry);
    if (captured) {
      entryObjects.set(copy, captured);
    }
    return copy;
  }
  function writeProperty(target: ObjectValue, key: string, entry: CommonJsEntry, strict: boolean): void {
    state.written ||= published.has(target);
    if (target.tupleLength !== undefined && key === "length") {
      forget(target);
      return;
    }
    const previous = target.entries.get(key) ?? (target.required ? rawEntries(target).get(key) : undefined);
    if (previous?.getter || previous?.writable === false) {
      if (previous.setter) {
        if (
          !isFunctionLikeDeclaration(previous.setter) ||
          !previous.setter.body ||
          !isBlock(previous.setter.body) ||
          previous.setter.body.statements.length
        ) {
          forget(target);
        }
      } else {
        failed ||= strict;
      }
      return;
    }
    if (!previous && key === "__proto__" && inheritedPrototypeSetter(target)) {
      setPrototype(target, entry.value);
      return;
    }
    target.touched.add(key);
    const assigned = {
      ...entry,
      ...(previous?.enumerable === false && { enumerable: false }),
      ...(previous?.configurable === false && { configurable: false }),
    } satisfies CommonJsEntry;
    target.entries.set(key, assigned);
    if (
      !target.uncertain &&
      target.tupleLength !== undefined &&
      /^(0|[1-9]\d*)$/.test(key) &&
      Number(key) < 2 ** 32 - 1
    ) {
      target.tupleLength = Math.max(target.tupleLength, Number(key) + 1);
    }
    const captured = entryObjects.get(entry);
    if (captured) {
      entryObjects.set(assigned, captured);
    }
    modified(target, key);
  }
  function assignObject(call: CallExpression): ObjectValue | undefined {
    if (!objectMethod(call, "assign") || !call.arguments[0]) {
      return undefined;
    }
    const target = evaluateObject(call.arguments[0]);
    if (!target) {
      return undefined;
    }
    for (const source of call.arguments.slice(1)) {
      const from = evaluateObject(source);
      if (!from || (from.uncertain && !from.required)) {
        forget(target);
      }
      for (const [key, entry] of from ? rawEntries(from) : []) {
        if (entry.enumerable !== false) {
          const copied = copyEntry(entry);
          if (from?.required && !from.touched.has(key) && !copied.forwarded) {
            copied.forwarded = { file: from.required, name: key };
          }
          writeProperty(target, key, copied, true);
        }
      }
    }
    return target;
  }
  function evaluateObject(input: Node, uncertain = false): ObjectValue | undefined {
    const node = unwrapExpression(input);
    recordLoad(node, uncertain);
    const existing = owner(node);
    if (existing) {
      return existing;
    }
    if (!uncertain && isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
      const left = unwrapExpression(node.left);
      const publishes = moduleExports(left);
      if (publishes || exportAlias(left)) {
        const assigned = evaluateObject(node.right) ?? { ...object(true), replacement: node.right };
        state.written = true;
        published.add(assigned);
        if (publishes) {
          state.exportAssignments.add(node);
          moduleValue = assigned;
        } else {
          exportsValue = assigned;
        }
        return assigned;
      }
    }
    if (!uncertain && isCallExpression(node)) {
      return assignObject(node);
    }
    if (isArrayLiteralExpression(node)) {
      const tuple = object();
      let length = 0;
      for (const element of node.elements) {
        if (tuple.uncertain) {
          inspect(element);
          continue;
        }
        if (isSpreadElement(element)) {
          const spread = evaluateObject(element.expression, uncertain);
          if (spread?.tupleLength !== undefined) {
            for (let index = 0; index < spread.tupleLength; index++) {
              // Array iteration materializes holes as own undefined values.
              tuple.entries.set(
                String(length++),
                spread.entries.get(String(index)) ?? {
                  anchor: element,
                  value: element.expression,
                  undefinedValue: true,
                },
              );
            }
          }
          if (!spread) {
            inspect(element.expression);
          }
          tuple.uncertain = spread?.tupleLength === undefined || spread.uncertain;
        } else {
          if (element.kind !== SyntaxKind.OmittedExpression) {
            tuple.entries.set(String(length), dataEntry(element, element, captureValue(element, uncertain)));
          }
          length++;
        }
      }
      tuple.tupleLength = length;
      return tuple;
    }
    if (isObjectLiteralExpression(node)) {
      const result = object();
      readObject(result, node, uncertain);
      // An unknown initial field affects the literal's shape, not its subsequent writes.
      delete result.escaped;
      return result;
    }
    return undefined;
  }
  const immediateFunction = (callee: Node) => {
    const fn = unwrapExpression(callee);
    return isArrowFunction(fn) || isFunctionExpression(fn) ? fn : undefined;
  };
  const linearBlock = (body: Node): boolean =>
    !isBlock(body) ||
    body.statements.every((statement) =>
      isBlock(statement)
        ? linearBlock(statement)
        : isVariableStatement(statement) || isExpressionStatement(statement) || isReturnStatement(statement),
    );
  function pairBindings(
    pattern: Node,
    input: Node,
    uncertain = false,
    captured = captureValue(input, uncertain),
  ): boolean {
    const target = unwrapExpression(pattern);
    const bind = (leaf: Node, entry: CommonJsEntry | undefined, missing: boolean, initializer?: Node) => {
      const child = unwrapExpression(leaf);
      const assignment =
        isBinaryExpression(child) && child.operatorToken.kind === SyntaxKind.EqualsToken ? child : undefined;
      const destination = assignment?.left ?? child;
      const fallback = initializer ?? assignment?.right;
      const readable = entry && !entry.unreadable && !entry.getter ? entry : undefined;
      const value = readable && entryObjects.get(readable);
      const selected = value ?? {
        object: undefined,
        undefinedValue: missing || readable?.undefinedValue ? true : undefined,
      };
      if (!fallback || selected.undefinedValue !== true) {
        pairBindings(
          destination,
          readable?.value ?? leaf,
          uncertain || (!readable && !missing) || (!!fallback && selected.undefinedValue === undefined),
          selected,
        );
      }
      if (fallback && selected.undefinedValue !== false) {
        pairBindings(destination, fallback, uncertain || selected.undefinedValue === undefined);
      }
    };
    if (isArrayBindingPattern(target) || isArrayLiteralExpression(target)) {
      const tuple = captured.object;
      target.elements.forEach((element, index) => {
        const known = tuple?.tupleLength !== undefined && (!tuple.uncertain || index < tuple.tupleLength);
        const entry = known ? tuple.entries.get(String(index)) : undefined;
        if (isBindingElement(element) && element.name && !element.dotDotDotToken) {
          bind(element.name, entry, !!known && !entry, element.initializer);
        } else if (!isSpreadElement(element) && element.kind !== SyntaxKind.OmittedExpression) {
          bind(element, entry, !!known && !entry);
        }
      });
      return tuple?.tupleLength !== undefined;
    }
    if (isObjectBindingPattern(target) || isObjectLiteralExpression(target)) {
      const record = captured.object;
      for (const property of isObjectBindingPattern(target) ? target.elements : target.properties) {
        const name = isBindingElement(property)
          ? (property.propertyName ?? property.name)
          : isPropertyAssignment(property) || isShorthandPropertyAssignment(property)
            ? property.name
            : undefined;
        const key =
          name &&
          (isIdentifier(name)
            ? name.text
            : isComputedPropertyName(name)
              ? literalKey(name.expression)
              : literalKey(name));
        const { entry, missing } =
          key !== undefined && record ? bindingProperty(record, key) : { entry: undefined, missing: false };
        if (isBindingElement(property) && property.name && !property.dotDotDotToken) {
          bind(property.name, entry, missing, property.initializer);
        } else if (isPropertyAssignment(property)) {
          bind(property.initializer, entry, missing);
        } else if (isShorthandPropertyAssignment(property)) {
          bind(property.name, entry, missing, property.objectAssignmentInitializer);
        }
      }
      return !!record && !record.uncertain;
    }
    trackAssignment(target, input, uncertain, captured);
    return true;
  }
  function modified(target: ObjectValue, key: string): void {
    (target.modified ??= new Set()).add(key);
    if (key === "__esModule" && target.required && !target.member) {
      state.markerEffects.push({ file: target.required, entry: target.entries.get(key), uncertain: false });
    }
  }
  function invalidate(target: ObjectValue, key: string | undefined, at: Node): void {
    const previous =
      key === undefined
        ? undefined
        : (target.entries.get(key) ?? (target.required ? rawEntries(target).get(key) : undefined));
    if (
      key === undefined ||
      key === "__proto__" ||
      (key === "length" && target.tupleLength !== undefined) ||
      previous?.setter
    ) {
      forget(target);
      return;
    }
    state.written ||= published.has(target);
    target.touched.add(key);
    target.entries.set(key, { ...previous, anchor: at, value: at, unreadable: true });
    modified(target, key);
  }
  function trackAssignment(target: Node, input: Node, uncertain: boolean, captured?: CapturedValue): void {
    if (isIdentifier(target)) {
      const decl = binding(target);
      if (!decl) {
        return;
      }
      const value = captured ?? captureValue(input);
      const { object } = value;
      bindingValues.set(decl, uncertain ? undefined : value.undefinedValue);
      if (uncertain) {
        valueExpressions.delete(decl);
      } else {
        valueExpressions.set(decl, capturedExpression(input));
      }
      if (uncertain) {
        const possibilities = new Set([...(possibleAliases.get(decl) ?? []), ...(value.possible ?? [])]);
        const prior = aliases.get(decl);
        if (prior) {
          possibilities.add(prior);
        }
        if (object) {
          possibilities.add(object);
        }
        if (possibilities.size) {
          possibleAliases.set(decl, possibilities);
        }
        aliases.set(decl, undefined);
        moduleAliases.delete(decl);
      } else {
        if (value.possible) {
          possibleAliases.set(decl, new Set(value.possible));
        } else {
          possibleAliases.delete(decl);
        }
        aliases.set(decl, object);
      }
      return;
    }
    if (isPropertyAccessExpression(target) || isElementAccessExpression(target)) {
      const base = unwrapExpression(target.expression);
      const key = propertyKey(target);
      const receiver = owner(base);
      if (receiver) {
        if (uncertain || key === undefined) {
          invalidate(receiver, key, target);
        } else {
          writeProperty(receiver, key, dataEntry(target, input, captured), strictAt(target));
        }
      } else if (isIdentifier(base)) {
        const decl = binding(base);
        for (const possible of (decl && possibleAliases.get(decl)) || []) {
          invalidate(possible, key, target);
        }
      }
    }
  }
  // Under unknown control flow, keep the binding and property history but drop values the write could change.
  const inspect = (node: Node): void => {
    if (isFunctionLikeDeclaration(node)) {
      return;
    }
    if (isVariableDeclaration(node) && node.initializer) {
      pairBindings(node.name, node.initializer, true);
    }
    recordLoad(node, true);
    if (isCallExpression(node) && !isObjectKeysRead(project, node)) {
      for (const argument of node.arguments) {
        const escaped = owner(unwrapExpression(argument));
        if (escaped) {
          forget(escaped);
        }
      }
      const fn = immediateFunction(node.expression);
      if (fn?.body && !fn.asteriskToken) {
        inspect(fn.body);
      }
    }
    if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
      const left = unwrapExpression(node.left);
      if (
        (isArrayLiteralExpression(left) || isObjectLiteralExpression(left) || (isIdentifier(left) && binding(left))) &&
        pairBindings(left, node.right, true)
      ) {
        inspect(node.right);
        return;
      }
    }
    const target = writeTarget(node);
    if (target) {
      forEachWriteTarget(target, (written) => {
        let base = unwrapExpression(isShorthandPropertyAssignment(written) ? written.name : written);
        if (isIdentifier(base)) {
          const decl = binding(base);
          if (decl && aliases.has(decl)) {
            const previous = aliases.get(decl);
            if (previous) {
              forget(previous);
            }
            aliases.set(decl, undefined);
            bindingValues.set(decl, undefined);
            valueExpressions.delete(decl);
            moduleAliases.delete(decl);
            return;
          }
        }
        if ((isPropertyAccessExpression(base) || isElementAccessExpression(base)) && !moduleExports(base)) {
          const object = unwrapExpression(base.expression);
          const receiver = owner(object);
          const key = propertyKey(base);
          if (receiver) {
            invalidate(receiver, key, written);
            return;
          }
          const decl = isIdentifier(object) && binding(object);
          for (const possible of (decl && possibleAliases.get(decl)) || []) {
            invalidate(possible, key, written);
          }
        }
        while (isPropertyAccessExpression(base) || isElementAccessExpression(base)) {
          if (moduleExports(base)) {
            forget(moduleValue);
            return;
          }
          base = unwrapExpression(base.expression);
        }
        const affected = owner(base);
        if (affected) {
          forget(affected);
        } else if (isModuleObject(base)) {
          forget(moduleValue);
        }
      });
    }
    node.forEachChild(inspect);
  };
  const executeExpression = (expression: Node): void => {
    const node = unwrapExpression(expression);
    recordLoad(node, false);
    if (isCallExpression(node)) {
      if (assignObject(node) || defineExportProperty(node)) {
        return;
      }
      const fn = immediateFunction(node.expression);
      if (fn?.asteriskToken) {
        return;
      }
      if (
        fn?.body &&
        !fn.modifiers?.some((modifier) => modifier.kind === SyntaxKind.AsyncKeyword) &&
        linearBlock(fn.body) &&
        fn.parameters.every(
          (parameter) => isIdentifier(parameter.name) && !parameter.dotDotDotToken && !parameter.initializer,
        ) &&
        !node.arguments.some(isSpreadElement)
      ) {
        const argumentsByPosition = node.arguments.map((argument) => {
          const resolved = evaluateObject(argument);
          if (!resolved) {
            inspect(argument);
          }
          return resolved;
        });
        fn.parameters.forEach((parameter, index) => aliases.set(parameter, argumentsByPosition[index]));
        if (isBlock(fn.body)) {
          execute(fn.body);
        } else {
          executeExpression(fn.body);
        }
        return;
      }
    }
    const assignment =
      isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken ? node : undefined;
    const deletion = isDeleteExpression(node) ? node : undefined;
    const target = assignment ? unwrapExpression(assignment.left) : deletion && unwrapExpression(deletion.expression);
    if (assignment && target) {
      if (moduleExports(target) || exportAlias(target)) {
        evaluateObject(assignment);
        return;
      }
      const decl = isIdentifier(target) && binding(target);
      if (decl && aliases.has(decl)) {
        if (isModuleObject(unwrapExpression(assignment.right))) {
          moduleAliases.add(decl);
        } else {
          moduleAliases.delete(decl);
        }
        trackAssignment(target, assignment.right, false);
        return;
      }
      if (
        (isArrayLiteralExpression(target) || isObjectLiteralExpression(target)) &&
        pairBindings(target, assignment.right)
      ) {
        return;
      }
    }
    if (target && (isPropertyAccessExpression(target) || isElementAccessExpression(target))) {
      const targetObject = owner(unwrapExpression(target.expression));
      if (targetObject) {
        state.written ||= published.has(targetObject);
        if (assignment && published.has(targetObject)) {
          state.exportAssignments.add(assignment);
        }
        const key = propertyKey(target);
        if (key === undefined) {
          forget(targetObject);
        } else if (assignment) {
          writeProperty(targetObject, key, dataEntry(assignment, assignment.right), strictAt(node));
        } else {
          const previous =
            targetObject.entries.get(key) ?? (targetObject.required ? rawEntries(targetObject).get(key) : undefined);
          if (previous?.configurable === false) {
            failed ||= strictAt(node);
          } else {
            targetObject.touched.add(key);
            targetObject.entries.delete(key);
            modified(targetObject, key);
          }
        }
        return;
      }
    }
    inspect(node);
  };
  function strictAt(node: Node): boolean {
    if (emittedMarker) {
      return true;
    }
    for (let at: Node | undefined = node.parent; at; at = at.parent) {
      if (isClassLikeDeclaration(at)) {
        return true;
      }
      const body = isFunctionLikeDeclaration(at) && at.body;
      const statements = at === file ? file.statements : body && isBlock(body) ? body.statements : [];
      for (const statement of statements) {
        if (!isExpressionStatement(statement) || !isStringLiteral(statement.expression)) {
          break;
        }
        if (/^["']use strict["']$/.test(statement.expression.getText())) {
          return true;
        }
      }
    }
    return false;
  }

  function defineExportProperty(call: CallExpression): boolean {
    const [receiver, key, descriptor] = call.arguments;
    if (
      call.arguments.length !== 3 ||
      !receiver ||
      !key ||
      !isStringLiteral(key) ||
      !descriptor ||
      !isObjectLiteralExpression(descriptor) ||
      !objectMethod(call, "defineProperty")
    ) {
      return false;
    }
    const target = owner(unwrapExpression(receiver));
    if (!target) {
      return false;
    }
    const fields = new Map<string, Node>();
    for (const property of descriptor.properties) {
      if (
        !(isPropertyAssignment(property) || isMethodDeclaration(property)) ||
        !(isIdentifier(property.name) || isStringLiteral(property.name))
      ) {
        return false;
      }
      fields.set(
        property.name.text,
        isPropertyAssignment(property) ? unwrapExpression(property.initializer) : property,
      );
    }
    const previous = target.entries.get(key.text) ?? (target.required ? rawEntries(target).get(key.text) : undefined);
    const getter = fields.get("get");
    const setter = fields.get("set");
    const data = fields.get("value");
    const accessor = getter !== undefined || setter !== undefined;
    if (accessor && (data || fields.has("writable"))) {
      failed = true;
      return true;
    }
    const attributes: { configurable?: boolean; enumerable?: boolean; writable?: boolean } = {};
    for (const name of ["configurable", "enumerable", "writable"] as const) {
      const attribute = fields.get(name);
      if (attribute && attribute.kind !== SyntaxKind.TrueKeyword && attribute.kind !== SyntaxKind.FalseKeyword) {
        return false;
      }
      attributes[name] = attribute
        ? attribute.kind === SyntaxKind.TrueKeyword
        : previous
          ? previous[name] !== false
          : false;
    }
    if (
      previous?.configurable === false &&
      (attributes.configurable ||
        attributes.enumerable !== (previous.enumerable !== false) ||
        (accessor && (!previous.getter || getter || setter)) ||
        (!accessor && previous.getter && (data || fields.has("writable"))) ||
        (previous.writable === false &&
          (attributes.writable || (data && !(previous.emittedMarker && data.kind === SyntaxKind.TrueKeyword)))))
    ) {
      failed = true;
      return true;
    }
    let entry = previous ?? { anchor: call, value: call, unreadable: true as const };
    if (accessor) {
      const fn = getter && isFunctionLikeDeclaration(getter) && getter.body;
      const returned = fn && (isBlock(fn) ? singleReturn(fn) : fn);
      const priorGetter = previous?.getter && !getter ? previous : undefined;
      entry = {
        anchor: call,
        value: returned || priorGetter?.value || call,
        getter: true,
        ...(setter && { setter }),
        ...(!setter && previous?.getter && previous.setter && { setter: previous.setter }),
        ...(!returned && (!priorGetter || priorGetter.unreadable) && { unreadable: true }),
      };
    } else if (data && !(previous?.emittedMarker && data.kind === SyntaxKind.TrueKeyword)) {
      entry = dataEntry(call, data);
    }
    state.written ||= published.has(target);
    target.touched.add(key.text);
    const assigned = { ...entry, ...attributes };
    target.entries.set(key.text, assigned);
    const captured = entryObjects.get(entry);
    if (captured) {
      entryObjects.set(assigned, captured);
    }
    modified(target, key.text);
    return true;
  }
  const recordedLoads = new Set<Node>();
  function recordLoad(node: Node, uncertain: boolean): void {
    if (recordedLoads.has(node)) {
      return;
    }
    let dependency: string | undefined;
    const specifier = moduleRequireSpecifier(project, node);
    if (specifier !== undefined) {
      dependency =
        resolveRequire(file.fileName, specifier) ?? commonjsModule(project, file.fileName, specifier)?.runtime;
    } else if (
      isImportEqualsDeclaration(node) &&
      isExternalModuleReference(node.moduleReference) &&
      runtimeModuleEdge(project, node)
    ) {
      const literal = node.moduleReference.expression;
      const symbol = literal && symbolAt(project, literal);
      if (literal && isStringLiteral(literal)) {
        dependency = symbol ? runtimeRequire(literal, symbol) : resolveRequire(file.fileName, literal.text);
      }
    } else {
      dependency = staticDependency(project, node);
    }
    if (dependency && !dependency.includes("/node_modules/")) {
      state.markerEffects.push({ load: dependency, uncertain });
      recordedLoads.add(node);
    }
  }

  function execute(statement: Node): boolean {
    if (isBlock(statement)) {
      return statement.statements.some(execute);
    }
    if (cutoff !== undefined && statement.end > cutoff) {
      return true;
    }
    recordLoad(statement, false);
    if (isIfStatement(statement)) {
      const condition = unwrapExpression(statement.expression);
      if (condition.kind === SyntaxKind.TrueKeyword) {
        return execute(statement.thenStatement);
      }
      if (condition.kind === SyntaxKind.FalseKeyword) {
        return !!statement.elseStatement && execute(statement.elseStatement);
      }
    }
    if (isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (isIdentifier(decl.name)) {
          const value = decl.initializer && captureValue(decl.initializer);
          const resolved = value?.object;
          aliases.set(decl, resolved);
          if (value?.possible) {
            possibleAliases.set(decl, new Set(value.possible));
          }
          bindingValues.set(decl, decl.initializer ? value?.undefinedValue : true);
          if (decl.initializer) {
            valueExpressions.set(decl, capturedExpression(decl.initializer));
          }
          if (decl.initializer && isModuleObject(unwrapExpression(decl.initializer))) {
            moduleAliases.add(decl);
          }
          if (decl.initializer && statement.declarationList.flags & NodeFlags.Const) {
            const member = requiredMember(decl.initializer);
            if (member) {
              capturedMembers.set(decl, member);
            }
          }
          if (decl.initializer && !resolved) {
            executeExpression(decl.initializer);
          }
        } else if (decl.initializer) {
          const bound = pairBindings(decl.name, decl.initializer);
          if (!bound) {
            inspect(decl.initializer);
          }
          if (!bound && isObjectBindingPattern(decl.name)) {
            const receiver = unwrapExpression(decl.initializer);
            const target = owner(receiver);
            for (const element of decl.name.elements) {
              const key = element.propertyName ?? element.name;
              if (
                !element.dotDotDotToken &&
                !element.initializer &&
                element.name &&
                isIdentifier(element.name) &&
                key &&
                (isIdentifier(key) || isStringLiteral(key))
              ) {
                if (key.text === "exports" && isModuleObject(receiver)) {
                  aliases.set(element, moduleValue);
                }
                const member = requiredProperty(target, key.text);
                if (member && statement.declarationList.flags & NodeFlags.Const) {
                  capturedMembers.set(element, member);
                }
              }
            }
          }
        } else {
          inspect(decl);
        }
      }
    } else if (isExpressionStatement(statement)) {
      executeExpression(statement.expression);
    } else if (isReturnStatement(statement) || isThrowStatement(statement)) {
      if (statement.expression) {
        executeExpression(statement.expression);
      }
      return true;
    } else {
      inspect(statement);
    }
    return false;
  }
  file.statements.some(execute);
  if (failed) {
    forget(moduleValue);
  }
  state.exports = moduleValue.entries;
  for (const entry of state.exports.values()) {
    if (!entry.getter || entry.unreadable) {
      continue;
    }
    const node = unwrapExpression(entry.value);
    if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      const target = owner(unwrapExpression(node.expression));
      const key = propertyKey(node);
      if (target && key !== undefined && target.touched.has(key)) {
        const current = target.entries.get(key);
        if (current && !current.getter && !current.unreadable) {
          entry.value = current.value;
          if (current.forwarded) {
            entry.forwarded = current.forwarded;
          }
        } else {
          entry.unreadable = true;
        }
        continue;
      }
    }
    const forwarded = requiredMember(entry.value);
    if (forwarded) {
      entry.forwarded = forwarded;
    }
  }
  if (moduleValue.required !== undefined && !moduleValue.member) {
    state.forwarded = { file: moduleValue.required, touched: moduleValue.touched };
  }
  state.uncertain = moduleValue.uncertain;
  state.replaced = moduleValue !== originalExports;
  if (moduleValue.replacement && !moduleValue.escaped) {
    state.replacement = moduleValue.replacement;
  }
  const inheritedMarker = inheritedProperty(moduleValue, "__esModule", new Set());
  state.inheritedMarker = inheritedMarker;
  if (before && cutoff !== undefined) {
    state.localObject = (node) => {
      const value = unwrapExpression(node);
      const target = evaluateObject(value);
      if (!target || target.required) {
        return undefined;
      }
      return {
        entries: target.entries,
        tupleLength: target.tupleLength,
        uncertain: target.uncertain,
        changed: !!(target.modified?.size || target.copiedWrites || target.escaped),
        read: (key) => bindingProperty(target, key),
      };
    };
  }
  for (const [name, target] of requiredObjects) {
    if (target.touched.size || target.escaped) {
      const entries = new Map([...target.touched].map((key) => [key, target.entries.get(key)]));
      state.mutations.set(name, { entries, unknown: target.escaped === true });
    }
  }
  for (const [name, entry] of state.exports) {
    const member = entryObjects.get(entry)?.object;
    if (member && (member.modified?.size || member.escaped)) {
      state.mutations.set(commonJsObjectKey(file.fileName, name), {
        entries: new Map([...(member.modified ?? [])].map((key) => [key, member.entries.get(key)])),
        unknown: member.escaped === true,
      });
    }
  }
  for (const target of published) {
    for (const key of target.touched) {
      if (!state.exports.has(key)) {
        state.suppressed.add(key);
      }
    }
  }
  return state;
}

/** Read local object state immediately before evaluating an expression. */
export function localObjectAt(project: Project, input: Node): LocalObject | undefined {
  const value = unwrapExpression(input);
  if (
    !isIdentifier(value) &&
    !isPropertyAccessExpression(value) &&
    !isElementAccessExpression(value) &&
    !isArrayLiteralExpression(value) &&
    !isObjectLiteralExpression(value)
  ) {
    return undefined;
  }
  for (let parent = input.parent; parent; parent = parent.parent) {
    if (isFunctionLikeDeclaration(parent)) {
      return undefined;
    }
  }
  return commonJsState(input, project, input).localObject?.(input);
}

/** A runtime write takes precedence over any declaration the checker still exposes. */
export function commonJsShadowsExport(
  state: CommonJsState | undefined,
  entries: ReadonlyMap<string, CommonJsEntry> | undefined,
  name: string,
): boolean {
  return !!(
    state &&
    (state.replaced ||
      state.uncertain ||
      state.suppressed.has(name) ||
      state.forwarded?.touched.has(name) ||
      entries?.has(name))
  );
}

/** Enumerate a CommonJS exports object through replacements without executing it. */
function commonJsRuntimeExports(project: Project, file: string, seen = new Set<string>()): Map<string, CommonJsEntry> {
  const owner = runtimeProject(project, file) ?? project;
  const source = owner.program.getSourceFile(file);
  return source && isCommonJs(owner, source) ? commonJsObjectExports(source, owner, seen) : new Map();
}

export function commonJsObjectExports(
  source: SourceFile,
  project: Project,
  seen = new Set<string>(),
): Map<string, CommonJsEntry> {
  if (seen.has(source.fileName)) {
    return new Map();
  }
  seen.add(source.fileName);
  const state = commonJsState(source, project);
  const entries = state.forwarded
    ? commonJsRuntimeExports(project, state.forwarded.file, seen)
    : new Map<string, CommonJsEntry>();
  for (const key of state.forwarded?.touched ?? []) {
    entries.delete(key);
  }
  for (const [key, entry] of state.exports) {
    entries.set(key, entry);
  }
  return entries;
}

/** Follow forwarding getters and return only a value proven to survive the final writes. */
export function commonJsEntryValue(project: Project, entry: CommonJsEntry | undefined): CommonJsEntry | undefined {
  const seen = new Set<string>();
  while (entry && !entry.unreadable) {
    const forwarded: RequiredMember | undefined = entry.forwarded;
    if (!forwarded) {
      return entry;
    }
    const key = `${forwarded.file}\0${forwarded.name}`;
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    entry = commonJsRuntimeExports(project, forwarded.file).get(forwarded.name);
  }
  return undefined;
}

/** The declaration of the binding that a name written to is, which is not what the compiler aims an alias of it at. */
export function writtenBinding(project: Project, target: Node): Node | undefined {
  const symbol = isShorthandPropertyAssignment(target) ? shorthandValue(project, target) : symbolAt(project, target);
  return (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve();
}

/** Whether a lexical binding retains its initializer. */
export function bindingIsUnchanged(
  declaration: Node,
  name: string,
  resolve: (target: Node) => Node | undefined,
): boolean {
  let changed = false;
  const scan = (node: Node): void => {
    const target = writeTarget(node);
    if (target) {
      forEachWriteTarget(target, (value) => {
        const id = isShorthandPropertyAssignment(value) ? value.name : value;
        if (isIdentifier(id) && id.text === name && resolve(value) === declaration) {
          changed = true;
        }
      });
    }
    if (!changed) {
      node.forEachChild(scan);
    }
  };
  scan(declaration.getSourceFile());
  return !changed;
}

/** TypeScript initializes the original exports object before the file's statements. */
function emitsCommonJsMarker(source: SourceFile): boolean {
  return (
    !source.isDeclarationFile &&
    !(source.flags & NodeFlags.JavaScriptFile) &&
    !!source.externalModuleIndicator &&
    !source.statements.some((statement) => isExportAssignment(statement) && statement.isExportEquals)
  );
}

type CommonJsReference = {
  source: SourceFile;
  module: TypeScriptSymbol;
  project: Project;
  member?: string | null;
  esmNamed?: true;
};

export function commonJsObjectKey(file: string, member?: string): string {
  return member === undefined ? file : `${file}\0${member}`;
}

function literalTruthiness(input: Node): boolean | undefined {
  const node = unwrapExpression(input);
  if (node.kind === SyntaxKind.TrueKeyword) {
    return true;
  }
  if (node.kind === SyntaxKind.FalseKeyword || node.kind === SyntaxKind.NullKeyword || isVoidExpression(node)) {
    return false;
  }
  const string = staticString(node);
  if (string !== undefined) {
    return string.length > 0;
  }
  if (isNumericLiteral(node) || isBigIntLiteral(node)) {
    return Number(node.text.replaceAll("_", "").replace(/n$/, "")) !== 0;
  }
  if (isObjectLiteralExpression(node) || isArrayLiteralExpression(node) || isFunctionLikeDeclaration(node)) {
    return true;
  }
  if (isPrefixUnaryExpression(node)) {
    const operand = unwrapExpression(node.operand);
    if (node.operator === SyntaxKind.ExclamationToken) {
      const truthy = literalTruthiness(operand);
      return truthy === undefined ? undefined : !truthy;
    }
    if (
      (node.operator === SyntaxKind.MinusToken || node.operator === SyntaxKind.PlusToken) &&
      isNumericLiteral(operand)
    ) {
      return literalTruthiness(operand);
    }
  }
  return undefined;
}

function staticDependency(project: Project, node: Node): string | undefined {
  if ((!isImportDeclaration(node) && !isExportDeclaration(node)) || !runtimeModuleEdge(project, node)) {
    return undefined;
  }
  const literal = node.moduleSpecifier;
  if (!literal || !isStringLiteral(literal)) {
    return undefined;
  }
  const symbol = symbolAt(project, literal);
  return relativeRuntime(node.getSourceFile().fileName, literal.text) ?? (symbol && moduleSource(symbol)?.fileName);
}

/** Resolve the value supplied by Node's default import or the compiler's CommonJS default helper. */
export function commonJsReference(
  project: Project,
  input: Node | TypeScriptSymbol,
  namespace?: TypeScriptSymbol,
  entry?: Node,
): CommonJsReference | undefined {
  if (!("kind" in input)) {
    if (entry || namespace) {
      return follow(project, input, new Set()) ?? (namespace && throughStar(project, namespace, input, new Set()));
    }
    const { commonJs } = symbolsOf(project);
    if (!commonJs.has(input)) {
      commonJs.set(input, follow(project, input, new Set()));
    }
    return commonJs.get(input);
  }
  const node = unwrapExpression(input);
  const required = moduleRequireSpecifier(project, node);
  if (required !== undefined) {
    const loaded = commonjsModule(project, node.getSourceFile().fileName, required);
    return loaded && moduleObject(loaded.project, loaded.symbol, loaded.runtime, project);
  }
  if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
    const receiver = commonJsReference(project, node.expression, undefined, entry);
    const name = isPropertyAccessExpression(node) ? node.name.text : staticString(node.argumentExpression);
    if (receiver && receiver.member === undefined && name !== undefined) {
      const state = commonJsState(receiver.source, receiver.project);
      if (commonJsShadowsExport(state, commonJsObjectExports(receiver.source, receiver.project), name)) {
        return name === "default" ? { ...receiver, member: name } : undefined;
      }
      const exported = moduleExports(receiver.project, receiver.module).find((item) => item.name === name);
      return follow(receiver.project, exported, new Set());
    }
  }
  if (!isIdentifier(node)) {
    return undefined;
  }
  const symbol =
    isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? shorthandValue(project, node.parent)
      : symbolAt(project, node);
  return follow(project, symbol, new Set());

  function moduleObject(
    owner: Project,
    symbol: TypeScriptSymbol | undefined,
    runtime: string | undefined,
    importer: Project,
  ): CommonJsReference | undefined {
    const runtimeOwner = runtime ? (runtimeProject(importer, runtime) ?? importer) : undefined;
    const runtimeSource = runtime && runtimeOwner?.program.getSourceFile(runtime);
    if (runtimeSource && runtimeOwner && isCommonJs(runtimeOwner, runtimeSource)) {
      const module = symbolAt(runtimeOwner, runtimeSource);
      if (module) {
        return { source: runtimeSource, module, project: runtimeOwner };
      }
    }
    const source = symbol && moduleSource(symbol);
    if (source && symbol && !source.isDeclarationFile && isCommonJs(owner, source)) {
      return { source, module: symbol, project: owner };
    }
    return undefined;
  }

  function namedObject(object: CommonJsReference, name: string, esm: boolean): CommonJsReference | undefined {
    const state = commonJsState(object.source, object.project);
    const entries = commonJsObjectExports(object.source, object.project);
    return commonJsShadowsExport(state, entries, name)
      ? { ...object, member: name, ...(esm && { esmNamed: true }) }
      : undefined;
  }

  function throughStar(
    owner: Project,
    module: TypeScriptSymbol,
    exported: TypeScriptSymbol,
    seen: Set<TypeScriptSymbol>,
  ): CommonJsReference | undefined {
    if (seen.has(module) || exported.name === "default") {
      return undefined;
    }
    seen.add(module);
    for (const statement of moduleSource(module)?.statements ?? []) {
      if (
        !isExportDeclaration(statement) ||
        statement.exportClause ||
        !statement.moduleSpecifier ||
        !isStringLiteral(statement.moduleSpecifier) ||
        !runtimeModuleEdge(owner, statement)
      ) {
        continue;
      }
      const literal = statement.moduleSpecifier;
      const target = symbolAt(owner, literal);
      if (!target || !moduleExports(owner, target).includes(exported)) {
        continue;
      }
      const runtime = relativeRuntime(literal.getSourceFile().fileName, literal.text);
      const object = moduleObject(owner, target, runtime, owner);
      const resolved = object
        ? namedObject(object, exported.name, !isCommonJs(owner, literal.getSourceFile()))
        : throughStar(owner, target, exported, seen);
      if (resolved) {
        return resolved;
      }
    }
    return undefined;
  }

  function interopMarker(object: CommonJsReference, owner: Project, statement: Node): boolean | undefined {
    const markerTruth = (project: Project, entry: CommonJsEntry | undefined): boolean | undefined => {
      if (!entry) {
        return false;
      }
      const value = commonJsEntryValue(project, entry);
      if (value?.emittedMarker) {
        return true;
      }
      if (value?.undefinedValue) {
        return false;
      }
      return value && literalTruthiness(value.captured ?? value.value);
    };
    const state = commonJsState(object.source, object.project);
    const marker = commonJsObjectExports(object.source, object.project).get("__esModule");
    type Observation = { truthy: boolean | undefined } | undefined;
    let own: Observation =
      marker || state.uncertain ? { truthy: marker && markerTruth(object.project, marker) } : undefined;
    const prototype = state.inheritedMarker;
    let inherited = prototype && !prototype.missing ? markerTruth(object.project, prototype.entry) : false;
    if (prototype && !prototype.entry && !prototype.missing) {
      inherited = undefined;
    }
    const observedMarker = () => (own ? own.truthy : inherited);

    const importer = statement.getSourceFile();
    const loaded = new Set<string>();
    let observed = false;
    const apply = (state: CommonJsState, project: Project, uncertain: boolean): void => {
      for (const effect of state.markerEffects) {
        if (observed) {
          break;
        }
        if ("load" in effect) {
          const dependency = runtimeProject(project, effect.load) ?? project;
          const source = dependency.program.getSourceFile(effect.load);
          if (source) {
            evaluate(source, dependency, uncertain || effect.uncertain);
          }
        } else if (effect.file === object.source.fileName) {
          const next = effect.uncertain ? undefined : markerTruth(project, effect.entry);
          if (effect.inherited) {
            inherited = uncertain && next !== inherited ? undefined : next;
          } else if (effect.uncertain) {
            own = { truthy: undefined };
          } else if (uncertain) {
            if ((effect.entry ? next : inherited) !== observedMarker()) {
              own = { truthy: undefined };
            }
          } else {
            own = effect.entry ? { truthy: next } : undefined;
          }
        }
      }
    };
    const evaluate = (source: SourceFile, project: Project, uncertain: boolean): void => {
      if (observed || loaded.has(source.fileName)) {
        return;
      }
      loaded.add(source.fileName);
      if (source.fileName === importer.fileName) {
        apply(commonJsState(importer, owner, statement), owner, uncertain);
        observed = true;
      } else {
        if (!isCommonJs(project, source)) {
          // ESM evaluates all static dependencies before executing the module body.
          for (const statement of source.statements) {
            const file = staticDependency(project, statement);
            if (!file || file.includes("/node_modules/")) {
              continue;
            }
            const dependency = runtimeProject(project, file) ?? project;
            const imported = dependency.program.getSourceFile(file);
            if (imported) {
              evaluate(imported, dependency, uncertain);
            }
          }
        }
        if (!observed) {
          apply(commonJsState(source, project), project, uncertain);
        }
      }
      if (uncertain) {
        loaded.delete(source.fileName);
      }
    };
    const root = entry?.getSourceFile();
    if (root && root.fileName !== importer.fileName) {
      evaluate(root, runtimeProject(owner, root.fileName) ?? owner, false);
    }
    if (!observed) {
      evaluate(importer, owner, false);
    }
    return observedMarker();
  }

  function follow(
    owner: Project,
    symbol: TypeScriptSymbol | undefined,
    seen: Set<Node>,
  ): CommonJsReference | undefined {
    const declaration = symbol?.declarations[0]?.resolve();
    if (!declaration || seen.has(declaration)) {
      return undefined;
    }
    seen.add(declaration);
    if (
      isVariableDeclaration(declaration) &&
      declaration.initializer &&
      isVariableDeclarationList(declaration.parent) &&
      isIdentifier(declaration.name)
    ) {
      const initializer = unwrapExpression(declaration.initializer);
      if (!isIdentifier(initializer)) {
        return undefined;
      }
      if (
        !(declaration.parent.flags & NodeFlags.Const) &&
        !bindingIsUnchanged(declaration, declaration.name.text, (target) => writtenBinding(owner, target))
      ) {
        return undefined;
      }
      return follow(owner, symbolAt(owner, initializer), seen);
    }
    if (
      isImportEqualsDeclaration(declaration) &&
      !declaration.isTypeOnly &&
      isExternalModuleReference(declaration.moduleReference)
    ) {
      const literal = declaration.moduleReference.expression;
      const module = literal && symbolAt(owner, literal);
      return literal && isStringLiteral(literal) && module
        ? moduleObject(owner, module, runtimeRequire(literal, module), owner)
        : undefined;
    }
    let statement: Node | undefined;
    let name = "default";
    if (isImportClause(declaration) && declaration.name && declaration.phaseModifier !== SyntaxKind.TypeKeyword) {
      statement = declaration.parent;
    } else if (
      isImportSpecifier(declaration) &&
      !declaration.isTypeOnly &&
      isImportClause(declaration.parent.parent) &&
      declaration.parent.parent.phaseModifier !== SyntaxKind.TypeKeyword
    ) {
      name = (declaration.propertyName ?? declaration.name).text;
      statement = declaration.parent.parent.parent;
    } else if (isExportSpecifier(declaration) && !declaration.isTypeOnly) {
      name = (declaration.propertyName ?? declaration.name).text;
      statement = declaration.parent.parent;
      if (isExportDeclaration(statement) && !statement.isTypeOnly && !statement.moduleSpecifier) {
        return follow(owner, owner.checker.getExportSpecifierLocalTargetSymbol(declaration), seen);
      }
    }
    if (!statement || !(isImportDeclaration(statement) || (isExportDeclaration(statement) && !statement.isTypeOnly))) {
      return undefined;
    }
    const literal = statement.moduleSpecifier;
    if (!literal || !isStringLiteral(literal)) {
      return undefined;
    }
    const module = symbolAt(owner, literal);
    const runtime = relativeRuntime(literal.getSourceFile().fileName, literal.text);
    const object = moduleObject(owner, module, runtime, owner);
    if (object) {
      if (name === "default") {
        if (!isCommonJs(owner, statement.getSourceFile())) {
          return object;
        }
        const truthy = interopMarker(object, owner, statement);
        return truthy === false ? object : { ...object, member: truthy === true ? "default" : null };
      }
      const named = namedObject(object, name, !isCommonJs(owner, statement.getSourceFile()));
      if (named) {
        return named;
      }
    }
    const exported = module && moduleExports(owner, module).find((item) => item.name === name);
    return follow(owner, exported, seen) ?? (module && exported && throughStar(owner, module, exported, new Set()));
  }
}

/** Resolve a directly called local function without executing the program. */
function calledFunction(project: Project, call: Node): Node | undefined {
  if (!isCallExpression(call)) {
    return undefined;
  }
  const expression = unwrapExpression(call.expression);
  if (isFunctionLikeDeclaration(expression)) {
    return expression;
  }
  const symbol = symbolAt(project, expression);
  let declaration = (
    symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol
  )?.valueDeclaration?.resolve();
  if (
    declaration &&
    isVariableDeclaration(declaration) &&
    declaration.initializer &&
    isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & NodeFlags.Const
  ) {
    declaration = unwrapExpression(declaration.initializer);
  }
  return declaration && isFunctionLikeDeclaration(declaration) ? declaration : undefined;
}

/** Classic JSX looks up its factory at the JSX expression, with the usual lexical shadowing. */
function jsxFactories(project: Project, file: SourceFile): Set<TypeScriptSymbol> {
  let cache = jsxUses.get(project);
  if (!cache) {
    jsxUses.set(project, (cache = new WeakMap()));
  }
  const prior = cache.get(file);
  if (prior) {
    return prior;
  }
  const symbols = new Set<TypeScriptSymbol>();
  cache.set(file, symbols);
  if (!/\.[jt]sx$/.test(file.fileName)) {
    return symbols;
  }
  const leading = file.text.slice(0, file.statements[0]?.getStart(file) ?? 0);
  const pragmas = new Map(
    [...leading.matchAll(/@(jsx|jsxFrag|jsxRuntime)[ \t]+([\w$.]+)/g)].map(([, name, value]) => [name, value]),
  );
  const runtime = pragmas.get("jsxRuntime");
  // The installed compiler's JsxEmit.React (3) selects the classic transform.
  if (runtime === "automatic" || (runtime !== "classic" && project.compilerOptions.jsx !== 3)) {
    return symbols;
  }
  const { jsxFactory, jsxFragmentFactory, reactNamespace } = project.compilerOptions;
  const factory = (pragmas.get("jsx") || jsxFactory || reactNamespace || "React").split(".")[0]!;
  const fragment = (pragmas.get("jsxFrag") || jsxFragmentFactory || reactNamespace || "React").split(".")[0]!;
  const visit = (node: Node): void => {
    if (isJsxElement(node) || isJsxSelfClosingElement(node) || isJsxFragment(node)) {
      for (const name of isJsxFragment(node) ? [factory, fragment] : [factory]) {
        const symbol = project.checker.resolveName(name, SymbolFlags.Value, node, true);
        if (symbol) {
          symbols.add(symbol);
        }
      }
    }
    node.forEachChild(visit);
  };
  file.forEachChild(visit);
  return symbols;
}

function emitsDecoratorType(project: Project, node: Node, child: Node | undefined): boolean {
  if (
    !project.compilerOptions.experimentalDecorators ||
    !project.compilerOptions.emitDecoratorMetadata ||
    !isTypeReferenceNode(node) ||
    child !== node.typeName
  ) {
    return false;
  }
  const owner = node.parent;
  const decorated = (value: Node) => (value as Node & { modifiers?: readonly Node[] }).modifiers?.some(isDecorator);
  let emits = false;
  if (isParameterDeclaration(owner) && owner.type === node && isFunctionLikeDeclaration(owner.parent)) {
    const signature = owner.parent;
    emits = !!(
      decorated(signature) ||
      signature.parameters.some(decorated) ||
      (isConstructorDeclaration(signature) && decorated(signature.parent))
    );
  } else {
    emits = !!decorated(owner);
  }
  return emits && !!((project.checker.getTypeAtLocation(node)?.getSymbol()?.flags ?? 0) & SymbolFlags.Class);
}

/** Whether the checker found a reference to this import in code that survives type erasure. */
function hasRuntimeImportUse(project: Project, name: Node, symbol: TypeScriptSymbol): boolean {
  let cache = importUses.get(project);
  if (!cache) {
    importUses.set(project, (cache = new WeakMap()));
  }
  const cached = cache.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const file = name.getSourceFile();
  const used =
    jsxFactories(project, file).has(symbol) ||
    project.checker.getReferencesToSymbolInFile(file.fileName, symbol).some((handle) => {
      let node = handle.resolve(project);
      for (let child: Node | undefined; node; child = node, node = node.parent) {
        if (
          isImportDeclaration(node) ||
          (isImportEqualsDeclaration(node) && child === node.name) ||
          node.flags & NodeFlags.Ambient
        ) {
          return false;
        }
        if (isExportSpecifier(node)) {
          const statement = node.parent.parent;
          return !node.isTypeOnly && isExportDeclaration(statement) && !statement.isTypeOnly;
        }
        if (isTypeNode(node)) {
          if (emitsDecoratorType(project, node, child)) {
            return true;
          }
          const expressionIsEmitted =
            isExpressionWithTypeArguments(node) &&
            child === node.expression &&
            (!isHeritageClause(node.parent) ||
              (node.parent.token === SyntaxKind.ExtendsKeyword && isClassLikeDeclaration(node.parent.parent)));
          if (!expressionIsEmitted) {
            return false;
          }
        }
      }
      return true;
    });
  cache.set(name, used);
  return used;
}

function emitsValue(project: Project, symbol: TypeScriptSymbol, seen?: Set<TypeScriptSymbol>): boolean {
  const target = symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol;
  return (!target.declarations.length || !!(target.flags & SymbolFlags.Value)) && runtimeBinding(project, symbol, seen);
}

/** Whether an import or re-export contributes a runtime module dependency. */
export function runtimeModuleEdge(project: Project, node: Node): boolean {
  if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
    if (node.isTypeOnly) {
      return false;
    }
    const symbol = symbolAt(project, node.name);
    return !!(
      project.compilerOptions.verbatimModuleSyntax ||
      node.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword) ||
      (symbol && hasRuntimeImportUse(project, node.name, symbol))
    );
  }
  if (isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) {
      return true;
    }
    if (clause.phaseModifier === SyntaxKind.TypeKeyword) {
      return false;
    }
    if (project.compilerOptions.verbatimModuleSyntax || node.flags & NodeFlags.JavaScriptFile) {
      return true;
    }
    const importsValue = (name: Node) => {
      const symbol = symbolAt(project, name);
      if (!symbol) {
        return true;
      }
      return emitsValue(project, symbol) && hasRuntimeImportUse(project, name, symbol);
    };
    const bindings = clause.namedBindings;
    return (
      (!!clause.name && importsValue(clause.name)) ||
      (!!bindings &&
        (isNamedImports(bindings)
          ? bindings.elements.some((item) => !item.isTypeOnly && importsValue(item.name))
          : importsValue(bindings.name)))
    );
  }
  if (isExportDeclaration(node)) {
    if (node.isTypeOnly) {
      return false;
    }
    if (node.exportClause && isNamedExports(node.exportClause)) {
      if (project.compilerOptions.verbatimModuleSyntax || node.flags & NodeFlags.JavaScriptFile) {
        return true;
      }
      return node.exportClause.elements.some((item) => {
        const symbol = symbolAt(project, item.name);
        return !item.isTypeOnly && (!symbol || emitsValue(project, symbol));
      });
    }
    return true;
  }
  return false;
}

/** Check the actual export route, including type-only star re-exports. */
export function runtimeExport(
  project: Project,
  module: TypeScriptSymbol,
  exported: TypeScriptSymbol,
  seen = new Set<TypeScriptSymbol>(),
): boolean {
  if (seen.has(module)) {
    return false;
  }
  seen.add(module);
  const file =
    module.valueDeclaration?.resolve()?.getSourceFile() ?? module.declarations[0]?.resolve()?.getSourceFile();
  if (!file) {
    return true;
  }
  if (exported.declarations.some((handle) => handle.resolve()?.getSourceFile().fileName === file.fileName)) {
    return emitsValue(project, exported, seen);
  }
  let found = false;
  let allowed = false;
  for (const statement of file.statements) {
    if (!isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) {
      continue;
    }
    const source = symbolAt(project, statement.moduleSpecifier);
    const candidate = source && moduleExports(project, source).find((entry) => entry.name === exported.name);
    if (!source || !candidate) {
      continue;
    }
    found = true;
    if (runtimeModuleEdge(project, statement) && runtimeExport(project, source, candidate, new Set(seen))) {
      allowed = true;
    }
  }
  return !found || allowed;
}

/** Whether an alias names a runtime value through its import/export route. */
export function runtimeBinding(
  project: Project,
  symbol: TypeScriptSymbol,
  seen = new Set<TypeScriptSymbol>(),
): boolean {
  for (const handle of symbol.declarations) {
    let name: string | undefined;
    for (let node: Node | undefined = handle.resolve(); node; node = node.parent) {
      if ((isImportSpecifier(node) || isExportSpecifier(node) || isImportEqualsDeclaration(node)) && node.isTypeOnly) {
        return false;
      }
      if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
        return !!importEqualsModule(project, node.moduleReference.expression);
      }
      if (isImportClause(node) && node.phaseModifier === SyntaxKind.TypeKeyword) {
        return false;
      }
      if (isImportSpecifier(node) || isExportSpecifier(node)) {
        name = (node.propertyName ?? node.name).text;
      } else if (!name && isImportClause(node) && node.name) {
        name = "default";
      }
      if (isImportDeclaration(node) || isExportDeclaration(node)) {
        if (isExportDeclaration(node) && node.isTypeOnly) {
          return false;
        }
        const decl = handle.resolve();
        if (decl && isExportSpecifier(decl) && !node.moduleSpecifier) {
          const local = project.checker.getExportSpecifierLocalTargetSymbol(decl);
          if (local && local !== symbol && !runtimeBinding(project, local, seen)) {
            return false;
          }
        }
        if (name && node.moduleSpecifier) {
          const module = symbolAt(project, node.moduleSpecifier);
          const exported = module && moduleExports(project, module).find((item) => item.name === name);
          if (module && exported && !runtimeExport(project, module, exported, new Set(seen))) {
            return false;
          }
        }
        break;
      }
    }
  }
  return true;
}

function importEqualsModule(project: Project, expression: Node | undefined): TypeScriptSymbol | undefined {
  if (!expression || !isStringLiteral(expression)) {
    return undefined;
  }
  const symbol = symbolAt(project, expression);
  return symbol && runtimeRequire(expression, symbol) ? symbol : undefined;
}

/** Source modules that can be evaluated from an entry point, cached for this project snapshot. */
export function reachableModules(project: Project, entry: Node): Set<string> {
  let cache = moduleReachability.get(project);
  if (!cache) {
    cache = new Map();
    moduleReachability.set(project, cache);
  }
  const name = entry.getSourceFile().fileName;
  const prior = cache.get(name);
  if (prior) {
    return prior;
  }
  const files = new Set<string>();
  const visited = new Map<Project, Set<string>>();
  const visit = (source: Node, owner: Project) => {
    const file = source.getSourceFile();
    const seen = visited.get(owner) ?? new Set<string>();
    if (seen.has(file.fileName)) {
      return;
    }
    seen.add(file.fileName);
    visited.set(owner, seen);
    files.add(file.fileName);
    const called = new Set<Node>();
    const inspect = (node: Node): void => {
      if (isFunctionLikeDeclaration(node)) {
        return;
      }
      if (isIfStatement(node)) {
        inspect(node.expression);
        const condition = unwrapExpression(node.expression);
        const state =
          condition.kind === SyntaxKind.TrueKeyword
            ? true
            : condition.kind === SyntaxKind.FalseKeyword
              ? false
              : undefined;
        if (state !== false) {
          inspect(node.thenStatement);
        }
        if (node.elseStatement && state !== true) {
          inspect(node.elseStatement);
        }
        return;
      }
      if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier) {
        const symbol = symbolAt(owner, node.moduleSpecifier);
        const target = symbol?.valueDeclaration?.resolve();
        if (target && !target.getSourceFile().fileName.includes("/node_modules/") && runtimeModuleEdge(owner, node)) {
          visit(target, owner);
        }
      }
      if (
        isImportEqualsDeclaration(node) &&
        isExternalModuleReference(node.moduleReference) &&
        runtimeModuleEdge(owner, node)
      ) {
        const symbol = importEqualsModule(owner, node.moduleReference.expression);
        const target = symbol?.valueDeclaration?.resolve() ?? symbol?.declarations[0]?.resolve();
        if (target && !target.getSourceFile().fileName.includes("/node_modules/")) {
          visit(target, owner);
        }
      }
      if (
        isCallExpression(node) &&
        isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        isModuleRequire(owner, node.expression)
      ) {
        const specifier = staticString(node.arguments[0]);
        if (specifier !== undefined) {
          const required = commonjsModule(owner, file.fileName, specifier);
          const target = required?.symbol.valueDeclaration?.resolve() ?? required?.symbol.declarations[0]?.resolve();
          if (required && target && !target.getSourceFile().fileName.includes("/node_modules/")) {
            // The require probe can own declarations that the caller's project never loaded.
            visit(target, required.project);
          }
        }
      }
      if (isCallExpression(node)) {
        const fn = calledFunction(owner, node);
        if (fn && isFunctionLikeDeclaration(fn) && fn.body && !called.has(fn)) {
          called.add(fn);
          inspect(fn.body);
        }
      }
      node.forEachChild(inspect);
    };
    file.forEachChild(inspect);
  };
  visit(entry, project);
  cache.set(name, files);
  return files;
}

/** The APIs of OpenKnot that start an App or create a Flow or a Behavior. */
export const rootApis = new Set([
  "runApplication",
  "provideFlow",
  "provideBehavior",
  "standalone",
  "command",
  "query",
  "expose",
  "listener",
  "scheduler",
  "topic",
  "broadcast",
  "operation",
  "model",
]);

export function unwrapExpression(node: Node): Node {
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
}

/** Object.keys only reads its argument when it resolves to the standard library method. */
export function isObjectKeysRead(project: Project, node: Node): boolean {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression) || node.expression.name.text !== "keys") {
    return false;
  }
  const symbol = symbolAt(project, node.expression.name);
  const declaration = symbol?.valueDeclaration?.resolve();
  return !!declaration && /(?:^|[/\\])lib\.es5\.d\.ts$/.test(declaration.getSourceFile().fileName);
}

/** The name of the package whose directory contains the directory, if it has one. */
function owningPackage(start: string): string | undefined {
  let directory = start;
  for (;;) {
    const metadata = readManifest(join(directory, "package.json"));
    if (metadata && "name" in metadata) {
      return typeof metadata.name === "string" ? metadata.name : undefined;
    }
    if (directory === parse(directory).root) {
      return undefined;
    }
    directory = dirname(directory);
  }
}

/** Verify the actual public Wire export, rather than trusting a same-named internal symbol. */
function isWireRunExport(project: Project, declaration: Node): boolean {
  let directory = dirname(declaration.getSourceFile().fileName);
  for (;;) {
    const pkg = readManifest(join(directory, "package.json"));
    if (pkg?.name === "@openknot-ts/wire") {
      const entry = pkg.exports?.["."]?.types ?? pkg.types;
      if (typeof entry !== "string") {
        return false;
      }
      const source = project.program.getSourceFile(resolvePath(directory, entry));
      const module = source && symbolAt(project, source);
      const exported = module && moduleExports(project, module).find((item) => item.name === "runApplication");
      const symbol = exported && (exported.flags & SymbolFlags.Alias ? aliasTarget(project, exported) : exported);
      const actual = symbol?.valueDeclaration?.resolve();
      return (
        !!actual &&
        actual.getSourceFile().fileName === declaration.getSourceFile().fileName &&
        actual.pos === declaration.pos
      );
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return false;
    }
    directory = parent;
  }
}

/** Whether the identifier names the module system's `require`, not a binding that the program declares itself. */
function isModuleRequire(project: Project, identifier: Node): boolean {
  if (!isCommonJs(project, identifier.getSourceFile())) {
    return false;
  }
  const symbol = symbolAt(project, identifier);
  return (
    !symbol ||
    symbol.declarations.every((item) =>
      /(?:^|\/)node_modules\/@types\/node\/.*\.d\.[cm]?ts$/.test(
        (item.resolve()?.getSourceFile().fileName ?? "").replaceAll("\\", "/"),
      ),
    )
  );
}

/** The literal specifier of the native CommonJS loader, with its lexical binding checked. */
export function moduleRequireSpecifier(project: Project, input: Node): string | undefined {
  const node = unwrapExpression(input);
  if (!isCallExpression(node) || node.arguments.length !== 1 || !node.arguments[0]) {
    return undefined;
  }
  const callee = unwrapExpression(node.expression);
  return isIdentifier(callee) && callee.text === "require" && isModuleRequire(project, callee)
    ? staticString(unwrapExpression(node.arguments[0]))
    : undefined;
}

type Api = { package: string; name: string };
type DeclaredApi = Api & { named?: string };

function aliasLoad(declaration: Node) {
  if (isImportSpecifier(declaration)) {
    const load = declaration.parent.parent.parent;
    return isImportDeclaration(load)
      ? { literal: load.moduleSpecifier, name: (declaration.propertyName ?? declaration.name).text }
      : undefined;
  }
  if (isImportClause(declaration) && declaration.name && isImportDeclaration(declaration.parent)) {
    return { literal: declaration.parent.moduleSpecifier, name: "default" };
  }
  if (isExportSpecifier(declaration) && isExportDeclaration(declaration.parent.parent)) {
    return {
      literal: declaration.parent.parent.moduleSpecifier,
      name: (declaration.propertyName ?? declaration.name).text,
    };
  }
  return undefined;
}

type RuntimeExport = { declaration: Node; name: string };

function namespaceExportSpecifier(node: Node): Node | undefined {
  return isNamespaceExport(node) && isExportDeclaration(node.parent) && !node.parent.isTypeOnly
    ? node.parent.moduleSpecifier
    : undefined;
}

/** Trace a runtime export to the file that supplies its value. */
function runtimeExportOrigin(
  project: Project,
  file: string,
  path: readonly string[],
  seen = new Set<string>(),
): RuntimeExport | undefined {
  const [name, ...members] = path;
  if (name === undefined) {
    return undefined;
  }
  const key = `${file}\0${JSON.stringify(path)}`;
  const owner = runtimeProject(project, file);
  const source = owner?.program.getSourceFile(file);
  if (!owner || !source || seen.has(key)) {
    return undefined;
  }
  seen.add(key);
  const forwarded = (literal: Node, path: readonly string[]) => {
    const target = isStringLiteral(literal) && resolveRuntime(project, file, literal.text, staticImportMode(file));
    return target ? runtimeExportOrigin(project, target, path, new Set(seen)) : undefined;
  };
  const value = (input: Node, visited = new Set<Node>()): RuntimeExport | undefined => {
    const node = unwrapExpression(input);
    if (visited.has(node)) {
      return undefined;
    }
    visited.add(node);
    const load = aliasLoad(node);
    if (load?.literal) {
      return forwarded(load.literal, [load.name, ...members]);
    }
    const namespace =
      namespaceExportSpecifier(node) ??
      (isNamespaceImport(node) && isImportDeclaration(node.parent.parent)
        ? node.parent.parent.moduleSpecifier
        : undefined);
    if (namespace) {
      return forwarded(namespace, members);
    }
    if (members.length) {
      return undefined;
    }
    if (isFunctionLikeDeclaration(node)) {
      return node.body ? { declaration: node, name } : undefined;
    }
    if (isVariableDeclaration(node)) {
      if (!node.initializer || !(node.parent.flags & NodeFlags.Const)) {
        return undefined;
      }
      const initial = unwrapExpression(node.initializer);
      return isIdentifier(initial) ? value(initial, visited) : { declaration: node, name };
    }
    if (isIdentifier(node)) {
      const symbol = symbolAt(owner, node);
      const declaration = symbol?.valueDeclaration?.resolve() ?? symbol?.declarations[0]?.resolve();
      return declaration?.getSourceFile() === source ? value(declaration, visited) : undefined;
    }
    return undefined;
  };
  if (isCommonJs(owner, source) && (!source.externalModuleIndicator || file.endsWith(".cjs"))) {
    const { exports, forwarded } = commonJsState(source, owner);
    const entry = exports.get(name);
    if (entry) {
      if (entry.unreadable) {
        return undefined;
      }
      const member = entry.forwarded;
      if (member) {
        return runtimeExportOrigin(project, member.file, [member.name, ...members], seen);
      }
      return value(entry.value);
    }
    const target = forwarded && !forwarded.touched.has(name) && forwarded.file;
    return target ? runtimeExportOrigin(project, target, path, seen) : undefined;
  }
  const module = symbolAt(owner, source);
  const exported = module && moduleExports(owner, module).find((item) => item.name === name);
  if (!exported || !emitsValue(owner, exported)) {
    return undefined;
  }
  const explicit = exported.declarations
    .map((handle) => handle.resolve())
    .find((node) => node?.getSourceFile() === source);
  if (explicit) {
    if (isExportSpecifier(explicit)) {
      const load = aliasLoad(explicit);
      if (load?.literal) {
        return forwarded(load.literal, [load.name, ...members]);
      }
      const local = owner.checker.getExportSpecifierLocalTargetSymbol(explicit);
      const declaration = local?.valueDeclaration?.resolve() ?? local?.declarations[0]?.resolve();
      return declaration?.getSourceFile() === source ? value(declaration) : undefined;
    }
    return value(explicit);
  }
  if (name === "default") {
    return undefined;
  }
  let match: RuntimeExport | undefined;
  for (const statement of source.statements) {
    if (
      !isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      statement.exportClause ||
      !statement.moduleSpecifier
    ) {
      continue;
    }
    const candidate = forwarded(statement.moduleSpecifier, path);
    if (!candidate) {
      continue;
    }
    if (match && match.declaration !== candidate.declaration) {
      return undefined;
    }
    match = candidate;
  }
  return match;
}

function runtimeApi(project: Project, file: string, path: readonly string[]): Api | undefined {
  const origin = runtimeExportOrigin(project, file, path);
  if (!origin) {
    return undefined;
  }
  const implementation = origin.declaration.getSourceFile().fileName;
  const pkg = owningPackage(dirname(implementation));
  if (!pkg || !packages.has(pkg)) {
    return undefined;
  }
  if (pkg === "@openknot-ts/wire" && origin.name === "runApplication") {
    // Membership in Wire's public API is independent of how this call reached the implementation.
    const publicEntries = new Set([
      resolveRuntime(project, implementation, pkg, "import"),
      resolveRuntime(project, implementation, pkg, "require"),
    ]);
    if (
      ![...publicEntries].some(
        (entry) => entry && runtimeExportOrigin(project, entry, [origin.name])?.declaration === origin.declaration,
      )
    ) {
      return undefined;
    }
  }
  return { package: pkg, name: origin.name };
}

/** A source project can remap a package to local TypeScript via its compiler configuration. */
function sourcePathAlias(
  project: Project,
  specifier: string,
  source: SourceFile | undefined,
  runtime?: string,
): SourceFile | undefined {
  return source &&
    !source.isDeclarationFile &&
    /\.[cm]?tsx?$/.test(source.fileName) &&
    !/^(?:\.{1,2}\/|\/)/.test(specifier) &&
    project.compilerOptions.paths &&
    (!runtime || owningPackage(dirname(source.fileName)) !== owningPackage(dirname(runtime)))
    ? source
    : undefined;
}

/** Follow source aliases to the first actual runtime module. */
function runtimeApiBinding(
  project: Project,
  literal: Node,
  path: readonly string[],
  api: Api,
  seen = new Set<TypeScriptSymbol>(),
): boolean {
  const [name, ...members] = path;
  if (name === undefined || !isStringLiteral(literal)) {
    return false;
  }
  const file = literal.getSourceFile().fileName;
  const runtime = resolveRuntime(project, file, literal.text, staticImportMode(file));
  const module = symbolAt(project, literal);
  const source = module && moduleSource(module);
  // TypeScript source imports can reference sources that have not been emitted yet.
  if (
    runtime &&
    !sourcePathAlias(project, literal.text, source, runtime) &&
    (source?.isDeclarationFile || !source || !/\.[cm]?tsx?$/.test(runtime))
  ) {
    const actual = runtimeApi(project, runtime, path);
    return actual?.package === api.package && actual.name === api.name;
  }
  if (!module || !source || source.isDeclarationFile || seen.has(module)) {
    return false;
  }
  seen.add(module);
  const exported = moduleExports(project, module).find((item) => item.name === name);
  if (!exported) {
    return false;
  }
  const explicit = exported.declarations
    .map((handle) => handle.resolve())
    .find((node) => node?.getSourceFile() === source);
  if (!explicit) {
    return source.statements.some(
      (statement) =>
        isExportDeclaration(statement) &&
        !statement.isTypeOnly &&
        !statement.exportClause &&
        !!statement.moduleSpecifier &&
        runtimeApiBinding(project, statement.moduleSpecifier, path, api, new Set(seen)),
    );
  }
  const local = isExportSpecifier(explicit) && project.checker.getExportSpecifierLocalTargetSymbol(explicit);
  const declaration = (local && local.declarations[0]?.resolve()) || explicit;
  const load = aliasLoad(explicit)?.literal ? aliasLoad(explicit) : aliasLoad(declaration);
  if (load?.literal) {
    return runtimeApiBinding(project, load.literal, [load.name, ...members], api, seen);
  }
  const namespace = namespaceExportSpecifier(declaration);
  return namespace
    ? runtimeApiBinding(project, namespace, members, api, seen)
    : !members.length &&
        owningPackage(dirname(source.fileName)) === api.package &&
        publicSourceApi(project, declaration, api);
}

/**
 * What a call declares of the definition it makes, when its function has no source to follow. A definition says what it
 * is in its type, by the `kind` that Wire, Flow or Behavior declares for it, and a capability also says its name. Every
 * package that makes definitions is read the same way.
 */
export function declaredApi(project: Project, call: CallExpression): DeclaredApi | undefined {
  const { declared } = symbolsOf(project);
  if (!declared.has(call)) {
    declared.set(call, resolveDeclaredApi(project, call));
  }
  return declared.get(call);
}

// Wire, Flow and Behavior calls require a proven runtime binding. Source functions are followed directly.
function externalDeclaration(file: SourceFile): boolean {
  return file.isDeclarationFile && !packages.has(owningPackage(dirname(file.fileName)) ?? "");
}

/** Only infer arguments when a call signature can return a definition. Class and interface members
 * are fixed before substitution, unlike a type parameter, mapped type or conditional return. */
function mayDeclareApi(project: Project, type: Type): boolean {
  const { factoryTypes } = symbolsOf(project);
  const known = factoryTypes.get(type);
  if (known !== undefined) {
    return known;
  }
  const { checker } = project;
  const signatures = checker.getSignaturesOfType(type, SignatureKind.Call);
  const possible =
    !signatures.length ||
    signatures.some((signature) => {
      const file = signature.declaration?.resolve()?.getSourceFile();
      if (!file) {
        return true;
      }
      if (!externalDeclaration(file)) {
        return false;
      }
      const result = checker.getReturnTypeOfSignature(signature);
      const target = result?.isTypeReference() ? result.getTarget() : result;
      return !result || !target?.isClassOrInterface() || !!checker.getPropertyOfType(result, "kind");
    });
  factoryTypes.set(type, possible);
  return possible;
}

/** The literal that the type of a definition gives a member, with the package that declares the member. */
function literalMember(project: Project, type: Type, name: string) {
  const { checker } = project;
  const property = checker.getPropertyOfType(type, name);
  const value = property && checker.getTypeOfSymbol(property);
  const declared = property?.declarations[0]?.resolve();
  return value?.isStringLiteralType()
    ? { value: value.value, package: declared && owningPackage(dirname(declared.getSourceFile().fileName)) }
    : undefined;
}

/** What a member of the type of a definition is, when the definition is sure to have it. */
export function typeOfMember(project: Project, type: Type, name: string): Type | undefined {
  const property = project.checker.getPropertyOfType(type, name);
  return property && !(property.flags & SymbolFlags.Optional) ? project.checker.getTypeOfSymbol(property) : undefined;
}

/** Whether two types are one, however each is written: the checker has a type for each alias of it. */
export const isSameType = ({ checker }: Project, a: Type, b: Type) =>
  a.id === b.id || (checker.isTypeAssignableTo(a, b) && checker.isTypeAssignableTo(b, a));

/**
 * The types of the definitions that a definition requires, through its requirements however deep they go, as its own type says them.
 * Wire checks an application by the same types (`NeedsOf`), where a definition of the same type as another is that one. It is how a
 * definition that a package makes is read, since the package has no source to follow.
 */
export function requiredTypes(project: Project, definition: Type): Type[] {
  const found = new Map<number, Type>();
  const visit = (type: Type): void => {
    if (!packages.has(literalMember(project, type, "kind")?.package ?? "")) {
      return;
    }
    const requirements = typeOfMember(project, type, "requirements");
    for (const property of requirements ? project.checker.getPropertiesOfType(requirements) : []) {
      const required = project.checker.getTypeOfSymbol(property);
      if (required && !found.has(required.id)) {
        found.set(required.id, required);
        visit(required);
      }
    }
  };
  visit(definition);
  return [...found.values()];
}

function resolveDeclaredApi(project: Project, call: CallExpression): DeclaredApi | undefined {
  const { checker } = project;
  const callee = checker.getTypeAtLocation(call.expression);
  if (callee && !mayDeclareApi(project, callee)) {
    return undefined;
  }
  const signature = checker.getResolvedSignature(call);
  const declaration = signature?.declaration?.resolve();
  if (!signature || !declaration || !externalDeclaration(declaration.getSourceFile())) {
    return undefined;
  }
  const returned = checker.getReturnTypeOfSignature(signature);
  if (!returned) {
    return undefined;
  }
  const kind = literalMember(project, returned, "kind");
  if (!kind?.package || !packages.has(kind.package)) {
    return undefined;
  }
  // What the callee is, is told by its binding, and a binding that may change before the call tells nothing.
  if (apiResolution(project, call.expression, call.expression, true).uncertain) {
    return undefined;
  }
  const named = kind.value === "capability" ? literalMember(project, returned, "name")?.value : undefined;
  return { package: kind.package, name: kind.value, ...(named === undefined ? {} : { named }) };
}

/** Whether a symbol is declared by a package: the declaration is in a file that the package owns, whatever the symbol is named. */
export function isDeclaredBy(symbol: TypeScriptSymbol | undefined, pkg: string): boolean {
  return (symbol?.declarations ?? []).some(
    (handle) => owningPackage(dirname(handle.resolve()?.getSourceFile().fileName ?? "")) === pkg,
  );
}

/** Classify a declaration before verifying its runtime import route. */
function apiDeclaration(declaration: Node, name: string): Api | undefined {
  const pkg = owningPackage(dirname(declaration.getSourceFile().fileName));
  return pkg && packages.has(pkg) ? { package: pkg, name } : undefined;
}

function publicSourceApi(project: Project, declaration: Node, api: Api): boolean {
  return api.package !== "@openknot-ts/wire" || api.name !== "runApplication" || isWireRunExport(project, declaration);
}

/** What a callee is: an OpenKnot API, or not one; and whether a binding on the way to it is too unstable to tell. */
type Resolution = { api?: Api; uncertain: boolean };
const apiResolutions = new WeakMap<Project, WeakMap<Node, WeakMap<Node, Resolution>>>();
const strictResolutions = new WeakMap<Project, WeakMap<Node, WeakMap<Node, Resolution>>>();
const typeOnlyResolutions = new WeakMap<Project, WeakMap<TypeScriptSymbol, boolean>>();

/** Identify the API declaration through imports, transparent wrappers and immutable aliases. */
export function openKnotApi(
  project: Project,
  expression: Node,
  invocation: Node = expression,
): { package: string; name: string } | undefined {
  return apiResolution(project, expression, invocation).api;
}

/**
 * `strict` also settles every binding on the way to the callee, which costs a scan of the workspace for each one. Only
 * a call that may make a definition, by its type, is worth it.
 */
function apiResolution(project: Project, expression: Node, invocation: Node = expression, strict = false): Resolution {
  const resolutions = strict ? strictResolutions : apiResolutions;
  let expressions = resolutions.get(project);
  if (!expressions) {
    expressions = new WeakMap();
    resolutions.set(project, expressions);
  }
  let invocations = expressions.get(expression);
  if (!invocations) {
    invocations = new WeakMap();
    expressions.set(expression, invocations);
  }
  let resolution = invocations.get(invocation);
  if (!resolution) {
    resolution = resolveOpenKnotApi(project, expression, invocation, strict);
    invocations.set(invocation, resolution);
  }
  return resolution;
}

function resolveOpenKnotApi(project: Project, expression: Node, invocation: Node, strict: boolean): Resolution {
  let uncertain = false;
  /** A binding on the way to the callee may change before the call, so what the callee is cannot be told. */
  const unstable = (): undefined => {
    uncertain = true;
    return undefined;
  };
  const visited = new Set<Node>();
  let observation = expression;
  let spreadOwner: Node | undefined;
  const stableBeforeUse = (decl: Node): boolean => {
    if (!isVariableDeclaration(decl) || !isVariableDeclarationList(decl.parent)) {
      return false;
    }
    if (decl.parent.flags & NodeFlags.Const) {
      return true;
    }
    // A variable that is declared after its use is not what it is declared as when it is used.
    const local = decl.getSourceFile() === observation.getSourceFile();
    if (!isIdentifier(decl.name) || (local && decl.getStart() > observation.getStart())) {
      return false;
    }
    let changed = false;
    const containsBinding = (node: Node): void => {
      const shorthand = isShorthandPropertyAssignment(node) ? shorthandValue(project, node) : undefined;
      // A write names the variable, or its member of a namespace, by its own name or through the namespace.
      const token = isPropertyAccessExpression(node)
        ? node.name
        : isElementAccessExpression(node)
          ? node.argumentExpression
          : node;
      if (
        shorthand?.valueDeclaration?.resolve() === decl ||
        ((isIdentifier(token) || isStringLiteral(token)) &&
          symbolAt(project, token)?.valueDeclaration?.resolve() === decl)
      ) {
        changed = true;
      }
    };
    // In its own file a variable is read as it is by the time of the call. A variable of another module is read live, so
    // a write anywhere in the modules that the call reaches may come first.
    const scan = (node: Node): void => {
      if (changed || (local && node.getStart() >= observation.getStart())) {
        return;
      }
      if (local && isFunctionLikeDeclaration(node) && !(node.pos <= observation.pos && node.end >= observation.end)) {
        return;
      }
      const target = writeTarget(node);
      if (target) {
        forEachWriteTarget(target, containsBinding);
      }
      node.forEachChild(scan);
    };
    const files = local
      ? [decl.getSourceFile().fileName]
      : [...new Set([...reachableModules(project, observation), decl.getSourceFile().fileName])];
    for (const name of files) {
      const source = project.program.getSourceFile(name);
      if (source && !changed) {
        scan(source);
      }
    }
    return !changed;
  };
  /**
   * The key that a destructured member is read by: a name, or a computed key that is a literal, or a constant of a
   * literal type. Any other computed key names whatever it is when the pattern runs. A rest element reads no member.
   */
  const bindingKey = (element: BindingElement): string | undefined => {
    const name = element.propertyName ?? element.name;
    if (!name || element.dotDotDotToken) {
      return undefined;
    }
    if (!isComputedPropertyName(name)) {
      return isIdentifier(name) || isStringLiteral(name) || isNumericLiteral(name) ? name.text : undefined;
    }
    const key = unwrapExpression(name.expression);
    if (isStringLiteral(key) || isNumericLiteral(key)) {
      return key.text;
    }
    const type = isIdentifier(key) ? project.checker.getTypeAtLocation(key) : undefined;
    const declaration = isIdentifier(key) ? symbolAt(project, key)?.valueDeclaration?.resolve() : undefined;
    const constant =
      !!declaration &&
      isVariableDeclaration(declaration) &&
      isVariableDeclarationList(declaration.parent) &&
      !!(declaration.parent.flags & NodeFlags.Const);
    return constant && (type?.isStringLiteralType() || type?.isNumberLiteralType()) ? String(type.value) : undefined;
  };
  /**
   * Whether a member that a class or a type declares is what it declares wherever it is read: it is written nowhere in
   * the program, and it is fixed, by an initializer, by being readonly, or by an owner that is a constant.
   */
  const stableMember = (decl: PropertyDeclaration | PropertySignatureDeclaration): boolean => {
    const owner = isPropertyDeclaration(decl)
      ? decl.parent
      : isTypeLiteralNode(decl.parent) && isVariableDeclaration(decl.parent.parent)
        ? decl.parent.parent
        : undefined;
    const fixed =
      (isPropertyDeclaration(decl) && !!decl.initializer) ||
      !!decl.modifiers?.some((modifier: Node) => modifier.kind === SyntaxKind.ReadonlyKeyword) ||
      (!!owner &&
        isVariableDeclaration(owner) &&
        isVariableDeclarationList(owner.parent) &&
        !!(owner.parent.flags & NodeFlags.Const));
    return fixed && !memberChanged(decl, owner);
  };
  /**
   * Whether what a declaration binds is the same wherever it is read. Every binding that the resolver follows, and every
   * one that it refuses, is decided here, so that a refusal is never taken for a callee that is no API.
   */
  const stableBinding = (decl: Node): boolean => {
    const stable = isParameterDeclaration(decl)
      ? false
      : isBindingElement(decl)
        ? !decl.initializer &&
          isObjectBindingPattern(decl.parent) &&
          isVariableDeclaration(decl.parent.parent) &&
          isVariableDeclarationList(decl.parent.parent.parent) &&
          !!(decl.parent.parent.parent.flags & NodeFlags.Const) &&
          bindingKey(decl) !== undefined
        : isVariableDeclaration(decl)
          ? stableBeforeUse(decl)
          : isPropertyDeclaration(decl) || isPropertySignatureDeclaration(decl)
            ? !strict || stableMember(decl)
            : true;
    if (!stable) {
      uncertain = true;
    }
    return stable;
  };
  /** Whether the object that a member is read from is bound for good. */
  const stableOwner = (input: Node): boolean => {
    const owner = unwrapExpression(input);
    if (isPropertyAccessExpression(owner) || isElementAccessExpression(owner)) {
      return stableOwner(owner.expression);
    }
    const symbol = isIdentifier(owner) ? symbolAt(project, owner) : undefined;
    const target = symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol;
    if (!target) {
      uncertain = true;
      return false;
    }
    const declaration = target.valueDeclaration?.resolve();
    return !declaration || stableBinding(declaration);
  };
  /** Resolve a CommonJS member through the module symbol, after checking writes to its namespace. */
  const requiredMember = (input: Node, name: string): { package: string; name: string } | null | undefined => {
    let changing = false;
    const namespace = (value: Node, seen = new Set<Node>(), checkBinding = false): Node | undefined => {
      const node = unwrapExpression(value);
      if (seen.has(node)) {
        return undefined;
      }
      seen.add(node);
      if (
        isCallExpression(node) &&
        isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        staticString(node.arguments[0]) !== undefined
      ) {
        return node;
      }
      if (isIdentifier(node)) {
        const symbol = symbolAt(project, node);
        const imported = symbol?.declarations[0]?.resolve();
        if (imported && isImportEqualsDeclaration(imported) && isExternalModuleReference(imported.moduleReference)) {
          return imported;
        }
        const decl = (
          symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol
        )?.valueDeclaration?.resolve();
        if (decl && isVariableDeclaration(decl) && decl.initializer) {
          if (checkBinding && !stableBeforeUse(decl)) {
            changing = true;
          }
          return namespace(decl.initializer, seen, checkBinding);
        }
      }
      return undefined;
    };
    const moduleSpecifier = (load: Node | undefined) => {
      const argument =
        load &&
        (isCallExpression(load)
          ? load.arguments[0]
          : isImportEqualsDeclaration(load) && !load.isTypeOnly && isExternalModuleReference(load.moduleReference)
            ? load.moduleReference.expression
            : undefined);
      return staticString(argument);
    };
    const load = namespace(input, new Set(), true);
    if (!load) {
      return undefined;
    }
    const specifier = moduleSpecifier(load);
    if (changing) {
      return unstable() ?? null;
    }
    if (specifier === undefined || (isCallExpression(load) && !isModuleRequire(project, load.expression))) {
      return null;
    }
    const file = load.getSourceFile().fileName;
    const belongs = (node: Node): boolean => {
      const other = namespace(node);
      return (
        !!other &&
        (!isCallExpression(other) || isModuleRequire(project, other.expression)) &&
        other.getSourceFile().fileName === file &&
        moduleSpecifier(other) === specifier
      );
    };
    let changed = false;
    const checkWrite = (node: Node): void => {
      const value = unwrapExpression(node);
      if (isPropertyAccessExpression(value) || isElementAccessExpression(value)) {
        const key = isPropertyAccessExpression(value)
          ? value.name.text
          : isStringLiteral(value.argumentExpression)
            ? value.argumentExpression.text
            : undefined;
        if (belongs(value.expression) && (key === undefined || key === name)) {
          changed = true;
        }
        return;
      }
    };
    const scan = (node: Node, insideFunction = false): void => {
      if (changed) {
        return;
      }
      const inFunction = insideFunction || isFunctionLikeDeclaration(node);
      if (
        !inFunction &&
        node.getSourceFile() === observation.getSourceFile() &&
        node.getStart() >= observation.getStart()
      ) {
        return;
      }
      const target = writeTarget(node);
      if (target) {
        forEachWriteTarget(target, checkWrite);
      } else if (isCallExpression(node) && !isObjectKeysRead(project, node) && node.arguments.some(belongs)) {
        changed = true;
      }
      if (!changed) {
        node.forEachChild((child) => scan(child, inFunction));
      }
    };
    const sourceFiles = new Set([...reachableModules(project, observation), file]);
    for (const file of sourceFiles) {
      const source =
        file === observation.getSourceFile().fileName
          ? observation.getSourceFile()
          : project.program.getSourceFile(file);
      if (source) {
        scan(source);
      }
    }
    if (changed) {
      return unstable() ?? null;
    }
    const argument =
      isImportEqualsDeclaration(load) &&
      isExternalModuleReference(load.moduleReference) &&
      load.moduleReference.expression;
    const symbol = argument && isStringLiteral(argument) && symbolAt(project, argument);
    const required = symbol ? undefined : commonjsModule(project, file, specifier);
    const typed = symbol || required?.symbol;
    const source = typed && moduleSource(typed);
    const runtime = resolveRuntime(project, file, specifier, "require");
    const alias = sourcePathAlias(required?.project ?? project, specifier, source, runtime);
    if (alias) {
      return runtimeApi(project, alias.fileName, [name]) ?? null;
    }
    const implementation =
      runtime ??
      (symbol && argument && isStringLiteral(argument) ? runtimeRequire(argument, symbol) : required?.runtime);
    return (implementation && runtimeApi(project, implementation, [name])) || null;
  };
  let typeOnlyCache = typeOnlyResolutions.get(project);
  if (!typeOnlyCache) {
    typeOnlyCache = new WeakMap();
    typeOnlyResolutions.set(project, typeOnlyCache);
  }
  const typeOnly = (symbol: TypeScriptSymbol | undefined): boolean => {
    if (!symbol) {
      return false;
    }
    if (!typeOnlyCache.has(symbol)) {
      typeOnlyCache.set(symbol, !runtimeBinding(project, symbol));
    }
    return typeOnlyCache.get(symbol)!;
  };
  const namespaceImport = (input: Node, seen = new Set<Node>()): { literal: Node; path: string[] } | undefined => {
    const node = unwrapExpression(input);
    if (!isIdentifier(node) || seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    const symbol = symbolAt(project, node);
    if (typeOnly(symbol)) {
      return undefined;
    }
    const decl = symbol?.declarations[0]?.resolve();
    if (decl && isNamespaceImport(decl) && isImportDeclaration(decl.parent.parent)) {
      return { literal: decl.parent.parent.moduleSpecifier, path: [] };
    }
    if (
      decl &&
      symbol &&
      symbol.flags & SymbolFlags.Alias &&
      aliasTarget(project, symbol).flags & SymbolFlags.ValueModule
    ) {
      const load = aliasLoad(decl);
      if (load?.literal) {
        return { literal: load.literal, path: [load.name] };
      }
    }
    if (decl && isVariableDeclaration(decl) && decl.initializer && stableBinding(decl)) {
      return namespaceImport(decl.initializer, seen);
    }
    return undefined;
  };
  /**
   * Whether a member of an object is written before the call that reads it: by assigning it, by deleting it or by
   * changing the object that owns it, in any code that can run first.
   */
  const memberChanged = (
    declaration: PropertyAssignment | ShorthandPropertyAssignment | PropertyDeclaration | PropertySignatureDeclaration,
    ownerDecl: Node | undefined,
  ): boolean => {
    const scopeOf = (node: Node): Node => {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (isFunctionLikeDeclaration(parent)) {
          return parent;
        }
      }
      return node.getSourceFile();
    };
    const callScope = scopeOf(observation);
    const invocationScope = scopeOf(invocation);
    const sameOwner = (input: Node): boolean => {
      let current = unwrapExpression(input);
      const seen = new Set<Node>();
      while (isIdentifier(current) || isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
        const token = isPropertyAccessExpression(current)
          ? current.name
          : isElementAccessExpression(current)
            ? current.argumentExpression
            : current;
        const found = symbolAt(project, token);
        const target = (
          found && found.flags & SymbolFlags.Alias ? aliasTarget(project, found) : found
        )?.valueDeclaration?.resolve();
        if (target && (target === ownerDecl || target === spreadOwner)) {
          return true;
        }
        if (!target || seen.has(target) || !isVariableDeclaration(target) || !target.initializer) {
          return false;
        }
        seen.add(target);
        current = unwrapExpression(target.initializer);
      }
      return false;
    };
    let changed = false;
    const here = observation.getSourceFile();
    const called = new Set<Node>();
    let inCalledFunction = false;
    const scan = (node: Node): void => {
      const local = node.getSourceFile() === here;
      // Only a function that encloses the observed call can run before it; another file's code is never nested in it.
      if (isFunctionLikeDeclaration(node) && (!local || node.pos > observation.pos || node.end < observation.end)) {
        return;
      }
      const mutationScope = scopeOf(node);
      const mayPrecede =
        inCalledFunction ||
        !local ||
        (mutationScope === callScope
          ? node.getStart() < observation.getStart()
          : mutationScope === invocationScope
            ? node.getStart() < invocation.getStart()
            : true);
      const left = writeTarget(node);
      if (mayPrecede && left) {
        const writtenTarget = (target: Node): void => {
          const current = unwrapExpression(target);
          if (isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
            const token = isPropertyAccessExpression(current) ? current.name : current.argumentExpression;
            const written = symbolAt(project, token)?.valueDeclaration?.resolve();
            const key =
              isIdentifier(token) && isPropertyAccessExpression(current)
                ? token.text
                : isStringLiteral(token)
                  ? token.text
                  : undefined;
            const original =
              isIdentifier(declaration.name) || isStringLiteral(declaration.name) ? declaration.name.text : undefined;
            if (
              written === declaration ||
              (sameOwner(current.expression) && (key === undefined || original === undefined || key === original))
            ) {
              changed = true;
            }
            return;
          }
        };
        forEachWriteTarget(left, writtenTarget);
      }
      if (mayPrecede && isCallExpression(node)) {
        const resolved = calledFunction(project, node);
        if (resolved && isFunctionLikeDeclaration(resolved) && resolved.body && !called.has(resolved)) {
          called.add(resolved);
          const prior = inCalledFunction;
          inCalledFunction = true;
          resolved.body.forEachChild(scan);
          inCalledFunction = prior;
        }
      }
      if (
        mayPrecede &&
        isCallExpression(node) &&
        isPropertyAccessExpression(node.expression) &&
        isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Object" &&
        node.expression.name.text === "assign" &&
        node.arguments[0] &&
        sameOwner(node.arguments[0])
      ) {
        changed = true;
      }
      if (mayPrecede && isCallExpression(node) && !isObjectKeysRead(project, node) && node.arguments.some(sameOwner)) {
        changed = true;
      }
      if (!changed) {
        node.forEachChild(scan);
      }
    };
    const files = new Set([...reachableModules(project, here), declaration.getSourceFile().fileName]);
    for (const name of files) {
      const source = name === here.fileName ? here : project.program.getSourceFile(name);
      if (source && !changed) {
        scan(source);
      }
    }
    return changed;
  };
  const resolveSymbol = (input: TypeScriptSymbol, namespace?: { literal: Node; path: string[] }): Api | undefined => {
    if (typeOnly(input)) {
      return undefined;
    }
    const symbol = input.flags & SymbolFlags.Alias ? aliasTarget(project, input) : input;
    const declaration = symbol.valueDeclaration?.resolve();
    if (!declaration || visited.has(declaration)) {
      return undefined;
    }
    visited.add(declaration);
    const api = apiDeclaration(declaration, symbol.name);
    if (api) {
      const alias = input.declarations[0]?.resolve();
      const load = alias && aliasLoad(alias);
      const binding = namespace ?? (load?.literal && { literal: load.literal, path: [load.name] });
      const proven = binding
        ? runtimeApiBinding(project, binding.literal, binding.path, api)
        : publicSourceApi(project, declaration, api);
      return proven ? api : undefined;
    }
    if (!stableBinding(declaration)) {
      return undefined;
    }
    if (isVariableDeclaration(declaration)) {
      if (!isIdentifier(declaration.name) || !declaration.initializer) {
        return undefined;
      }
      const prior = observation;
      observation = declaration.initializer;
      const result = resolve(declaration.initializer);
      observation = prior;
      return result;
    }
    if (
      isBindingElement(declaration) &&
      isObjectBindingPattern(declaration.parent) &&
      isVariableDeclaration(declaration.parent.parent) &&
      declaration.parent.parent.initializer &&
      isVariableDeclarationList(declaration.parent.parent.parent) &&
      declaration.parent.parent.parent.flags & NodeFlags.Const
    ) {
      const key = bindingKey(declaration);
      if (key !== undefined) {
        const prior = observation;
        observation = declaration.parent.parent.initializer;
        const required = requiredMember(observation, key);
        observation = prior;
        if (required !== undefined) {
          return required ?? undefined;
        }
        const type = project.checker.getTypeAtLocation(declaration.parent.parent.initializer);
        const property = type && project.checker.getPropertyOfType(type, key);
        if (property) {
          const prior = observation;
          observation = declaration.parent.parent.initializer;
          const namespace = namespaceImport(declaration.parent.parent.initializer);
          const result = resolveSymbol(
            property,
            namespace && { literal: namespace.literal, path: [...namespace.path, key] },
          );
          observation = prior;
          return result;
        }
      }
    }
    if (isPropertyAssignment(declaration) || isShorthandPropertyAssignment(declaration)) {
      const outerSpreadOwner = spreadOwner;
      const value = isPropertyAssignment(declaration)
        ? resolve(declaration.initializer)
        : (() => {
            const symbol = shorthandValue(project, declaration);
            return symbol && resolveSymbol(symbol);
          })();
      spreadOwner = outerSpreadOwner;
      if (!value && !strict) {
        return undefined;
      }
      let owner: Node = declaration.parent;
      while (isObjectLiteralExpression(owner) && isPropertyAssignment(owner.parent)) {
        owner = owner.parent.parent;
      }
      if (isObjectLiteralExpression(owner) && isVariableDeclaration(owner.parent)) {
        const list = owner.parent.parent;
        if (!isVariableDeclarationList(list) || !(list.flags & NodeFlags.Const)) {
          return unstable();
        }
      }
      const ownerDecl =
        isObjectLiteralExpression(owner) && isVariableDeclaration(owner.parent) ? owner.parent : undefined;
      const changed = memberChanged(declaration, ownerDecl);
      return changed ? unstable() : value;
    }
    return undefined;
  };
  const resolve = (input: Node): { package: string; name: string } | undefined => {
    const node = unwrapExpression(input);
    if (visited.has(node)) {
      return undefined;
    }
    visited.add(node);
    if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
      const key = isPropertyAccessExpression(node)
        ? node.name.text
        : isStringLiteral(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
      if (key !== undefined) {
        const required = requiredMember(node.expression, key);
        if (required !== undefined) {
          return required ?? undefined;
        }
      }
    }
    // A member is read from an object by its key, and from a binding that does not change.
    if (
      strict &&
      (isPropertyAccessExpression(node) || isElementAccessExpression(node)) &&
      ((isElementAccessExpression(node) && !isStringLiteral(node.argumentExpression)) || !stableOwner(node.expression))
    ) {
      return unstable();
    }
    if ((isPropertyAccessExpression(node) || isElementAccessExpression(node)) && isIdentifier(node.expression)) {
      const ownerSymbol = symbolAt(project, node.expression);
      if (typeOnly(ownerSymbol)) {
        return undefined;
      }
      const owner = (
        ownerSymbol && ownerSymbol.flags & SymbolFlags.Alias ? aliasTarget(project, ownerSymbol) : ownerSymbol
      )?.valueDeclaration?.resolve();
      const key = isPropertyAccessExpression(node)
        ? node.name.text
        : isStringLiteral(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
      if (owner && isVariableDeclaration(owner) && owner.initializer && key !== undefined) {
        const initial = unwrapExpression(owner.initializer);
        if (isObjectLiteralExpression(initial)) {
          const seen = new Set<Node>();
          const propertyIn = (input: Node): Node | null | undefined => {
            const value = unwrapExpression(input);
            if (seen.has(value)) {
              return undefined;
            }
            seen.add(value);
            if (isIdentifier(value)) {
              const symbol = symbolAt(project, value);
              const decl = symbol?.valueDeclaration?.resolve();
              if (
                !decl ||
                !isVariableDeclaration(decl) ||
                !decl.initializer ||
                !isVariableDeclarationList(decl.parent) ||
                !(decl.parent.flags & NodeFlags.Const)
              ) {
                return undefined;
              }
              return propertyIn(decl.initializer);
            }
            if (!isObjectLiteralExpression(value)) {
              return undefined;
            }
            for (const item of [...value.properties].reverse()) {
              if (isSpreadAssignment(item)) {
                const found = propertyIn(item.expression);
                if (found !== null) {
                  return found;
                }
              } else if (isPropertyAssignment(item) || isShorthandPropertyAssignment(item)) {
                if (!isIdentifier(item.name) && !isStringLiteral(item.name)) {
                  return undefined;
                }
                if (item.name.text === key) {
                  return item;
                }
              } else {
                return undefined;
              }
            }
            return null;
          };
          const found = propertyIn(initial);
          if (found === undefined) {
            return unstable();
          }
          if (found && (isPropertyAssignment(found) || isShorthandPropertyAssignment(found))) {
            const symbol = symbolAt(project, found.name);
            if (!symbol) {
              return undefined;
            }
            spreadOwner = owner;
            return resolveSymbol(symbol);
          }
        }
      }
      if (owner && isVariableDeclaration(owner) && owner.type && owner.initializer && key !== undefined) {
        const initial = unwrapExpression(owner.initializer);
        if (
          isObjectLiteralExpression(initial) &&
          initial.properties.every(
            (item) =>
              (isPropertyAssignment(item) || isShorthandPropertyAssignment(item)) &&
              (isIdentifier(item.name) || isStringLiteral(item.name)),
          )
        ) {
          const property = [...initial.properties]
            .reverse()
            .find(
              (item) =>
                (isPropertyAssignment(item) || isShorthandPropertyAssignment(item)) &&
                (isIdentifier(item.name) || isStringLiteral(item.name)) &&
                item.name.text === key,
            );
          if (property && (isPropertyAssignment(property) || isShorthandPropertyAssignment(property))) {
            const value = symbolAt(project, property.name);
            return value && resolveSymbol(value);
          }
        }
      }
    }
    const token = isPropertyAccessExpression(node)
      ? node.name
      : isElementAccessExpression(node)
        ? node.argumentExpression
        : node;
    const symbol = symbolAt(project, token);
    const namespace =
      (isPropertyAccessExpression(node) || isElementAccessExpression(node)) && namespaceImport(node.expression);
    const name = namespace && (isIdentifier(token) || isStringLiteral(token)) ? token.text : undefined;
    return (
      symbol &&
      resolveSymbol(
        symbol,
        namespace && name !== undefined ? { literal: namespace.literal, path: [...namespace.path, name] } : undefined,
      )
    );
  };
  const api = resolve(expression);
  return api ? { api, uncertain: false } : { uncertain };
}
