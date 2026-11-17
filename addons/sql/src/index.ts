import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { sqlReferences } from "./parser.ts";
/**
 * Extract table references from literal SQL calls without depending on a particular query library.
 */
export function sqlRules(c: TypeScriptContext): TypeScriptRule {
  return {
    id: "sql",
    /**
     * Preserve SQL table names as inferred dependencies with their original call sites.
     */
    call(node) {
      const expression = node.expression;

      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      if (["prepare", "query", "execute", "raw"].includes(method)) {
        const sql = c.value(node.arguments[0]);
        if (sql) {
          const references = sqlReferences(sql);
          if (!references.length) return;
          for (const { name, operation } of references) {
            const candidates = [...(c.workspace.previous?.nodes ?? []), ...c.fragment.nodes].filter(
              (item) => item.label === name && item.projectId === c.source(node).projectId,
            );
            const resource =
              candidates.length === 1
                ? candidates[0]
                : c.addNode("store", name, node, {
                    id: `store:sql:${c.source(node).serviceId}:${name}`,
                    runtime: "database",
                    layer: "data",
                    properties: { storage: "table", sourceRole: "reference" },
                  });
            c.addEdge(c.owner(node), resource, node, operation, "inferred", "sql-literal-table");
          }
          return true;
        }
      }
    },
  };
}
