import ts from "typescript";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";
import { requestExpression } from "@flower-code-analysis/fetch/request";
import type { CloudflareDeployment } from "./config.ts";

/**
 * Persistent storage operations require configured ownership plus runtime or selected generated binding provenance.
 */
export function cloudflareStorage(
  c: TypeScriptContext,
  configurations: Map<ts.SourceFile, CloudflareDeployment>,
  environmentSources: (node: ts.Node) => CloudflareDeployment[] | undefined,
) {
  /**
   * Generated binding properties are an inferred origin; similarly named application types are insufficient.
   */
  function resource(input: ts.Expression, seen = new Set<ts.Node>()) {
    if (seen.has(input)) return;
    const node = requestExpression(c, input);
    if (!ts.isPropertyAccessExpression(node)) return;
    const deployment = configurations.get(input.getSourceFile());
    if (!deployment) return;
    const binding = node.name.text;
    const configured = deployment.resources?.get(binding);
    if (!configured) return;
    const sources = environmentSources(node.expression);
    const declaration = c.declaration(node);
    const generated =
      declaration && c.declarationProvider(declaration)?.name === "cloudflare-generated-bindings";
    if (
      sources?.length &&
      sources.every(
        (source) =>
          source.resources?.get(binding)?.identity === configured.identity &&
          source.resources?.get(binding)?.kind === configured.kind,
      )
    )
      return {
        deployment,
        configured,
        binding,
        confidence: "resolved" as const,
        evidence: "cloudflare-runtime-storage",
      };
    if (!generated) return;
    let mutated = false;
    for (const file of c.files) {
      /**
       * A captured write to this declared binding invalidates its inferred platform origin.
       */
      const visit = (value: ts.Node): void => {
        if (
          ts.isBinaryExpression(value) &&
          value.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          value.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          c.declaration(value.left) === declaration
        )
          mutated = true;
        ts.forEachChild(value, visit);
      };
      visit(file);
    }
    if (mutated) return;
    return {
      deployment,
      configured,
      binding,
      confidence: "inferred" as const,
      evidence: "cloudflare-generated-storage-binding",
    };
  }

  return {
    /**
     * Scope table identity by configured database when a receiver has sufficient storage evidence.
     */
    resource,
    /**
     * R2 object operations preserve bucket identity; object keys stay out of resource labels.
     */
    call(node: ts.CallExpression): boolean {
      const expression = node.expression;
      if (!ts.isPropertyAccessExpression(expression) || c.target(expression)) return false;
      const operations: Record<string, string> = {
        get: "read",
        head: "read",
        list: "read",
        put: "write",
        delete: "delete",
        createMultipartUpload: "write",
        resumeMultipartUpload: "write",
      };
      const operation = operations[expression.name.text];
      if (!operation) return false;
      const selected = resource(expression.expression);
      if (!selected || selected.configured.kind !== "r2") return false;
      const declaration = c.declaration(expression);
      if (
        selected.confidence !== "resolved" &&
        (!declaration || c.declarationProvider(declaration)?.name !== "@cloudflare/workers-types")
      )
        return false;
      const store = c.addNode("store", selected.configured.identity, node, {
        id: `store:cloudflare:r2:${selected.deployment.root}:${selected.configured.identity}`,
        runtime: "cloudflare-r2",
        layer: "data",
        properties: {
          sourceRole: "reference",
          storage: "object",
          resourceKind: "r2",
          resourceIdentity: selected.configured.identity,
          resourceBinding: selected.binding,
          deploymentRoot: selected.deployment.root,
        },
      });
      c.addEdge(c.owner(node), store, node, operation, selected.confidence, selected.evidence);
      return true;
    },
  };
}
