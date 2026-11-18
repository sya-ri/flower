import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { addFetchRequest, requestExpression, platformReference } from "./request.ts";
export { serverHttpRules } from "./server.ts";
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
      const expression = requestExpression(c, node.expression);
      if (platformReference(c, expression, "fetch")) return addFetchRequest(c, node, "fetch");
    },
  };
}
