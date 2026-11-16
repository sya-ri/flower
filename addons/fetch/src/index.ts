import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { addFetchRequest } from "./request.ts";
/**
 * Recognize the platform fetch function while respecting local declarations that shadow it.
 */
export function fetchRules(c: TypeScriptContext): TypeScriptRule {
  return {
    id: "fetch",
    /**
     * Record only global fetch calls as HTTP boundaries.
     */
    call(node) {
      const expression = node.expression;
      const fetchDeclaration = ts.isIdentifier(expression) ? c.declaration(expression) : undefined;

      const shadowedFetch =
        fetchDeclaration &&
        c.files.some((file) => file.fileName === fetchDeclaration.getSourceFile().fileName);
      if (ts.isIdentifier(expression) && expression.text === "fetch" && !shadowedFetch)
        return addFetchRequest(c, node, "fetch");
    },
  };
}
