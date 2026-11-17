import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";

/**
 * A complete isomorphic builder retains both captured environment implementations as alternatives.
 */
export function isomorphicValues(
  c: TypeScriptContext,
): NonNullable<TypeScriptRule["resolveValue"]> {
  return (node, path) => {
    if (path.length || !ts.isCallExpression(node)) return;
    const callbacks = new Map<string, ts.Expression>();
    let current: ts.Expression = node;
    while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      const name = current.expression.name.text;
      if (
        !["server", "client"].includes(name) ||
        callbacks.has(name) ||
        current.arguments.length !== 1
      )
        return;
      callbacks.set(name, current.arguments[0]);
      current = current.expression.expression;
    }
    if (!ts.isCallExpression(current) || current.arguments.length || callbacks.size !== 2) return;
    const imported = c.imported(current.expression);
    if (imported?.module !== "@tanstack/react-start" || imported.name !== "createIsomorphicFn")
      return;
    const alternatives = [...callbacks.values()].map((callback) => c.values(callback));
    if (
      alternatives.some(
        (values) =>
          !values?.length || values.some((value) => value.absent || !ts.isFunctionLike(value.node)),
      )
    )
      return;
    return alternatives.flatMap((values) => values!);
  };
}
