import {
  isBinaryExpression,
  isDeleteExpression,
  isForInStatement,
  isForOfStatement,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  isArrayLiteralExpression,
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
  SyntaxKind,
} from "typescript/unstable/ast";
import type { Node } from "typescript/unstable/ast";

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

/** A string whose value is known without evaluating a module. */
export function staticString(node: Node | undefined): string | undefined {
  return node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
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
  if (
    isParenthesizedExpression(node) ||
    isAsExpression(node) ||
    isTypeAssertion(node) ||
    isNonNullExpression(node) ||
    isSatisfiesExpression(node)
  ) {
    forEachWriteTarget(node.expression, visit);
  } else if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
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
