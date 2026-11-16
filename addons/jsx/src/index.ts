import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { walk } from "@flower-code-analysis/typescript";

/**
 * Interpret JSX and TSX component and event-callback dependencies.
 */
export function jsxRules(context: TypeScriptContext): TypeScriptRule {
  return {
    id: "react",
    /**
     * Keep render semantics outside the language parser while preserving original source occurrences.
     */
    prepare() {
      for (const file of context.files)
        walk(file, (node) => {
          if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const component = context.target(node.tagName);
            if (component)
              context.addEdge(
                context.owner(node),
                component,
                node,
                "call",
                "inferred",
                "jsx-component-reference",
              );
          } else if (ts.isJsxExpression(node) && node.expression) {
            const callback = context.target(node.expression);
            if (callback)
              context.addEdge(
                context.owner(node),
                callback,
                node,
                "callback",
                "inferred",
                "jsx-callback-reference",
              );
          }
        });
    },
  };
}

/**
 * Include imported script inputs so JSX symbol references can cross file dialects.
 */
export const jsxExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Own JSX and TSX analysis through the shared compiler backend and dedicated syntax rules.
 */
export const jsxAdapter = { ...createTypeScriptAdapter([jsxRules], jsxExtensions), id: "jsx" };
