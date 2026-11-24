import ts from "typescript";
import type { Invocation, InvocationCondition, SourceLocation } from "flower-code-analysis";

/**
 * Long guards keep a readable prefix; the span still locates the whole expression.
 */
const conditionLength = 160;

/**
 * A guard keeps only its first references, which name the flags and predicates it tests.
 */
const referenceLimit = 12;

/**
 * Source text of a guard on one line, shortened to a readable prefix.
 */
function conditionText(node: ts.Node): string {
  const text = node.getText().replace(/\s+/g, " ").trim();
  return text.length > conditionLength ? `${text.slice(0, conditionLength - 1)}…` : text;
}

/**
 * Values a guard reads, such as `flags[Key.Name]`, `isEnabled`, or `options.mode`, written as in the
 * source. Each access chain is kept whole, along with the keys it is indexed with.
 */
function conditionReferences(nodes: readonly ts.Node[]): string[] {
  const references = new Set<string>();
  /**
   * Record outermost access chains; a nested function's values are not tested by this guard.
   */
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return;
    const parent = node.parent;
    if (
      (ts.isIdentifier(node) ||
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      !(
        parent &&
        ((ts.isPropertyAccessExpression(parent) &&
          (parent.expression === node || parent.name === node)) ||
          (ts.isElementAccessExpression(parent) && parent.expression === node))
      ) &&
      !(ts.isIdentifier(node) && node.text === "undefined")
    )
      references.add(conditionText(node));
    ts.forEachChild(node, visit);
  };
  for (const node of nodes) visit(node);
  return [...references].slice(0, referenceLimit);
}

/**
 * The tested expression and the values it reads, for guards that test one.
 */
function guard(condition: ts.Node): Pick<InvocationCondition, "expression" | "references"> {
  const tested: ts.Node[] = [];
  if (ts.isCaseClause(condition))
    tested.push(condition.parent.parent.expression, condition.expression);
  else if (ts.isDefaultClause(condition)) tested.push(condition.parent.parent.expression);
  else if (ts.isForStatement(condition)) {
    if (condition.condition) tested.push(condition.condition);
  } else if (ts.isForOfStatement(condition) || ts.isForInStatement(condition))
    tested.push(condition.expression);
  else if (ts.isWhileStatement(condition) || ts.isDoStatement(condition))
    tested.push(condition.expression);
  else if (!ts.isCatchClause(condition)) tested.push(condition);
  if (!tested.length) return {};
  const expression = ts.isCaseClause(condition)
    ? `${conditionText(tested[0])} === ${conditionText(tested[1])}`
    : conditionText(tested[0]);
  const references = conditionReferences(tested);
  return { expression, ...(references.length ? { references } : {}) };
}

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
    if (condition && branch)
      conditions.push({ ...location(condition), branch, ...guard(condition) });
  }
  return { completion, conditions: conditions.reverse() };
}
