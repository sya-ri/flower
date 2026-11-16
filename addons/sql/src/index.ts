import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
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
        if (sql && /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql)) {
          const write = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
          for (const match of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+["`[]?([\w.]+)/gi)) {
            const name = match[1];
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
            c.addEdge(
              c.owner(node),
              resource,
              node,
              write ? "write" : "read",
              "inferred",
              "sql-literal-table",
            );
          }
          return true;
        }
      }
    },
  };
}
