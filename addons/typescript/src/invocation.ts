import ts from "typescript";
import type { Invocation, InvocationCondition, SourceLocation } from "flower-code-analysis";
import { factoryReturns } from "./rules.ts";

/**
 * Long guards keep a readable prefix; the span still locates the whole expression.
 */
const conditionLength = 160;

/**
 * A guard keeps only its first references, which name the flags and predicates it tests.
 */
const referenceLimit = 12;

/**
 * Assignments followed back from a guard's references to the values they hold.
 */
const sourceDepth = 2;

/**
 * Values a reference may hold, such as a local initializer, a selector's result, or a prop passed by
 * a caller; absent when the analyzer cannot tell.
 */
export type ValueOrigins = (node: ts.Expression) => readonly ts.Node[] | undefined;

/**
 * Whether a test always holds or always fails, as compiler literal types can prove; absent when the
 * outcome depends on runtime values.
 */
export type ConstantTest = (node: ts.Expression) => boolean | undefined;

/**
 * The argument that chooses whether a call uses one member of an object it receives, as
 * `pick(useMock)({ mock: a(), real: b() })` does with a helper returning `flag ? input.mock :
 * input.real`; absent when the call uses the member unconditionally or the analyzer cannot tell.
 */
export type MemberSelection = (
  object: ts.ObjectLiteralExpression,
  member: string,
) => SelectedMember | undefined;

/**
 * The call-site argument choosing a member, and the branch of the helper's test that returns it.
 */
export interface SelectedMember {
  /** Argument the helper tests. */
  test: ts.Expression;
  /** Branch of the test whose result is the member. */
  branch: "then" | "else";
}

/**
 * Recorded text of a guard.
 */
interface ConditionText {
  /** Text on one line, ending with an ellipsis when shortened. */
  text: string;
  /** The source text was longer than the recorded text. */
  truncated: boolean;
}

/**
 * Source text of a guard on one line, shortened to a readable prefix.
 */
function conditionText(node: ts.Node): ConditionText {
  const text = node.getText().replace(/\s+/g, " ").trim();
  return text.length > conditionLength
    ? { text: `${text.slice(0, conditionLength - 1)}…`, truncated: true }
    : { text, truncated: false };
}

/**
 * Outermost access chains a guard reads, such as `flags[Key.Name]`, `isEnabled`, or
 * `options.mode`, along with the keys they are indexed with.
 */
function referenceNodes(nodes: readonly ts.Node[]): ts.Expression[] {
  const found: ts.Expression[] = [];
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
          (ts.isElementAccessExpression(parent) && parent.expression === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node))
      ) &&
      !(ts.isIdentifier(node) && node.text === "undefined")
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  for (const node of nodes) visit(node);
  return found;
}

/**
 * Texts of references written as in the source, without duplicates.
 */
function texts(nodes: readonly ts.Node[], exclude: ReadonlySet<string> = new Set()): string[] {
  const result = new Set<string>();
  for (const node of nodes) {
    const { text } = conditionText(node);
    if (!exclude.has(text)) result.add(text);
  }
  return [...result].slice(0, referenceLimit);
}

/**
 * References of the values a guard's references hold, followed back a few assignments, such as
 * the flag a selector reads for a prop the guard tests, or the expressions a predicate returns.
 */
function sourceReferences(references: readonly ts.Expression[], origins: ValueOrigins) {
  const found: ts.Expression[] = [];
  const seen = new Set<ts.Node>(references);
  const followed = new Set<ts.Node>();
  let current = references;
  for (let depth = 0; depth < sourceDepth && current.length; depth++) {
    const next: ts.Expression[] = [];
    for (const reference of current) {
      const values = origins(reference) ?? [];
      for (const value of values) {
        // A predicate's references are those of what it returns.
        const expressions = ts.isFunctionLike(value)
          ? factoryReturns(value as ts.Declaration)
          : [value];
        for (const expression of expressions) {
          if (followed.has(expression)) continue;
          followed.add(expression);
          for (const node of referenceNodes([expression])) {
            if (seen.has(node)) continue;
            seen.add(node);
            found.push(node);
            next.push(node);
          }
        }
      }
    }
    current = next;
  }
  return found;
}

/**
 * Guards are shared by every edge below them, so each is described once.
 */
const described = new WeakMap<ts.Node, Partial<InvocationCondition>>();

/**
 * The tested expression and the values it reads, for guards that test one.
 */
function guard(
  condition: ts.Node,
  origins?: ValueOrigins,
  constant?: ConstantTest,
): Pick<
  InvocationCondition,
  "expression" | "expressionTruncated" | "references" | "sources" | "constant"
> {
  const cached = described.get(condition);
  if (cached) return cached;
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
  if (!tested.length) {
    described.set(condition, {});
    return {};
  }
  const first = conditionText(tested[0]);
  const second = ts.isCaseClause(condition) ? conditionText(tested[1]) : undefined;
  const expression = second ? `${first.text} === ${second.text}` : first.text;
  const nodes = referenceNodes(tested);
  const references = texts(nodes);
  const sources = origins ? texts(sourceReferences(nodes, origins), new Set(references)) : [];
  const fixed = constant && ts.isExpression(condition) ? constant(condition) : undefined;
  const result = {
    expression,
    ...(fixed !== undefined ? { constant: fixed } : {}),
    ...(first.truncated || second?.truncated ? { expressionTruncated: true } : {}),
    ...(references.length ? { references } : {}),
    ...(sources.length ? { sources } : {}),
  };
  described.set(condition, result);
  return result;
}

/**
 * A statement that never continues to the statement after it.
 */
function exits(statement: ts.Statement): boolean {
  if (
    ts.isReturnStatement(statement) ||
    ts.isThrowStatement(statement) ||
    ts.isContinueStatement(statement) ||
    ts.isBreakStatement(statement)
  )
    return true;
  if (ts.isBlock(statement)) {
    const last = statement.statements.at(-1);
    return !!last && exits(last);
  }
  return false;
}

/**
 * The call a passed value belongs to, when the value is an argument of it, possibly inside a
 * conditional or logical choice, such as `call(ready ? load : skip)`.
 */
function argumentOf(node: ts.Node): ts.CallExpression | ts.NewExpression | undefined {
  let value = node;
  while (
    value.parent &&
    (ts.isParenthesizedExpression(value.parent) ||
      ts.isAsExpression(value.parent) ||
      ts.isNonNullExpression(value.parent) ||
      (ts.isConditionalExpression(value.parent) && value.parent.condition !== value) ||
      (ts.isBinaryExpression(value.parent) &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
        ].includes(value.parent.operatorToken.kind)))
  )
    value = value.parent;
  const parent = value.parent;
  return parent &&
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    parent.arguments?.includes(value as ts.Expression)
    ? parent
    : undefined;
}

/**
 * How the code uses a call's result right where it is made.
 */
function completionOf(node: ts.Node): string {
  let value: ts.Node = node;
  while (
    value.parent &&
    (ts.isParenthesizedExpression(value.parent) ||
      ts.isAsExpression(value.parent) ||
      ts.isNonNullExpression(value.parent))
  )
    value = value.parent;
  const parent = value.parent;
  return parent && ts.isAwaitExpression(parent)
    ? "awaited"
    : parent &&
        (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === value))
      ? "returned"
      : parent && ts.isExpressionStatement(parent)
        ? "discarded"
        : parent
          ? "captured"
          : "unknown";
}

/**
 * The position of the `yield` an effect belongs to among its generator's yields, and the call that
 * combines several effects in that yield, such as `all([…])` or `race({…})`.
 */
function step(node: ts.Node): Invocation["step"] {
  let effect: ts.YieldExpression | undefined;
  let combined: string | undefined;
  for (
    let child: ts.Node = node, ancestor = node.parent;
    ancestor;
    child = ancestor, ancestor = ancestor.parent
  ) {
    if (ts.isFunctionLike(ancestor)) {
      if (!effect || !("asteriskToken" in ancestor) || !ancestor.asteriskToken) return;
      const generator = ancestor;
      let index = 0;
      /**
       * Count the generator's own yields that start before this one.
       */
      const count = (child: ts.Node) => {
        if (ts.isFunctionLike(child)) return;
        if (ts.isYieldExpression(child) && child.getStart() < effect!.getStart()) index++;
        ts.forEachChild(child, count);
      };
      if (generator.body) ts.forEachChild(generator.body, count);
      return { yield: index, ...(combined ? { combined } : {}) };
    }
    // `yield all([call(a), call(b)])` runs the effects its array or object lists together.
    if (
      !effect &&
      ts.isCallExpression(ancestor) &&
      ancestor.parent &&
      ts.isYieldExpression(ancestor.parent) &&
      (ts.isArrayLiteralExpression(child) || ts.isObjectLiteralExpression(child)) &&
      ancestor.arguments.includes(child as ts.Expression)
    )
      combined = ancestor.expression.getText().replace(/\s+/g, "").slice(0, 80);
    if (!effect && ts.isYieldExpression(ancestor)) effect = ancestor;
  }
}

/**
 * Capture direct result handling and local control flow without claiming data-flow or promise
 * semantics. A value passed to a call shares that call's handling and guards, and a rendered JSX
 * element records its guards with a `rendered` completion; other occurrences have none.
 */
export function invocationEvidence(
  node: ts.Node,
  location: (node: ts.Node) => SourceLocation,
  origins?: ValueOrigins,
  selection?: MemberSelection,
  constant?: ConstantTest,
): Invocation | undefined {
  const call = ts.isCallExpression(node) || ts.isNewExpression(node) ? node : argumentOf(node);
  const rendered = ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node);
  if (!call && !rendered) return;
  const completion = call ? completionOf(call) : "rendered";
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
    } else if (
      selection &&
      ts.isPropertyAssignment(ancestor) &&
      child === ancestor.initializer &&
      ts.isObjectLiteralExpression(ancestor.parent) &&
      (ts.isIdentifier(ancestor.name) || ts.isStringLiteralLike(ancestor.name))
    ) {
      const selected = selection(ancestor.parent, ancestor.name.text);
      if (selected) {
        condition = selected.test;
        branch = selected.branch;
      }
    }
    if (condition && branch)
      conditions.push({ ...location(condition), branch, ...guard(condition, origins, constant) });
    // An earlier `if (test) return;` lets the rest of the block run only when its test fails.
    if (
      (ts.isBlock(ancestor) ||
        ts.isSourceFile(ancestor) ||
        ts.isCaseClause(ancestor) ||
        ts.isDefaultClause(ancestor)) &&
      ts.isStatement(child)
    ) {
      const statements = ancestor.statements;
      for (let index = statements.indexOf(child) - 1; index >= 0; index--) {
        const earlier = statements[index];
        if (ts.isIfStatement(earlier) && !earlier.elseStatement && exits(earlier.thenStatement))
          conditions.push({
            ...location(earlier.expression),
            branch: "after-exit",
            ...guard(earlier.expression, origins, constant),
          });
      }
    }
  }
  const order = step(call ?? node);
  return { completion, conditions: conditions.reverse(), ...(order ? { step: order } : {}) };
}
