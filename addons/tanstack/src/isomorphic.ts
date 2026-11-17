import ts from "typescript";
import { addExecutionContext } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";

/**
 * A complete isomorphic builder retains both captured environment implementations as alternatives.
 */
export function isomorphicValues(
  c: TypeScriptContext,
): NonNullable<TypeScriptRule["resolveValue"]> {
  return (node, path) => {
    if (path.length) return;
    const bindings = new Set<ts.Declaration>();
    let source = node;
    while (!ts.isCallExpression(source)) {
      if (
        ts.isParenthesizedExpression(source) ||
        ts.isAsExpression(source) ||
        ts.isSatisfiesExpression(source)
      ) {
        source = source.expression;
        continue;
      }
      const binding = c.binding(source);
      if (
        !binding ||
        bindings.has(binding) ||
        !ts.isVariableDeclaration(binding) ||
        !binding.initializer ||
        !ts.isVariableDeclarationList(binding.parent) ||
        !(binding.parent.flags & ts.NodeFlags.Const)
      )
        return;
      bindings.add(binding);
      source = binding.initializer;
    }
    const callbacks = new Map<string, ts.Expression>();
    let current: ts.Expression = source;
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
    let changed = false;
    if (bindings.size)
      for (const file of c.files)
        walk(file, (value) => {
          if (
            ts.isBinaryExpression(value) &&
            value.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            value.operatorToken.kind <= ts.SyntaxKind.LastAssignment
          ) {
            const binding = c.binding(value.left);
            if (binding && bindings.has(binding)) changed = true;
          }
        });
    if (changed) return;
    const alternatives = [...callbacks.values()].map((callback) => c.values(callback));
    if (
      alternatives.some(
        (values) =>
          !values?.length ||
          values.some(
            (value) => value.absent || (value.target ?? c.target(value.node))?.kind !== "function",
          ),
      )
    )
      return;
    [...callbacks.keys()].forEach((name, index) => {
      for (const value of alternatives[index]!) {
        const target = value.target ?? c.target(value.node);
        if (target)
          addExecutionContext(target, {
            name: name === "client" ? "browser" : "server",
            confidence: "resolved",
            evidence: "tanstack-isomorphic-implementation",
            ...c.location(callbacks.get(name)!),
          });
      }
    });
    return alternatives.flatMap((values) => values!);
  };
}
