import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";

/**
 * Recover the declared HTTP operations in generated Hey API clients, including overridable options.
 */
export function heyApiRules(context: TypeScriptContext): TypeScriptRule {
  return {
    id: "hey-api",
    /**
     * Preserve the generated method and URL as inferred evidence rather than executing the client.
     */
    call(node) {
      if (!node.getSourceFile().text.slice(0, 300).includes("@hey-api/openapi-ts")) return;
      const callee = node.expression;
      if (
        !ts.isPropertyAccessExpression(callee) ||
        !/^(get|post|put|patch|delete|head|options)$/i.test(callee.name.text)
      )
        return;
      const options = node.arguments[0];
      if (!options || !ts.isObjectLiteralExpression(options)) return;
      const address = options.properties.find(
        (property) =>
          ts.isPropertyAssignment(property) &&
          property.name.getText().replace(/["']/g, "") === "url",
      );
      if (!address || !ts.isPropertyAssignment(address)) return;
      const url = context.value(address.initializer);
      if (url === undefined) return;
      context.fragment.requests.push({
        from: context.owner(node).id,
        protocol: "http",
        method: callee.name.text.toUpperCase(),
        address: url,
        serviceId: context.source(node).serviceId,
        evidence: "hey-api-generated-client",
        ...context.location(node),
      });
      return true;
    },
  };
}
