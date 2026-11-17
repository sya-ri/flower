import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";

/**
 * Standard declaration identity excludes local methods that happen to share platform API names.
 */
function standard(c: TypeScriptContext, node: ts.Node): boolean {
  const declaration = c.declaration(node);
  if (!declaration || c.files.includes(declaration.getSourceFile())) return false;
  return (
    c.declarationProvider(declaration)?.standard === true ||
    /[\\/]lib\.[a-z0-9.]+\.d\.ts$/.test(declaration.getSourceFile().fileName)
  );
}

/**
 * Exact declaration owners exclude unrelated standard APIs whose signatures merely mention a platform type.
 */
function owner(c: TypeScriptContext, node: ts.Node): string | undefined {
  let declaration: ts.Node | undefined = c.declaration(node)?.parent;
  if (declaration && ts.isTypeLiteralNode(declaration)) declaration = declaration.parent;
  return declaration &&
    "name" in declaration &&
    declaration.name &&
    ts.isIdentifier(declaration.name as ts.Node)
    ? (declaration.name as ts.Identifier).text
    : undefined;
}

/**
 * Resolve finite numeric source expressions; unsupported arithmetic and dynamic values stay unknown.
 */
function milliseconds(
  c: TypeScriptContext,
  node: ts.Node,
  seen = new Set<ts.Node>(),
): number | undefined {
  if (seen.has(node)) return;
  const visited = new Set([...seen, node]);
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node)) return milliseconds(c, node.expression, visited);
  if (
    ts.isBinaryExpression(node) &&
    [ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(
      node.operatorToken.kind,
    )
  ) {
    const left = milliseconds(c, node.left, visited),
      right = milliseconds(c, node.right, visited);
    if (left === undefined || right === undefined) return;
    const result =
      node.operatorToken.kind === ts.SyntaxKind.AsteriskToken
        ? left * right
        : node.operatorToken.kind === ts.SyntaxKind.PlusToken
          ? left + right
          : left - right;
    return Number.isFinite(result) ? result : undefined;
  }
  const values = c.values(node);
  const results = values
    ?.filter((value) => !value.absent)
    .map((value) => milliseconds(c, value.node, visited));
  return results?.length && results.every((value) => value !== undefined && value === results[0])
    ? results[0]
    : undefined;
}

/**
 * Record timeout creation and absolute budget construction as evidence, never as proof of cancellation.
 */
export function webPlatformTimingRules(c: TypeScriptContext): TypeScriptRule {
  return {
    id: "web-platform-timing",
    /**
     * Preserve each caller's supplied duration separately when a source helper has several uses.
     */
    call(node) {
      const expression = node.expression;
      let input: ts.Expression | undefined;
      let kind: string | undefined;
      if (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "timeout" &&
        standard(c, expression)
      ) {
        if (owner(c, expression) === "AbortSignal") {
          input = node.arguments[0];
          kind = "relative-timeout";
        }
      } else if (
        ts.isIdentifier(expression) &&
        expression.text === "setTimeout" &&
        standard(c, expression)
      ) {
        input = node.arguments[1];
        kind = "timer-delay";
      } else if (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "now" &&
        standard(c, expression) &&
        owner(c, expression) === "DateConstructor" &&
        ts.isBinaryExpression(node.parent) &&
        node.parent.left === node &&
        node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        input = node.parent.right;
        kind = "absolute-deadline";
      }
      if (!input || !kind) return;
      const values = c.values(input) ?? [{ node: input }];
      for (const value of values) {
        if (value.absent) continue;
        const duration = milliseconds(c, value.node);
        const origin = value.origin && c.location(value.origin);
        const location = c.location(node);
        const fact = c.addNode("function", kind, node, {
          id: `timing:${location.file}:${location.line}:${location.column}:${origin?.file ?? ""}:${origin?.line ?? ""}:${origin?.column ?? ""}`,
          properties: {
            sourceRole: "reference",
            display: "detail",
            valueType: "timing",
            timingKind: kind,
            durationKnown: duration !== undefined && duration >= 0,
            ...(duration !== undefined && duration >= 0 ? { durationMs: duration } : {}),
            callOwnerId: c.owner(node).id,
            ...(origin
              ? {
                  suppliedFile: origin.file,
                  suppliedLine: origin.line,
                  suppliedColumn: origin.column ?? 1,
                }
              : {}),
            cancellationProven: false,
          },
        });
        c.addEdge(c.owner(node), fact, node, "reference", "inferred", "web-platform-timing");
      }
    },
  };
}
