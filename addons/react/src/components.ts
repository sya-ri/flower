import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";

/**
 * Resolve source components and every captured lazy fallback without selecting an arbitrary branch.
 */
export function reactComponents(c: TypeScriptContext, api: (node: ts.Node) => string | undefined) {
  const forwardRefs = new Set<string>();

  /**
   * Source loader and fallback callbacks must return values on every supported path.
   */
  function returns(node: ts.Node | undefined): ts.Expression[] | undefined {
    if (!node) return;
    const declaration = c.declaration(node) ?? node;
    if (
      ts.isFunctionDeclaration(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isArrowFunction(declaration)
    )
      return completeFactoryReturns(declaration, true);
  }

  /**
   * Promise chains must originate in a literal import before their mapped component can be trusted.
   */
  function imported(node: ts.Node): boolean {
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node))
      return imported(node.expression);
    if (!ts.isCallExpression(node)) return false;
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword)
      return node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]);
    return (
      ts.isPropertyAccessExpression(node.expression) &&
      ["then", "catch"].includes(node.expression.name.text) &&
      imported(node.expression.expression)
    );
  }

  /**
   * A mapped module object contributes its captured default component rather than executing its factory.
   */
  function defaults(node: ts.Node, seen: Set<ts.Node>): GraphNode[] | undefined {
    const values = c.values(node, ["default"]);
    const resolved = values?.map((value) =>
      value.target?.kind === "function" && value.target.properties?.sourceRole !== "reference"
        ? [value.target]
        : targets(value.node, new Set(seen)),
    );
    return resolved?.length && resolved.every((value) => value?.length)
      ? resolved.flatMap((value) => value!)
      : undefined;
  }

  /**
   * Successful imports and rejection fallbacks remain distinct possible component implementations.
   */
  function loaded(node: ts.Node, seen: Set<ts.Node>): GraphNode[] | undefined {
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node))
      return loaded(node.expression, seen);
    if (!ts.isCallExpression(node)) return;
    const direct = c.moduleExport(node, "default");
    if (direct) return [direct];
    if (!ts.isPropertyAccessExpression(node.expression) || !imported(node.expression.expression))
      return;
    const method = node.expression.name.text;
    if (!["then", "catch"].includes(method)) return;
    const returned = returns(node.arguments[0]);
    const resolved = returned?.map((value) => defaults(value, seen));
    if (!resolved?.length || resolved.some((value) => !value?.length)) return;
    const mapped = resolved.flatMap((value) => value!);
    if (method === "then") return mapped;
    const success = loaded(node.expression.expression, seen);
    return success?.length ? [...success, ...mapped] : undefined;
  }

  /**
   * React wrappers preserve source identities, while opaque branches retain their missing evidence.
   */
  function targets(node: ts.Node, seen = new Set<ts.Node>()): GraphNode[] | undefined {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    const direct = c.target(node);
    if (direct) return [direct];
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return targets(node.expression, visited);
    if (ts.isCallExpression(node)) {
      const name = api(node.expression);
      if (["memo", "forwardRef"].includes(name ?? "") && node.arguments[0]) {
        const resolved = targets(node.arguments[0], visited);
        if (name === "forwardRef") for (const value of resolved ?? []) forwardRefs.add(value.id);
        return resolved;
      }
      if (name === "lazy" && node.arguments[0]) {
        const returned = returns(node.arguments[0]);
        const resolved = returned?.map((value) => loaded(value, visited));
        if (resolved?.length && resolved.every((value) => value?.length))
          return [
            ...new Map(
              resolved.flatMap((value) => value!).map((value) => [value.id, value]),
            ).values(),
          ];
      }
    }
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return targets(declaration.initializer, visited);
    const values = c.values(node);
    const resolved = values?.map((value) =>
      value.absent
        ? undefined
        : value.target?.kind === "function" && value.target.properties?.sourceRole !== "reference"
          ? [value.target]
          : value.node !== node
            ? targets(value.node, new Set(visited))
            : undefined,
    );
    return resolved?.length && resolved.every((value) => value?.length)
      ? resolved.flatMap((value) => value!)
      : undefined;
  }

  return { targets, forwardRefs };
}
