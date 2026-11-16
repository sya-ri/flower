import ts from "typescript";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";
/**
 * Capture fetch URL and options without executing the request or evaluating dynamic values.
 */
export function addFetchRequest(
  c: TypeScriptContext,
  node: ts.CallExpression,
  evidence: string,
  targetServiceId?: string,
) {
  let address = c.value(node.arguments[0]);

  if (
    !address &&
    node.arguments[0] &&
    ts.isNewExpression(node.arguments[0]) &&
    node.arguments[0].expression.getText() === "URL"
  ) {
    const path = c.value(node.arguments[0].arguments?.[0]),
      base = c.value(node.arguments[0].arguments?.[1]);
    if (path && base) {
      try {
        address = new URL(path, base).toString();
      } catch {
        /* Preserve unresolved request below. */
      }
    }
  }

  const options = node.arguments[1];

  const methodOption =
    options && ts.isObjectLiteralExpression(options)
      ? options.properties.find(
          (property) => ts.isPropertyAssignment(property) && property.name.getText() === "method",
        )
      : undefined;

  const verb =
    methodOption && ts.isPropertyAssignment(methodOption)
      ? c.value(methodOption.initializer)
      : "GET";

  c.fragment.requests.push({
    from: c.owner(node).id,
    protocol: "http",
    method: verb ?? "UNKNOWN",
    address: address ?? "{dynamic}",
    serviceId: c.source(node).serviceId,
    ...(targetServiceId ? { targetServiceId } : {}),
    evidence,
    ...c.location(node),
  });

  return true;
}
