import { openKnotApi, symbolAt, unwrapExpression } from "./api-symbols.ts";
import type { ErrorRelation, EventRelation, Source } from "./graph.ts";
import {
  isCallExpression,
  isComputedPropertyName,
  isFunctionLikeDeclaration,
  isIdentifier,
  isMethodDeclaration,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
  NodeFlags,
  SyntaxKind,
} from "typescript/unstable/ast";
import type {
  CallExpression,
  InterfaceDeclaration,
  Node,
  SourceFile,
  TypeAliasDeclaration,
  TypeQueryNode,
  VariableDeclaration,
} from "typescript/unstable/ast";
import { SignatureKind, SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import type { Project, Symbol, Type } from "typescript/unstable/sync";

/** Where a node is. */
export function sourceOf(node: Node): Source {
  const file = node.getSourceFile();
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
  return { file: file.fileName, line: line + 1, column: character };
}

const declarationsOf = (symbol: Symbol | undefined) =>
  (symbol?.declarations ?? []).flatMap((handle) => handle.resolve() ?? []);

/** The types of a union, or the type that is not one. */
const members = (type: Type): readonly Type[] => (type.isUnionType() ? type.getTypes() : [type]);

/** The string literals that a property of a type can be, when it is a literal or a union of them. */
function literalsOf(project: Project, type: Type, name: string): string[] {
  const property = project.checker.getPropertyOfType(type, name);
  const propertyType = property && project.checker.getTypeOfSymbol(property);
  return propertyType
    ? members(propertyType).flatMap((member) => (member.isStringLiteralType() ? [member.value] : []))
    : [];
}

/** The symbol that declares a type: the type alias that it was made by, or its own. */
const declaredBy = (type: Type) => type.getAliasSymbol() ?? type.getSymbol();

/**
 * The function that a `run` property names, and the types that it returns. `site` is what the checker types the function
 * at; `body` is what to read its `success()` and `failure()` calls in: the function itself when `run` is one (an arrow, a
 * function expression, or a method), and otherwise the function that `run` refers to, through imports and shorthand, when
 * that is a function that the workspace declares. A function that a declaration file declares has no body to read.
 */
function returnedBy(project: Project, run: Node) {
  const { checker } = project;
  const site = isPropertyAssignment(run)
    ? run.initializer
    : isMethodDeclaration(run)
      ? run.name
      : isShorthandPropertyAssignment(run)
        ? run.name
        : undefined;
  const type = site && checker.getTypeAtLocation(site);
  const returned = type
    ? checker
        .getSignaturesOfType(type, SignatureKind.Call)
        .flatMap((signature) => checker.getReturnTypeOfSignature(signature) ?? [])
    : [];
  return { site, body: site && bodyOf(project, run, site), returned };
}

/** The function that holds the code of a `run`: see `returnedBy`. */
function bodyOf(project: Project, run: Node, site: Node): Node | undefined {
  if (isMethodDeclaration(run)) {
    return run;
  }
  const written = unwrapExpression(site);
  if (isFunctionLikeDeclaration(written)) {
    return written;
  }
  if (!isIdentifier(written) && !isPropertyAccessExpression(written)) {
    return undefined;
  }
  const { checker } = project;
  const symbol = isShorthandPropertyAssignment(run)
    ? checker.getShorthandAssignmentValueSymbol(run)
    : symbolAt(project, isPropertyAccessExpression(written) ? written.name : written);
  const declaration = declarationsOf(
    symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
  ).find((found) => !found.getSourceFile().isDeclarationFile);
  if (!declaration) {
    return undefined;
  }
  const initial =
    isVariableDeclaration(declaration) && declaration.initializer
      ? unwrapExpression(declaration.initializer)
      : declaration;
  return isFunctionLikeDeclaration(initial) ? initial : undefined;
}

/** The `type` of each event that a type of the `events` of a draft says, through the union of the lists that it is. */
function eventTypes(project: Project, type: Type, seen = new Set<number>()): string[] {
  if (seen.has(type.id)) {
    return [];
  }
  seen.add(type.id);
  if (type.isUnionType()) {
    return type.getTypes().flatMap((member) => eventTypes(project, member, seen));
  }
  // A list is a reference to `Array` or to a tuple: what it holds are its type arguments.
  return type.isTypeReference()
    ? project.checker
        .getTypeArguments(type)
        .flatMap((element) => members(element).flatMap((event) => literalsOf(project, event, "type")))
    : [];
}

/**
 * The `type` of each event that the drafts which `run` gives to `success()` carry in their `events`, as the checker types
 * them there: a list that is written in the body is typed by what it holds, however the result of `run` is declared.
 */
function emitted(project: Project, run: Node): string[] {
  const { checker } = project;
  const drafts = argumentsOf(project, run, "success").flatMap((draft) => {
    const type = checker.getTypeAtLocation(draft);
    return type ? members(type) : [];
  });
  return drafts.flatMap((draft) => {
    const events = checker.getPropertyOfType(draft, "events");
    const list = events && checker.getTypeOfSymbol(events);
    return list ? eventTypes(project, list) : [];
  });
}

/**
 * The events that an operation emits: the `type` of each event that the drafts its `run` returns carry, and where the
 * type of that event is declared in the contract of the operation, `operation<Input, State, Event>()`. What the run does
 * not return is not emitted, whatever the contract allows, and an event of a base type that says no `type` is none.
 */
export function operationEvents(project: Project, operation: CallExpression, run: Node | undefined): EventRelation[] {
  const typeNode = isCallExpression(operation.expression) ? operation.expression.typeArguments?.[2] : undefined;
  const type = typeNode && project.checker.getTypeFromTypeNode(typeNode);
  const { body } = run ? returnedBy(project, run) : { body: undefined };
  if (!type || !body) {
    return [];
  }
  const returns = new Set(emitted(project, body));
  return members(type).flatMap((member) => {
    if (member.flags & TypeFlags.Never) {
      return [];
    }
    const declaration = declarationsOf(declaredBy(member))[0];
    const source = declaration && sourceOf(declaration);
    return literalsOf(project, member, "type")
      .filter((literal) => returns.has(literal))
      .map((literal) => ({ type: literal, ...(source ? { source } : {}) }));
  });
}

/** The types of the errors that a type of the result of a `run` can fail with. */
function failures(project: Project, type: Type, seen = new Set<number>()): Type[] {
  if (seen.has(type.id)) {
    return [];
  }
  seen.add(type.id);
  const { checker } = project;
  if (type.isUnionType()) {
    return type.getTypes().flatMap((member) => failures(project, member, seen));
  }
  if (type.isTypeReference() && type.getSymbol()?.name === "Promise") {
    const [resolved] = checker.getTypeArguments(type);
    return resolved ? failures(project, resolved, seen) : [];
  }
  const failed = checker.getPropertyOfType(type, "isError");
  const flag = failed && checker.getTypeOfSymbol(failed);
  const error = checker.getPropertyOfType(type, "error");
  const errorType = error && checker.getTypeOfSymbol(error);
  return flag?.isBooleanLiteralType() && flag.value === true && errorType ? [...members(errorType)] : [];
}

/**
 * The declaration of an `error()` call that a symbol stands for, directly or through `typeof` in a type alias, or in
 * what an interface extends.
 */
function factoryOf(
  project: Project,
  symbol: Symbol | undefined,
  seen = new Set<Node>(),
): VariableDeclaration | undefined {
  const resolved = symbol && symbol.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(symbol) : symbol;
  for (const declaration of declarationsOf(resolved)) {
    // A type that refers to itself, through `typeof` or what it extends, is looked at once.
    if (seen.has(declaration)) {
      continue;
    }
    seen.add(declaration);
    if (isVariableDeclaration(declaration) && isErrorFactory(project, declaration.initializer)) {
      return declaration;
    }
    const aliased =
      declaration.kind === SyntaxKind.TypeAliasDeclaration ? [(declaration as TypeAliasDeclaration).type] : [];
    const extended =
      declaration.kind === SyntaxKind.InterfaceDeclaration
        ? [...((declaration as InterfaceDeclaration).heritageClauses ?? [])]
        : [];
    let found: VariableDeclaration | undefined;
    const visit = (node: Node): void => {
      if (node.kind === SyntaxKind.TypeQuery && !found) {
        found = factoryOf(project, symbolAt(project, (node as TypeQueryNode).exprName as Node), seen);
      }
      node.forEachChild(visit);
    };
    [...aliased, ...extended].forEach(visit);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function isErrorFactory(project: Project, node: Node | undefined): node is CallExpression {
  const api = node && isCallExpression(node) ? openKnotApi(project, node.expression) : undefined;
  return api?.package === "@openknot-ts/behavior" && api.name === "error";
}

/**
 * The `error("Type", …)` definitions that the source files declare at their top level, by their `type`. A type that
 * several define stands for none of them, so it is for the caller to see how many there are.
 */
export function errorDefinitions(sources: Iterable<{ source: SourceFile; project: Project }>) {
  const found = new Map<string, VariableDeclaration[]>();
  for (const { source, project } of sources) {
    for (const statement of source.statements) {
      if (!isVariableStatement(statement)) {
        continue;
      }
      for (const declaration of statement.declarationList.declarations) {
        const call = declaration.initializer;
        const type = call && isCallExpression(call) ? call.arguments[0] : undefined;
        if (type && isStringLiteral(type) && isErrorFactory(project, call)) {
          found.set(type.text, [...(found.get(type.text) ?? []), declaration]);
        }
      }
    }
  }
  return found;
}

/**
 * The `const` declaration that an identifier stands for: through a shorthand property, which names the value that it
 * takes, and through an import, which names what the other module exports.
 */
function constantOf(project: Project, node: Node): VariableDeclaration | undefined {
  const { checker } = project;
  const symbol =
    isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : symbolAt(project, node);
  const declaration = declarationsOf(
    symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
  ).find(isVariableDeclaration);
  return declaration?.initializer &&
    isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & NodeFlags.Const
    ? declaration
    : undefined;
}

/** What a value that the options of an `error()` call give is when it is read from the source: it is true, or not, or not known. */
type Reading = boolean | undefined;

/**
 * The value of `expected` in options that are an expression: an object literal, or a constant that is one, through
 * parentheses, `as` and `satisfies`. The runtime takes an error as expected only when it is `true`, so any other value
 * that is read, and options without `expected`, are `false`. A value that the source does not say (a spread, a computed
 * key, a call, a variable that can change) is `undefined`, and is not guessed.
 */
function expectedIn(project: Project, input: Node, seen = new Set<Node>()): Reading {
  const node = unwrapExpression(input);
  if (seen.has(node)) {
    return undefined;
  }
  seen.add(node);
  if (isIdentifier(node)) {
    if (node.text === "undefined") {
      return false;
    }
    const declaration = constantOf(project, node);
    return declaration ? expectedIn(project, declaration.initializer!, seen) : undefined;
  }
  if (!isObjectLiteralExpression(node)) {
    return undefined;
  }
  let expected: Reading = false;
  for (const property of node.properties) {
    if (isSpreadAssignment(property)) {
      return undefined;
    }
    if (!isPropertyAssignment(property) && !isShorthandPropertyAssignment(property)) {
      // A method or an accessor of a name that is not told does not say what the value is.
      if (!property.name || isComputedPropertyName(property.name) || propertyName(property.name) === "expected") {
        return undefined;
      }
      continue;
    }
    if (isComputedPropertyName(property.name)) {
      return undefined;
    }
    if (propertyName(property.name) !== "expected") {
      continue;
    }
    expected = valueOf(project, isPropertyAssignment(property) ? property.initializer : property.name, seen);
  }
  return expected;
}

const propertyName = (name: Node) =>
  isIdentifier(name) || isStringLiteral(name) || isNoSubstitutionTemplateLiteral(name) ? name.text : undefined;

/** The value of the `expected` property: true, another value that is read (which is `false`), or not known. */
function valueOf(project: Project, input: Node, seen: Set<Node>): Reading {
  const node = unwrapExpression(input);
  if (node.kind === SyntaxKind.TrueKeyword) {
    return true;
  }
  if (
    node.kind === SyntaxKind.FalseKeyword ||
    node.kind === SyntaxKind.NullKeyword ||
    isNumericLiteral(node) ||
    isStringLiteral(node) ||
    isNoSubstitutionTemplateLiteral(node)
  ) {
    return false;
  }
  if (isIdentifier(node)) {
    if (node.text === "undefined") {
      return false;
    }
    const declaration = constantOf(project, node);
    if (declaration && !seen.has(declaration)) {
      return valueOf(project, declaration.initializer!, new Set(seen).add(declaration));
    }
  }
  return undefined;
}

/**
 * Whether the options of an `error()` call, its third argument, declare `expected: true`, as the runtime takes them:
 * `false` when they do not (or there are none), and nothing when the source does not say.
 */
export function declaredExpected(project: Project, call: CallExpression): Reading {
  const options = call.arguments[2];
  return options ? expectedIn(project, options) : false;
}

/** What the body of a function gives to a function of the behavior package, without what the functions inside it do. */
function argumentsOf(project: Project, root: Node, name: "success" | "failure"): Node[] {
  const found: Node[] = [];
  const visit = (node: Node): void => {
    if (node !== root && isFunctionLikeDeclaration(node)) {
      return;
    }
    if (isCallExpression(node)) {
      const api = openKnotApi(project, node.expression);
      if (api?.package === "@openknot-ts/behavior" && api.name === name && node.arguments[0]) {
        found.push(node.arguments[0]);
      }
    }
    node.forEachChild(visit);
  };
  visit(root);
  return found;
}

/**
 * The errors that an operation can fail with: those of the failures in the type that its `run` returns, the type
 * that `ErrorOf` makes. Each is told by its `type`, and by the `error()` call that defines it when that can be found
 * from the type: where it is, and whether it declares `expected: true`.
 */
export function operationErrors(
  project: Project,
  run: Node,
  /** How many `error()` definitions the workspace has of a type. */
  definitions: (type: string) => number,
): ErrorRelation[] {
  const { checker } = project;
  const { body, returned } = returnedBy(project, run);
  // What `run` raises is what its result can fail with, and no more: the types are those of the failures in its type.
  // The failures that its body gives to `failure()` tell which definition a type is of, since a union of results is
  // reduced to the types that are not subtypes of another, and of two definitions of one type it keeps one. A failure
  // that the body gives and the result does not have (one that is recovered from, or turned into another) is not raised.
  const result = returned
    .flatMap((result) => failures(project, result))
    .map((error) => ({ error, factory: factoryOf(project, declaredBy(error)), syntactic: false, body: false }));
  const resultTypes = new Set(result.flatMap(({ error }) => literalsOf(project, error, "type")));
  const raised = [
    ...result,
    ...(body ? argumentsOf(project, body, "failure") : []).flatMap((argument) => {
      const called = unwrapExpression(argument);
      const factory = isCallExpression(called) ? factoryOf(project, symbolAt(project, called.expression)) : undefined;
      const given = checker.getTypeAtLocation(argument);
      return (given ? members(given) : []).map((error) => ({
        error,
        factory: factory ?? factoryOf(project, declaredBy(error)),
        syntactic: factory !== undefined,
        body: true,
      }));
    }),
  ];
  const found = new Map<string, ErrorRelation>();
  /** What each type is defined by, and the types that the failures reach by more than one definition. */
  const definedBy = new Map<string, string | undefined>();
  const ambiguous = new Set<string>();
  const place = (declaration: Node) => {
    const { file, line } = sourceOf(declaration);
    return `${file}:${line}`;
  };
  /** The types that an error is of: the one that its `error()` call names, or those that its type has. */
  const typesOf = (error: Type, factory: VariableDeclaration | undefined) => {
    const call = factory?.initializer;
    return call && isCallExpression(call) && call.arguments[0] && isStringLiteral(call.arguments[0])
      ? [call.arguments[0].text]
      : literalsOf(project, error, "type");
  };
  for (const { error, factory: resolved, syntactic, body } of raised) {
    // The definition that the call of a failure names is the definition. The one that only the type leads to is, when the
    // workspace has no other of its type: alike types are one type, and which of them it is, the type does not tell.
    const factory = syntactic || typesOf(error, resolved).every((type) => definitions(type) < 2) ? resolved : undefined;
    const call = factory?.initializer;
    // A failure of the body is raised when the result can fail with it: by its type, or by a type that it is assignable
    // to, which is how a result that fails with a wide error type (`TypedError<string>`) takes any typed error.
    const reachable = result.some((failed) => checker.isTypeAssignableTo(error, failed.error));
    for (const type of typesOf(error, factory)) {
      if (body && !resultTypes.has(type) && !reachable) {
        continue;
      }
      // Only an `error()` call says where the error is defined: the declaration of an interface or a type that is not
      // one is where its type is written, which the caller finds the definition of by the type, when it is the only one.
      const expected = call && isCallExpression(call) ? declaredExpected(project, call) : undefined;
      const defined = factory && place(factory);
      // The same definition, reached twice, is the same error. Two, or one and none, say nothing of which it is.
      if (ambiguous.has(type) || (found.has(type) && definedBy.get(type) !== defined)) {
        ambiguous.add(type);
        found.set(type, { type });
        continue;
      }
      definedBy.set(type, defined);
      found.set(type, {
        type,
        ...(expected === undefined ? {} : { expected }),
        ...(factory ? { source: sourceOf(factory) } : {}),
      });
    }
  }
  // In the order of their types: what the union of the failures says is no order that the source has.
  return [...found.values()].sort((a, b) => a.type.localeCompare(b.type));
}
