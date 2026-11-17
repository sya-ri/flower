import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { sqlReferences } from "./parser.ts";
/**
 * Extract table references from literal SQL calls without depending on a particular query library.
 */
export function sqlRules(c: TypeScriptContext): TypeScriptRule {
  /**
   * Source receiver identity separates same-named tables without claiming physical database equality.
   */
  function databaseScope(receiver: ts.Expression, seen = new Set<ts.Node>()): string {
    if (seen.has(receiver)) return `${c.source(receiver).path}:cyclic-receiver`;
    seen.add(receiver);
    const binding = c.binding(receiver);
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      binding.initializer &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const &&
      (ts.isIdentifier(binding.initializer) || ts.isPropertyAccessExpression(binding.initializer))
    )
      return databaseScope(binding.initializer, seen);
    const declaration = c.declaration(receiver);
    if (declaration && c.files.includes(declaration.getSourceFile())) {
      const span = c.location(declaration);
      return `${span.file}:${span.line}:${span.column}`;
    }
    return `${c.source(receiver).path}:${receiver.getText().slice(0, 160)}`;
  }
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
          const scope = ts.isPropertyAccessExpression(expression)
            ? databaseScope(expression.expression)
            : "unknown";
          for (const { name, operation } of references) {
            const resource = c.addNode("store", name, node, {
              id: `store:sql:${c.source(node).serviceId}:${scope}:${name}`,
              runtime: "database",
              layer: "data",
              properties: {
                storage: "table",
                sourceRole: "reference",
                databaseScope: scope,
                databaseIdentityKnown: false,
              },
            });
            c.addEdge(c.owner(node), resource, node, operation, "inferred", "sql-literal-table");
          }
          return true;
        }
      }
    },
  };
}
