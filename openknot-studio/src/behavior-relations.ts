import {
  aliasTarget,
  isDeclaredBy,
  isSameType,
  openKnotApi,
  shorthandValue,
  symbolAt,
  unwrapExpression,
} from "./api-symbols.ts";
import type { ErrorRelation, EventRelation, Field, Source } from "./graph.ts";
import {
  isCallExpression,
  isComputedPropertyName,
  isFunctionLikeDeclaration,
  isIdentifier,
  isIntersectionTypeNode,
  isParenthesizedTypeNode,
  isTypeLiteralNode,
  isUnionTypeNode,
  isMethodDeclaration,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  isTypeAliasDeclaration,
  isTypeQueryNode,
  isTypeReferenceNode,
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
  TypeNode,
  TypeQueryNode,
  VariableDeclaration,
} from "typescript/unstable/ast";
import { SignatureKind, SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import type { IntersectionType, Project, Symbol, Type, UnionType } from "typescript/unstable/sync";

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
  const symbol = isShorthandPropertyAssignment(run)
    ? shorthandValue(project, run)
    : symbolAt(project, isPropertyAccessExpression(written) ? written.name : written);
  const declaration = declarationsOf(
    symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol,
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
 * The types of a property of the drafts which `run` gives to `success()`, as the checker types them there: what is written in
 * the body is typed by what it holds, however the result of `run` is declared.
 */
function drafted(project: Project, run: Node, name: "output" | "events"): Type[] {
  const { checker } = project;
  const drafts = argumentsOf(project, run, "success").flatMap((draft) => {
    const type = checker.getTypeAtLocation(draft);
    return type ? members(type) : [];
  });
  return drafts.flatMap((draft) => {
    const property = checker.getPropertyOfType(draft, name);
    return (property && checker.getTypeOfSymbol(property)) ?? [];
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
  const returns = new Set(drafted(project, body, "events").flatMap((list) => eventTypes(project, list)));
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

/**
 * Whether an operation changes state: a draft that its `run` returns has an `output` whose `changeType` can be other than
 * `unchanged`, as the one change that it is or among those of a list.
 */
export function operationChanges(project: Project, run: Node): boolean {
  const { body } = returnedBy(project, run);
  const changes = (type: Type): string[] => literalsOf(project, type, "changeType");
  return (
    !!body &&
    drafted(project, body, "output")
      .flatMap(members)
      .flatMap((output) => {
        const own = changes(output);
        // A list is a reference to `Array` or to a tuple: what it holds are its type arguments.
        return own.length || !output.isTypeReference()
          ? own
          : project.checker.getTypeArguments(output).flatMap(members).flatMap(changes);
      })
      .some((change) => change !== "unchanged")
  );
}

/**
 * The events that a listener listens to: the `type` of each of the messages that its input is, as the checker types the
 * listener, `Listener<Input, …>`, where `listener<Input>()({ … })` declares it or `listener({ handler })` infers it. A
 * listener of an input that is not known to be events listens to none that is recorded: see `messageEvents`.
 */
export function listenerEvents(project: Project, call: Node): EventRelation[] {
  return messageEvents(project, flowArgument(project, call, "Listener", 0));
}

/**
 * The events that a publisher publishes: the `type` of each of the messages that its `Publisher<Message>` is, read as those of
 * a listener are, so that a message that is not known to be an event publishes none that is recorded.
 */
export function publisherEvents(project: Project, call: Node): EventRelation[] {
  return messageEvents(project, flowArgument(project, call, "Publisher", 0));
}

/** Read the instantiated Flow contract, including type arguments inferred from a handler or view. */
function flowArgument(
  project: Project,
  call: Node,
  port: "Listener" | "Publisher" | "Exposure",
  index: number,
): Type | undefined {
  const { checker } = project;
  const type = checker.getTypeAtLocation(call);
  if (!type?.isTypeReference()) {
    return undefined;
  }
  const symbol = type.getSymbol();
  return symbol?.name === port && isDeclaredBy(symbol, "@openknot-ts/flow")
    ? checker.getTypeArguments(type)[index]
    : undefined;
}

/**
 * The events that the messages of a type are: the `type` of each member of it, with where that member is declared. Only a
 * type whose every member is an event with a literal `type` says them: a message that says no `type`, or says it as a plain
 * `string`, is not known to be an event, and a type with one of them is none. A type parameter that is not resolved to a type
 * says no event: what its constraint allows is not what an instance is.
 */
function messageEvents(project: Project, input: Type | undefined): EventRelation[] {
  const messages = input ? members(input).filter((member) => !(member.flags & TypeFlags.Never)) : [];
  const typed = messages.map((message) => ({
    message,
    literals: message.flags & TypeFlags.TypeParameter ? [] : literalsOf(project, message, "type"),
  }));
  if (!typed.length || typed.some(({ literals }) => !literals.length)) {
    return [];
  }
  return typed.flatMap(({ message, literals }) => {
    const declaration = declarationsOf(declaredBy(message))[0];
    const source = declaration && sourceOf(declaration);
    return literals.map((literal) => ({ type: literal, ...(source ? { source } : {}) }));
  });
}

/**
 * The value declarations that the declared return type of an operation names with `typeof`: in the type that the head
 * declares for the state, `operation<Input, State, Event>()`, and in the return type that its `run` is annotated with. A type
 * alias that a declared type refers to is followed to what it is declared as, and a declaration file is not, since it has
 * no value to say. A type that is not declared, but only inferred, names nothing: `Model<…>` is structural, so what a
 * return type is the type of says nothing of which declaration it came from, and no declaration is guessed from it.
 * Whether a declaration is the one of a primitive is for the caller to see, by its initializer.
 */
export function returnedValues(
  project: Project,
  operation: CallExpression,
  run: Node | undefined,
): VariableDeclaration[] {
  const state = isCallExpression(operation.expression) ? operation.expression.typeArguments?.[1] : undefined;
  const body = run ? returnedBy(project, run).body : undefined;
  const annotation = body && isFunctionLikeDeclaration(body) ? body.type : undefined;
  const found = new Set<VariableDeclaration>();
  const seen = new Set<Node>();
  const resolved = (symbol: Symbol | undefined) =>
    symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol;
  const visit = (node: Node): void => {
    if (isTypeQueryNode(node)) {
      for (const declaration of declarationsOf(resolved(symbolAt(project, node.exprName as Node)))) {
        if (isVariableDeclaration(declaration) && !declaration.getSourceFile().isDeclarationFile) {
          found.add(declaration);
        }
      }
    } else if (isTypeReferenceNode(node)) {
      for (const declaration of declarationsOf(resolved(symbolAt(project, node.typeName as Node)))) {
        // A type that refers to itself is looked at once.
        if (
          isTypeAliasDeclaration(declaration) &&
          !declaration.getSourceFile().isDeclarationFile &&
          !seen.has(declaration)
        ) {
          seen.add(declaration);
          visit(declaration.type);
        }
      }
    }
    node.forEachChild(visit);
  };
  for (const declared of [state, annotation]) {
    if (declared) {
      visit(declared);
    }
  }
  return [...found];
}

/**
 * What `StateOf` gives for a model: the type of the property that `StateOf` reads, `[ModelState]`, in the type of the model, which
 * is its state with the fields of its capabilities (`openknot-behavior/src/model.ts`). The key is the symbol that `StateOf`
 * names, found in its declaration, which the module of `Model` exports, and the property is the one of the model that is
 * declared by that key. The `undefined` that its being optional adds is not the state.
 */
function stateOf(project: Project, model: Type, alias: Symbol): Type | undefined {
  const { checker } = project;
  const keyOf = (node: Node) =>
    isPropertySignatureDeclaration(node) && isComputedPropertyName(node.name)
      ? symbolAt(project, node.name.expression)
      : undefined;
  const signature = (node: Node): Node | undefined =>
    isPropertySignatureDeclaration(node) ? node : node.forEachChild(signature);
  const declaration = alias
    .getParent()
    ?.getExports()
    .get("StateOf" as never)
    ?.declarations[0]?.resolve();
  const read = declaration && signature(declaration);
  const key = read && keyOf(read);
  const property =
    key &&
    checker.getPropertiesOfType(model).find((candidate) =>
      candidate.declarations.some((handle) => {
        const node = handle.resolve();
        return node && keyOf(node)?.id === key.id;
      }),
    );
  const type = property && checker.getTypeOfSymbol(property);
  return type && checker.getNonNullableType(type);
}

/** The type that an operation declares its outcome as, the second type argument of `operation<Input, Output, Event>()`, when it says one. */
function outcomeOf({ checker }: Project, operation: CallExpression): Type | undefined {
  const typeNode = isCallExpression(operation.expression) ? operation.expression.typeArguments?.[1] : undefined;
  const outcome = typeNode && checker.getTypeFromTypeNode(typeNode);
  return outcome && !(outcome.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) ? outcome : undefined;
}

/**
 * Whether a parameter of the factory of an operation is of the outcome of it: the outcome is a type argument of the type of the
 * parameter, as `State` is of `Entity: EntityModel<State>`. The state of a generic factory is that of no declared model, and the
 * model that the factory is given by such a parameter is the one that the operation changes.
 */
export function isOfOutcome(project: Project, operation: CallExpression, parameter: Node): boolean {
  const { checker } = project;
  const outcome = outcomeOf(project, operation);
  const type = outcome && checker.getTypeAtLocation(parameter);
  return (
    !!type &&
    [...(type.getAliasTypeArguments() ?? []), ...(type.isTypeReference() ? checker.getTypeArguments(type) : [])].some(
      (argument) => isSameType(project, argument, outcome),
    )
  );
}

/**
 * The declarations of `models` whose state is the outcome of an operation, which is the second type argument of
 * `operation<Input, Output, Event>()`. The outcome is the state of the `Model` that a declaration is of if it is the same type, as
 * the checker has one for a declared type, as either the first type argument of the alias that `model()` makes, which is the
 * state as it is declared, or what `StateOf` gives for the model (see `stateOf`). Only when no model has the outcome as its state
 * is it one of those with more types intersected to it, such as the row that a versioned model adds
 * (`z.infer<Schema> & VersionedRow`): the types of the state are among those of the outcome, in any order, and the state that
 * accounts for most of them is the one. A state that is a union is the outcome when each branch of it is, one to one, a member of
 * the outcome with the same nonempty set of other types intersected to it (`(A & Row) | (B & Row)` for `A | B`), in any order;
 * of such, as of the others, the state that accounts for the most types of the outcome, counted over all of its branches, is the one.
 * What only has the shape of a state is none: a type that is declared apart, or `typeof`
 * a value. An outcome that says nothing (`any`, `unknown` or `never`) is of none, and a declaration that is not of the `Model`
 * of the behavior package is none.
 */
export function modelsOfOutcome(
  project: Project,
  operation: CallExpression,
  models: readonly VariableDeclaration[],
): VariableDeclaration[] {
  const { checker } = project;
  const outcome = outcomeOf(project, operation);
  if (!outcome) {
    return [];
  }
  /** The types that a type is the intersection of, which are the ones that the checker has joined, or the type alone. */
  const parts = (type: Type) => (type.flags & TypeFlags.Intersection ? (type as IntersectionType).getTypes() : [type]);
  const outcomeParts = new Set(parts(outcome).map(({ id }) => id));
  const states = models.flatMap((declaration) => {
    const type = checker.getTypeAtLocation(declaration.name);
    const alias = type?.getAliasSymbol();
    if (!type || alias?.name !== "Model" || !isDeclaredBy(alias, "@openknot-ts/behavior")) {
      return [];
    }
    const [declared] = type.getAliasTypeArguments() ?? [];
    const candidates = [declared, stateOf(project, type, alias)].flatMap((state) =>
      state && !(state.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) ? [state] : [],
    );
    return [{ declaration, candidates }];
  });
  // What the second type argument is, as the same type, is the state of the model: that decides, and nothing is inferred beside it.
  const same = states.filter(({ candidates }) => candidates.some((state) => state.id === outcome.id));
  if (same.length) {
    return same.map(({ declaration }) => declaration);
  }
  // Otherwise it is a state with more types intersected to it, as `State & VersionedRow` is, in whatever order the checker has
  // them: the types of the state are among the types of the outcome. A state that accounts for more of them than another, as
  // `Base & { total }` does of what `Base` accounts for, is the one it is; states that account for as many are each one.
  /** The declarations that account for the most types of the outcome, each with the count of them that it accounts for. */
  const mostSpecific = (scored: readonly { declaration: VariableDeclaration; size: number }[]) => {
    const most = Math.max(...scored.map(({ size }) => size));
    return scored.filter(({ size }) => size === most).map(({ declaration }) => declaration);
  };
  const accounted = states.flatMap(({ declaration, candidates }) => {
    const own = candidates.map((state) => parts(state).map(({ id }) => id));
    const fits = own.filter((ids) => ids.length < outcomeParts.size && ids.every((id) => outcomeParts.has(id)));
    return fits.length ? [{ declaration, size: Math.max(...fits.map((ids) => ids.length)) }] : [];
  });
  if (accounted.length) {
    return mostSpecific(accounted);
  }
  // Last, a state that is a union, which the checker has an intersection with a row distributed over: each branch of the state
  // is a branch of the outcome with the same types more, none of them in a branch of the state, and no branch is left out or
  // is of no branch of the state. As for any other, the state that accounts for most of the types of the outcome is the one, which
  // for a union is the count of them over all of its branches.
  const members = (type: Type) =>
    (type.flags & TypeFlags.Union ? (type as UnionType).getTypes() : [type]).map(
      (member) => new Set(parts(member).map(({ id }) => id)),
    );
  const key = (ids: Iterable<number>) => [...ids].sort((a, b) => a - b).join(",");
  const given = members(outcome);
  const givenKeys = new Set(given.map(key));
  const distributes = (state: Type) => {
    if (!(state.flags & TypeFlags.Union) || !(outcome.flags & TypeFlags.Union)) {
      return false;
    }
    const branches = members(state);
    if (branches.length !== given.length || givenKeys.size !== given.length) {
      return false;
    }
    // What the outcome has more than a branch of the state, in its first member, is what each branch has more.
    return branches.some((own) => {
      const first = given[0]!;
      const extra = [...first].filter((id) => !own.has(id));
      if (!extra.length || ![...own].every((id) => first.has(id))) {
        return false;
      }
      const matched = new Set<string>();
      return branches.every((branch) => {
        const wanted = key([...branch, ...extra]);
        if (extra.some((id) => branch.has(id)) || !givenKeys.has(wanted) || matched.has(wanted)) {
          return false;
        }
        matched.add(wanted);
        return true;
      });
    });
  };
  const distributed = states.flatMap(({ declaration, candidates }) => {
    const fits = candidates.filter(distributes);
    const sizes = fits.map((state) => members(state).reduce((count, branch) => count + branch.size, 0));
    return fits.length ? [{ declaration, size: Math.max(...sizes) }] : [];
  });
  return distributed.length ? mostSpecific(distributed) : [];
}

/** Read one branch of an awaited Outcome, preserving the complete type of the successful value. */
function outcomeTypes(project: Project, type: Type, branch: "value" | "error", seen = new Set<number>()): Type[] {
  if (seen.has(type.id)) {
    return [];
  }
  seen.add(type.id);
  const { checker } = project;
  if (type.isUnionType()) {
    return type.getTypes().flatMap((member) => outcomeTypes(project, member, branch, seen));
  }
  if (type.isTypeReference() && ["Promise", "PromiseLike"].includes(type.getSymbol()?.name ?? "")) {
    const [resolved] = checker.getTypeArguments(type);
    return resolved ? outcomeTypes(project, resolved, branch, seen) : [];
  }
  const failed = checker.getPropertyOfType(type, "isError");
  const flag = failed && checker.getTypeOfSymbol(failed);
  if (!flag?.isBooleanLiteralType() || flag.value !== (branch === "error")) {
    return [];
  }
  const property = checker.getPropertyOfType(type, branch);
  const result = property && checker.getTypeOfSymbol(property);
  return result ? [result] : [];
}

/** The caller receives SuccessOf<Awaited<O>> from Exposure<I, R, G, O>: the label of that type, and the fields that it has. */
export function exposureOutput(project: Project, call: Node): { value: string; fields?: Field[] } | undefined {
  const result = flowArgument(project, call, "Exposure", 3);
  if (!result) {
    return undefined;
  }
  const outputs = new Map(
    outcomeTypes(project, result, "value")
      .filter((type) => !(type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never | TypeFlags.TypeParameter)))
      .map((type) => [outputLabel(project, type), type]),
  );
  if (!outputs.size) {
    return undefined;
  }
  const fields = outputFields(project, [...outputs.values()]);
  return { value: [...outputs.keys()].join(" | "), ...(fields ? { fields } : {}) };
}

const streamTypes = new Set(["AsyncIterable", "AsyncIterableIterator", "AsyncGenerator", "ReadableStream"]);

/** The members of a union in the order that they are read: what says that there is no value comes last. */
const alternatives = (type: UnionType) => {
  const nullable = (member: Type) => Number(Boolean(member.flags & (TypeFlags.Null | TypeFlags.Undefined)));
  return type.getTypes().toSorted((a, b) => nullable(a) - nullable(b));
};

/** What a list or a stream is of, and which of the two it is. */
function containerOf({ checker }: Project, type: Type) {
  if (!type.isTypeReference()) {
    return undefined;
  }
  const name = checker.isArrayType(type)
    ? "Array"
    : streamTypes.has(type.getSymbol()?.name ?? "")
      ? "Stream"
      : undefined;
  const item = name && checker.getTypeArguments(type)[0];
  return item && { name, item };
}

function outputLabel(project: Project, type: Type, text = typeText, parents: number[] = []): string {
  if (type.isUnionType() && !type.getAliasSymbol()) {
    const parts = alternatives(type);
    if (parts.some((member) => member.isTypeReference())) {
      return parts.map((member) => outputLabel(project, member, text, parents)).join(" | ");
    }
  }
  const container = parents.includes(type.id) ? undefined : containerOf(project, type);
  return container
    ? `${container.name}[${outputLabel(project, container.item, text, [...parents, type.id])}]`
    : text(project, type);
}

/**
 * The fields of an object that is data. One that has a method (a `Date`, a `Map`) is a value of its own, and a field that a symbol names,
 * such as the brand of a type, is not one that a caller reads.
 */
function dataFields({ checker }: Project, type: Type): readonly Symbol[] {
  const parts = type.isIntersectionType() ? type.getTypes() : [type];
  if (!parts.every((part) => part.isObjectType())) {
    return [];
  }
  const properties = checker.getPropertiesOfType(type);
  return properties.some(({ flags }) => flags & SymbolFlags.Method)
    ? []
    : properties.filter(({ escapedName }) => !escapedName.startsWith("__@"));
}

/** Whether a type has no name to be called by, so that its text is its fields. */
const isUnnamed = (type: Type) => {
  const symbol = declaredBy(type);
  return (
    (type.isObjectType() || type.isIntersectionType()) &&
    (!symbol || !!(symbol.flags & (SymbolFlags.TypeLiteral | SymbolFlags.ObjectLiteral)))
  );
};

/**
 * The fields that a caller reads of an output, under the name of the type that has them: those of the item of a list or a stream, and
 * those of each member of a union. Only one level is listed: the type of a field is told by its name.
 */
function outputFields(project: Project, outputs: readonly Type[]): Field[] | undefined {
  const { checker } = project;
  const fields: Field[] = [];
  const heading = (type: Type) =>
    outputLabel(project, type, (_, part) => (isUnnamed(part) ? "{…}" : typeText(project, part)));
  const visitEach = (types: readonly Type[], parents: number[]) => {
    for (const [index, type] of types.entries()) {
      const first = fields.length;
      visit(type, false, parents);
      if (index && fields[first]) {
        fields[first].alternative = true;
      }
    }
  };
  const visit = (type: Type, headed: boolean, parents: number[]): void => {
    if (parents.includes(type.id)) {
      return;
    }
    const within = [...parents, type.id];
    const container = containerOf(project, type);
    const properties = container || type.isUnionType() ? [] : dataFields(project, type);
    const named = type.isUnionType() ? !!type.getAliasSymbol() : !(properties.length && isUnnamed(type));
    if (!headed && named) {
      fields.push({ name: "", type: heading(type) });
    }
    if (type.isUnionType()) {
      return visitEach(alternatives(type), within);
    }
    if (container) {
      return visit(container.item, true, within);
    }
    const types = checker.getTypeOfSymbol(properties);
    for (const [index, property] of properties.entries()) {
      const optional = property.flags & SymbolFlags.Optional;
      const fieldType = types[index];
      const label = fieldType ? outputLabel(project, fieldType) : "unknown";
      fields.push({
        name: property.name + (optional ? "?" : ""),
        // The mark of an optional field says that it can be undefined.
        type: optional ? label.replace(/ \| undefined(?= \| null$|$)/, "") : label,
      });
    }
  };
  visitEach(outputs, []);
  return fields.some(({ name }) => name) ? fields : undefined;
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
  const resolved = symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol;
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
          const definitions = found.get(type.text) ?? [];
          definitions.push(declaration);
          found.set(type.text, definitions);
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
  const symbol =
    isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? shorthandValue(project, node.parent)
      : symbolAt(project, node);
  const declaration = declarationsOf(
    symbol && symbol.flags & SymbolFlags.Alias ? aliasTarget(project, symbol) : symbol,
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

/** Flatten inline object fields while retaining named parts of an intersection and optional properties. */
export function inputFields(input: TypeNode): Field[] | undefined {
  const fields: Field[] = [];
  function visit(type: TypeNode, name: string) {
    if (isParenthesizedTypeNode(type)) {
      return visit(type.type, name);
    }
    if (
      isTypeReferenceNode(type) &&
      isIdentifier(type.typeName) &&
      type.typeName.text === "Readonly" &&
      type.typeArguments?.length === 1
    ) {
      return visit(type.typeArguments[0]!, name);
    }
    if (isUnionTypeNode(type)) {
      // Only expand structural alternatives. Literal unions stay in one value cell.
      const start = fields.length;
      for (const part of type.types) {
        const first = fields.length;
        visit(part, name);
        if (first > start && fields[first]) {
          fields[first].alternative = true;
        }
      }
      if (fields.slice(start).some((field) => field.name !== name)) {
        return;
      }
      fields.length = start;
    }
    if (isIntersectionTypeNode(type)) {
      for (const part of type.types) {
        visit(part, name);
      }
      return;
    }
    if (isTypeLiteralNode(type)) {
      const members = [...type.members];
      if (members.length && members.every(isPropertySignatureDeclaration)) {
        for (const field of members) {
          const key = (name ? name + "." : "") + field.name.getText() + (field.postfixToken ? "?" : "");
          if (field.type) {
            visit(field.type, key);
          } else {
            fields.push({ name: key, type: "unknown" });
          }
        }
        return;
      }
    }
    fields.push({
      name,
      type: type
        .getText()
        .replace(/\s+/g, " ")
        .replace(/^\|\s*/, ""),
    });
  }
  visit(input, "");
  return fields.some((field) => field.name) ? fields : undefined;
}

/** The text of a type on one line, as the checker writes it. */
const typeText = (project: Project, type: Type) => project.checker.typeToString(type).replace(/\s+/g, " ");

/**
 * The input and the output of the function that a `reader<F>()` or a `writer<F>()` declares as its contract, from the type
 * that `F` resolves to: its parameters (`name: Type`, in order) and the type that it returns. A contract that is not a
 * function with one signature (a type parameter, an overloaded function) has none, and a function without parameters has
 * no input.
 */
export function functionContract(project: Project, typeArgument: Node): { input?: string; output?: string } {
  const { checker } = project;
  const type = checker.getTypeFromTypeNode(typeArgument as TypeNode);
  const signatures = type ? checker.getSignaturesOfType(type, SignatureKind.Call) : [];
  const [signature] = signatures;
  if (signatures.length !== 1 || !signature) {
    return {};
  }
  const parameters = signature.getParameters();
  const types = checker.getTypeOfSymbol(parameters);
  const output = checker.getReturnTypeOfSignature(signature);
  return {
    ...(parameters.length && types.every((resolved) => resolved !== undefined)
      ? {
          input: parameters
            .map(
              (parameter, index) =>
                `${signature.hasRestParameter && index === parameters.length - 1 ? "..." : ""}${parameter.name}: ${typeText(project, types[index]!)}`,
            )
            .join(", "),
        }
      : {}),
    ...(output ? { output: typeText(project, output) } : {}),
  };
}

/**
 * What the invariants of a `model()` are, from the type of the value that declares them: a standard schema (it has
 * `~standard`) or a function. A value that is neither says nothing.
 */
export function invariantsKind(project: Project, value: Node): "schema" | "function" | undefined {
  const { checker } = project;
  const type = checker.getTypeAtLocation(value);
  if (!type) {
    return undefined;
  }
  if (checker.getPropertyOfType(type, "~standard")) {
    return "schema";
  }
  return checker.getSignaturesOfType(type, SignatureKind.Call).length ? "function" : undefined;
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

/** The types of the errors that the function of a `run` can fail with, as the type of its result says. */
export function failureTypes(project: Project, run: Node): Set<string> {
  return new Set(
    returnedBy(project, run)
      .returned.flatMap((result) => outcomeTypes(project, result, "error"))
      .flatMap(members)
      .flatMap((error) => literalsOf(project, error, "type")),
  );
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
    .flatMap((result) => outcomeTypes(project, result, "error"))
    .flatMap(members)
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
