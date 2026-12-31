import {
  isBinaryExpression,
  isCallExpression,
  isDeleteExpression,
  isForInStatement,
  isForOfStatement,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  isArrayLiteralExpression,
  isBigIntLiteral,
  isTemplateExpression,
  isVoidExpression,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isSpreadElement,
  isParenthesizedExpression,
  isAsExpression,
  isTypeAssertion,
  isNonNullExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isIdentifier,
  isBlock,
  isReturnStatement,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isComputedPropertyName,
  isPropertyAccessExpression,
  isElementAccessExpression,
  NodeFlags,
  SyntaxKind,
} from "typescript/unstable/ast";
import type {
  CallExpression,
  Node,
  SourceFile,
  VariableDeclaration,
  VariableDeclarationList,
} from "typescript/unstable/ast";

/**
 * The call that an expression is when it is written as a `require` of something. Its name may be one that the program declares, so
 * whether it is the loader of the module system is for the caller to see.
 */
export function requireCall(input: Node): CallExpression | undefined {
  const node = unwrapExpression(input);
  if (!isCallExpression(node) || !node.arguments[0]) {
    return undefined;
  }
  const callee = unwrapExpression(node.expression);
  return isIdentifier(callee) && callee.text === "require" ? node : undefined;
}

/**
 * Whether a file is written as a module: it has an `import`, an `export` or `import.meta`, or JSX that compiles to an import.
 * The compiler also takes a file for a module by its name or by a setting, and then it names no syntax of it.
 */
export const hasModuleSyntax = (file: SourceFile) => typeof file.externalModuleIndicator === "object";

/** The declaration kind and qualified name, from the module down. */
export function qualifiedDeclaration(node: Node): string[] {
  const segments: string[] = [];
  for (
    let current: Node | undefined = node;
    current && current.kind !== SyntaxKind.SourceFile;
    current = current.parent
  ) {
    const name = (current as Node & { name?: Node }).name;
    if (name && (isIdentifier(name) || isStringLiteral(name))) {
      segments.unshift(name.text);
    }
  }
  return [SyntaxKind[node.kind]!, ...segments];
}

/** The statement that declares a variable, when it declares only that variable. */
export function singleVariableStatement(declaration: Node | undefined) {
  if (!declaration || !isVariableDeclaration(declaration)) {
    return undefined;
  }
  const list = declaration.parent;
  return isVariableDeclarationList(list) && list.declarations.length === 1 && isVariableStatement(list.parent)
    ? list.parent
    : undefined;
}

/** The expression in the parentheses and the type assertions, which add nothing at runtime. */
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

/** Whether a declaration is a variable that is bound once, for good. */
export function isConst(
  declaration: Node | undefined,
): declaration is VariableDeclaration & { readonly parent: VariableDeclarationList } {
  return (
    !!declaration &&
    isVariableDeclaration(declaration) &&
    isVariableDeclarationList(declaration.parent) &&
    !!(declaration.parent.flags & NodeFlags.Const)
  );
}

/** A string whose value is known without evaluating a module. */
export function staticString(node: Node | undefined): string | undefined {
  return node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

/** A value that is no object. */
export type Constant = string | number | bigint | boolean | null | undefined;

/**
 * The value of an expression that is a constant as it is written: a literal, or what an operator makes of constants. `read` says what an
 * operand is, which may be a name.
 */
export function constant(
  input: Node,
  read: (operand: Node) => { value: Constant } | undefined = (operand) => constant(operand),
): { value: Constant } | undefined {
  const node = unwrapExpression(input);
  const text = staticString(node);
  if (text !== undefined) {
    return { value: text };
  }
  if (isNumericLiteral(node)) {
    return { value: Number(node.text) };
  }
  if (isBigIntLiteral(node)) {
    return { value: BigInt(node.text.replace(/n$/, "")) };
  }
  if (node.kind === SyntaxKind.TrueKeyword || node.kind === SyntaxKind.FalseKeyword) {
    return { value: node.kind === SyntaxKind.TrueKeyword };
  }
  if (node.kind === SyntaxKind.NullKeyword) {
    return { value: null };
  }
  if (isVoidExpression(node)) {
    return { value: undefined };
  }
  if (isPrefixUnaryExpression(node)) {
    const operand = read(node.operand);
    if (operand && node.operator === SyntaxKind.ExclamationToken) {
      return { value: !operand.value };
    }
    if (operand && node.operator === SyntaxKind.MinusToken && typeof operand.value === "bigint") {
      return { value: -operand.value };
    }
    if (typeof operand?.value !== "number") {
      return undefined;
    }
    return node.operator === SyntaxKind.MinusToken
      ? { value: -operand.value }
      : node.operator === SyntaxKind.PlusToken
        ? operand
        : node.operator === SyntaxKind.TildeToken
          ? { value: ~operand.value }
          : undefined;
  }
  if (isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = read(span.expression);
      if (!part) {
        return undefined;
      }
      text += String(part.value) + span.literal.text;
    }
    return { value: text };
  }
  if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
    const left = read(node.left);
    return left && (left.value ?? undefined) === undefined ? read(node.right) : left;
  }
  return undefined;
}

/** The key that an expression is, where the source says it: a string, or a number, whose text the compiler has as a key has it. */
export function literalKey(input: Node | undefined): string | undefined {
  const node = input && unwrapExpression(input);
  return node && isNumericLiteral(node) ? node.text : staticString(node);
}

/** The key that a property is declared or destructured by. `keyOf` reads a key that is an expression. */
export function nameKey(name: Node, keyOf: (key: Node) => string | undefined = literalKey): string | undefined {
  return isIdentifier(name) ? name.text : keyOf(isComputedPropertyName(name) ? name.expression : name);
}

/** The key that a member is read or written by, or nothing for what is no member. `keyOf` reads a key that is an expression. */
export function memberKey(node: Node, keyOf: (key: Node) => string | undefined = literalKey): string | undefined {
  return isPropertyAccessExpression(node)
    ? node.name.text
    : isElementAccessExpression(node)
      ? keyOf(node.argumentExpression)
      : undefined;
}

/** A colon property named "__proto__" sets the prototype instead of defining an own property. */
export function isPrototypeSetter(node: Node): boolean {
  return (
    isPropertyAssignment(node) &&
    (isIdentifier(node.name) || isStringLiteral(node.name)) &&
    node.name.text === "__proto__"
  );
}

export function singleReturn(body: Node | undefined): Node | undefined {
  if (!body || !isBlock(body) || body.statements.length !== 1) {
    return undefined;
  }
  const statement = body.statements[0];
  return statement && isReturnStatement(statement) ? statement.expression : undefined;
}

/** Assignment target, including loop assignments and destructuring. */
export function writeTarget(node: Node): Node | undefined {
  if (
    isBinaryExpression(node) &&
    node.operatorToken.kind >= SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= SyntaxKind.LastAssignment
  ) {
    return node.left;
  }
  if ((isForOfStatement(node) || isForInStatement(node)) && !isVariableDeclarationList(node.initializer)) {
    return node.initializer;
  }
  if (isDeleteExpression(node)) {
    return node.expression;
  }
  if (
    (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) &&
    (node.operator === SyntaxKind.PlusPlusToken || node.operator === SyntaxKind.MinusMinusToken)
  ) {
    return node.operand;
  }
  return undefined;
}

/** Visit only assignable positions, excluding computed keys and default value expressions. */
export function forEachWriteTarget(node: Node, visit: (target: Node) => void): void {
  node = unwrapExpression(node);
  if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
    forEachWriteTarget(node.left, visit);
  } else if (isArrayLiteralExpression(node)) {
    for (const element of node.elements) {
      forEachWriteTarget(element, visit);
    }
  } else if (isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (isPropertyAssignment(property)) {
        forEachWriteTarget(property.initializer, visit);
      } else if (isShorthandPropertyAssignment(property)) {
        visit(property);
      } else if (isSpreadAssignment(property)) {
        forEachWriteTarget(property.expression, visit);
      }
    }
  } else if (isSpreadElement(node)) {
    forEachWriteTarget(node.expression, visit);
  } else {
    visit(node);
  }
}

export function declarationIdentity(segments: readonly string[]): string {
  return JSON.stringify(segments);
}

/** The names of a declaration's identity, without the leading segment that orders it among declarations of its name. */
export function declarationNames(identity: string): string[] {
  return (JSON.parse(identity) as string[]).slice(1);
}
