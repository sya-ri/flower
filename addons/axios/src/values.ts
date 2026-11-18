import ts from "typescript";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";
import { platformReference } from "@flower-code-analysis/fetch/request";

/**
 * A captured primitive or literal object with an optional unresolved alternative.
 */
interface Value {
  /**
   * Objects preserve only statically named properties.
   */
  data: string | number | boolean | null | Map<string, Value | undefined>;
  /**
   * The value is attainable along a statically visible branch with an opaque alternative.
   */
  conditional?: boolean;
}

/**
 * Each source call has its own lexical bindings. Opaque arguments remain opaque even with defaults.
 */
type Bindings = Map<ts.Declaration, Value | undefined>;

/**
 * Dependencies are read from source; only a small set of deterministic expressions is interpreted.
 */
export function stringValue(context: TypeScriptContext, input: ts.Expression | undefined) {
  return evaluateString(context, input);
}

/**
 * Evaluate an address once per captured conditional choice, bounded independently of source size.
 */
export function stringAddresses(context: TypeScriptContext, input: ts.Expression | undefined) {
  const pending = [new Map<ts.ConditionalExpression, boolean>()];
  const texts = new Set<string>();
  let conditional = false;
  for (let step = 0; step < 15 && pending.length; step++) {
    const choices = pending.pop()!;
    let split: ts.ConditionalExpression | undefined;
    const visited = evaluateString(context, input, choices, (node) => {
      split ??= node;
    });
    if (split) {
      pending.push(new Map([...choices, [split, false]]), new Map([...choices, [split, true]]));
    } else if (visited) {
      texts.add(visited.text);
      conditional ||= visited.conditional;
    } else conditional = true;
  }
  const fallback = texts.size > 1 ? stringValue(context, input) : undefined;
  return texts.size
    ? {
        texts: [...texts],
        conditional: conditional || pending.length > 0 || !!fallback?.conditional,
      }
    : undefined;
}

/**
 * Interpret static expressions without executing any application or dependency code.
 */
function evaluateString(
  context: TypeScriptContext,
  input: ts.Expression | undefined,
  choices?: ReadonlyMap<ts.ConditionalExpression, boolean>,
  onSplit?: (node: ts.ConditionalExpression) => void,
) {
  let budget = 2048;
  const active = new Set<ts.Node>();

  /**
   * Recognize a branch that can only append query or fragment data, regardless of interpolation values.
   */
  function queryOnly(expression: ts.Expression, depth = 0): boolean {
    if (depth > 8) return false;
    if (ts.isStringLiteralLike(expression))
      return expression.text === "" || /^[?#]/.test(expression.text);
    if (ts.isTemplateExpression(expression)) return /^[?#]/.test(expression.head.text);
    if (ts.isParenthesizedExpression(expression))
      return queryOnly(expression.expression, depth + 1);
    if (ts.isIdentifier(expression)) {
      const declaration = context.binding(expression);
      return (
        !!declaration &&
        ts.isVariableDeclaration(declaration) &&
        !!declaration.initializer &&
        (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
        queryOnly(declaration.initializer, depth + 1)
      );
    }
    return (
      ts.isConditionalExpression(expression) &&
      queryOnly(expression.whenTrue, depth + 1) &&
      queryOnly(expression.whenFalse, depth + 1)
    );
  }

  /**
   * Interpret simple string builders with literal values and bounded local control flow.
   */
  function evaluate(node: ts.Expression | undefined, bindings: Bindings): Value | undefined {
    if (!node || active.has(node) || --budget < 0) return;
    active.add(node);
    try {
      if (ts.isStringLiteralLike(node)) return { data: node.text };
      if (ts.isNumericLiteral(node)) return { data: Number(node.text) };
      if (node.kind === ts.SyntaxKind.NullKeyword) return { data: null };
      if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
        return { data: node.kind === ts.SyntaxKind.TrueKeyword };
      if (
        ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isNonNullExpression(node)
      )
        return evaluate(node.expression, bindings);
      if (ts.isIdentifier(node)) {
        const declaration = context.binding(node);
        if (declaration && bindings.has(declaration)) return bindings.get(declaration);
        if (
          declaration &&
          ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) &&
          declaration.parent.flags & ts.NodeFlags.Const
        )
          return evaluate(declaration.initializer, bindings);
        return;
      }
      if (ts.isObjectLiteralExpression(node)) {
        const properties = new Map<string, Value | undefined>();
        for (const property of node.properties) {
          if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property))
            return;
          const name = property.name;
          if (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name) && !ts.isNumericLiteral(name))
            return;
          if (name.text === "__proto__") return;
          properties.set(
            name.text,
            evaluate(ts.isPropertyAssignment(property) ? property.initializer : name, bindings),
          );
        }
        return { data: properties };
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const object = evaluate(node.expression, bindings);
        const key: Value | undefined = ts.isPropertyAccessExpression(node)
          ? { data: node.name.text }
          : evaluate(node.argumentExpression, bindings);
        if (
          !(object?.data instanceof Map) ||
          !key ||
          (typeof key.data !== "string" && typeof key.data !== "number")
        )
          return;
        const member = object.data.get(String(key.data));
        return (
          member && {
            ...member,
            conditional: object.conditional || key.conditional || member.conditional,
          }
        );
      }
      if (ts.isTemplateExpression(node)) {
        let data = node.head.text;
        let conditional = false;
        for (const [index, span] of node.templateSpans.entries()) {
          if (
            index === node.templateSpans.length - 1 &&
            span.literal.text === "" &&
            queryOnly(span.expression)
          )
            continue;
          const part = evaluate(span.expression, bindings);
          data +=
            (part && !(part.data instanceof Map) ? String(part.data) : "{param}") +
            span.literal.text;
          conditional ||= !!part?.conditional;
        }
        return { data, conditional };
      }
      if (ts.isConditionalExpression(node)) {
        const condition = evaluate(node.condition, bindings);
        if (condition && !condition.conditional)
          return evaluate(condition.data ? node.whenTrue : node.whenFalse, bindings);
        if (choices) {
          const choice = choices.get(node);
          if (choice === undefined) onSplit?.(node);
          return evaluate(choice === false ? node.whenFalse : node.whenTrue, bindings);
        }
        const left = evaluate(node.whenTrue, bindings);
        const right = evaluate(node.whenFalse, bindings);
        if (left && right)
          return left.data === right.data
            ? { ...left, conditional: left.conditional || right.conditional }
            : undefined;
        const known = left ?? right;
        return known && { ...known, conditional: true };
      }
      if (ts.isBinaryExpression(node)) {
        const left = evaluate(node.left, bindings);
        const operator = node.operatorToken.kind;
        if (
          operator === ts.SyntaxKind.BarBarToken ||
          operator === ts.SyntaxKind.QuestionQuestionToken
        ) {
          if (left && (operator === ts.SyntaxKind.BarBarToken ? left.data : left.data !== null))
            return left;
          const fallback = evaluate(node.right, bindings);
          return (
            fallback && {
              ...fallback,
              conditional: !left || left.conditional || fallback.conditional,
            }
          );
        }
        if (operator === ts.SyntaxKind.PlusToken)
          return concatenate(left, evaluate(node.right, bindings));
      }
      if (ts.isCallExpression(node)) {
        const declaration = context.binding(node.expression);
        const target =
          declaration && ts.isVariableDeclaration(declaration)
            ? declaration.initializer
            : declaration;
        if (
          !target ||
          !(
            ts.isFunctionDeclaration(target) ||
            ts.isArrowFunction(target) ||
            ts.isFunctionExpression(target)
          ) ||
          !target.body ||
          target.asteriskToken ||
          target.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
          !context.files.includes(target.getSourceFile()) ||
          node.arguments.some(ts.isSpreadElement)
        )
          return;
        const scoped = new Map(bindings);
        for (const [index, parameter] of target.parameters.entries()) {
          if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken) return;
          const argument = node.arguments[index];
          scoped.set(
            parameter,
            argument && !platformReference(context, argument, "undefined")
              ? evaluate(argument, bindings)
              : evaluate(parameter.initializer, scoped),
          );
        }
        if (!ts.isBlock(target.body)) return evaluate(target.body, scoped);
        const statements = target.body.statements;
        const last = statements.at(-1);
        if (!last || !ts.isReturnStatement(last)) return;
        for (const statement of statements.slice(0, -1)) if (!apply(statement, scoped)) return;
        return evaluate(last.expression, scoped);
      }
    } finally {
      active.delete(node);
    }
  }

  /**
   * String concatenation and numeric addition retain uncertainty from either operand.
   */
  function concatenate(left: Value | undefined, right: Value | undefined): Value | undefined {
    if (!left || !right || left.data instanceof Map || right.data instanceof Map) return;
    const data =
      typeof left.data === "string" || typeof right.data === "string"
        ? String(left.data) + String(right.data)
        : Number(left.data) + Number(right.data);
    return { data, conditional: left.conditional || right.conditional };
  }

  /**
   * Local declarations, literal Object.keys loops and local string appends cover ordinary URL builders.
   */
  function apply(statement: ts.Statement, bindings: Bindings): boolean {
    if (--budget < 0) return false;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) return false;
        bindings.set(declaration, evaluate(declaration.initializer, bindings));
      }
      return true;
    }
    if (ts.isBlock(statement)) return statement.statements.every((child) => apply(child, bindings));
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
      ts.isIdentifier(statement.expression.left)
    ) {
      const declaration = context.binding(statement.expression.left);
      if (!declaration || !bindings.has(declaration)) return false;
      bindings.set(
        declaration,
        concatenate(bindings.get(declaration), evaluate(statement.expression.right, bindings)),
      );
      return true;
    }
    if (
      ts.isForOfStatement(statement) &&
      !statement.awaitModifier &&
      ts.isVariableDeclarationList(statement.initializer) &&
      statement.initializer.declarations.length === 1 &&
      ts.isCallExpression(statement.expression) &&
      statement.expression.arguments.length === 1 &&
      ts.isPropertyAccessExpression(statement.expression.expression) &&
      statement.expression.expression.name.text === "keys" &&
      platformReference(context, statement.expression.expression.expression, "Object")
    ) {
      const value = evaluate(statement.expression.arguments[0], bindings);
      const declaration = statement.initializer.declarations[0];
      if (
        !value ||
        value.conditional ||
        !(value.data instanceof Map) ||
        value.data.size > 16 ||
        !ts.isIdentifier(declaration.name)
      )
        return false;
      for (const key of Object.keys(Object.fromEntries(value.data))) {
        bindings.set(declaration, { data: key });
        if (!apply(statement.statement, bindings)) return false;
      }
      return true;
    }
    return false;
  }

  const result = evaluate(input, new Map());
  return typeof result?.data === "string"
    ? { text: result.data, conditional: !!result.conditional }
    : undefined;
}
