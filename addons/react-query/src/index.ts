import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { factoryReturns } from "@flower-code-analysis/typescript/rules";

/**
 * Connect TanStack Query registrations to their callback implementations and option factories.
 */
export function reactQueryRules(context: TypeScriptContext): TypeScriptRule {
  /**
   * Recover statically declared option objects without evaluating the options factory.
   */
  const optionsFor = (
    expression: ts.Node | undefined,
    seen = new Set<ts.Node>(),
  ): ts.ObjectLiteralExpression[] => {
    if (!expression || seen.has(expression)) return [];
    const visited = new Set([...seen, expression]);
    if (ts.isObjectLiteralExpression(expression)) return [expression];
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression))
      return optionsFor(expression.expression, visited);
    if (ts.isCallExpression(expression)) {
      const imported = context.imported(expression.expression);
      if (
        imported?.module === "@tanstack/react-query" &&
        ["queryOptions", "infiniteQueryOptions", "mutationOptions"].includes(imported.name)
      )
        return optionsFor(expression.arguments[0], visited);
      return factoryReturns(context.declaration(expression.expression)).flatMap((value) =>
        optionsFor(value, visited),
      );
    }
    const declaration = context.declaration(expression);
    return declaration && ts.isVariableDeclaration(declaration)
      ? optionsFor(declaration.initializer, visited)
      : [];
  };
  return {
    id: "react-query",
    /**
     * Retain potential callback dependencies separately from confirmed direct function calls.
     */
    call(node) {
      const imported = context.imported(node.expression);
      if (
        imported?.module !== "@tanstack/react-query" ||
        ![
          "useQuery",
          "useSuspenseQuery",
          "useInfiniteQuery",
          "useSuspenseInfiniteQuery",
          "useMutation",
        ].includes(imported.name)
      )
        return;
      const options = optionsFor(node.arguments[0]);
      if (!options.length)
        context.fragment.diagnostics.push({
          code: "DYNAMIC_QUERY_OPTIONS",
          message: "Could not recover query or mutation callbacks",
          ...context.location(node),
        });
      for (const object of options) {
        for (const property of object.properties) {
          if (
            !ts.isPropertyAssignment(property) ||
            ![
              "queryFn",
              "mutationFn",
              "onMutate",
              "onSuccess",
              "onError",
              "onSettled",
              "select",
              "placeholderData",
            ].includes(property.name.getText().replace(/["']/g, ""))
          )
            continue;
          const callback = context.target(property.initializer);
          if (callback)
            context.addEdge(
              context.owner(node),
              callback,
              node,
              "callback",
              "inferred",
              "tanstack-query-callback",
            );
        }
      }
      return true;
    },
  };
}
