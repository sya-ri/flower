import ts from "typescript";
import type { Invocation, SourceLocation } from "flower-code-analysis";

/**
 * Capture direct result handling and local control flow without claiming data-flow or promise semantics.
 */
export function invocationEvidence(
  node: ts.CallExpression | ts.NewExpression,
  location: (node: ts.Node) => SourceLocation,
): Invocation {
  let value: ts.Node = node;
  while (
    value.parent &&
    (ts.isParenthesizedExpression(value.parent) ||
      ts.isAsExpression(value.parent) ||
      ts.isNonNullExpression(value.parent))
  )
    value = value.parent;
  const parent = value.parent;
  const completion =
    parent && ts.isAwaitExpression(parent)
      ? "awaited"
      : parent &&
          (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === value))
        ? "returned"
        : parent && ts.isExpressionStatement(parent)
          ? "discarded"
          : parent
            ? "captured"
            : "unknown";
  const conditions: Invocation["conditions"] = [];
  for (
    let child: ts.Node = node, ancestor = node.parent;
    ancestor && !ts.isFunctionLike(ancestor);
    child = ancestor, ancestor = ancestor.parent
  ) {
    let branch: string | undefined;
    let condition: ts.Node | undefined;
    if (ts.isIfStatement(ancestor) || ts.isConditionalExpression(ancestor)) {
      condition = ts.isIfStatement(ancestor) ? ancestor.expression : ancestor.condition;
      const yes = ts.isIfStatement(ancestor) ? ancestor.thenStatement : ancestor.whenTrue;
      const no = ts.isIfStatement(ancestor) ? ancestor.elseStatement : ancestor.whenFalse;
      branch = child === yes ? "then" : child === no ? "else" : undefined;
    } else if (
      ts.isBinaryExpression(ancestor) &&
      child === ancestor.right &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(ancestor.operatorToken.kind)
    ) {
      condition = ancestor.left;
      branch = `short-circuit-${ancestor.operatorToken.getText()}`;
    } else if (
      (ts.isForStatement(ancestor) ||
        ts.isForOfStatement(ancestor) ||
        ts.isForInStatement(ancestor) ||
        ts.isWhileStatement(ancestor) ||
        ts.isDoStatement(ancestor)) &&
      child === ancestor.statement
    ) {
      condition = ancestor;
      branch = "loop";
    } else if (ts.isCaseClause(ancestor) || ts.isDefaultClause(ancestor)) {
      condition = ancestor;
      branch = ts.isCaseClause(ancestor) ? "case" : "default";
    } else if (ts.isCatchClause(ancestor)) {
      condition = ancestor;
      branch = "catch";
    }
    if (condition && branch) conditions.push({ ...location(condition), branch });
  }
  return { completion, conditions: conditions.reverse() };
}
