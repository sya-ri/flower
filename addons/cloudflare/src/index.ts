import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { addFetchRequest } from "@flower-code-analysis/fetch/request";
/**
 * Interpret Cloudflare service-binding calls independently of the framework exposing env.
 */
export function cloudflareRules(c: TypeScriptContext): TypeScriptRule {
  return {
    id: "cloudflare",
    /**
     * Match bindings to configured deployment identities rather than guessing from host names.
     */
    call(node) {
      const expression = node.expression;
      if (
        !ts.isPropertyAccessExpression(expression) ||
        expression.name.text !== "fetch" ||
        !ts.isPropertyAccessExpression(expression.expression) ||
        !/\benv\./.test(expression.expression.getText())
      )
        return;
      const binding = expression.expression.name.text;
      const targets = c.workspace.services.filter((service) => service.bindings.includes(binding));
      return addFetchRequest(
        c,
        node,
        "service-binding-fetch",
        targets.length === 1 ? targets[0].id : undefined,
      );
    },
  };
}
