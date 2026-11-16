import ts from "typescript";
import { type GraphNode } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";

/**
 * Match Drizzle schema declarations and query references using compiler-resolved symbols.
 */
export function drizzleRules(c: TypeScriptContext): TypeScriptRule {
  const tables = new Map<string, GraphNode>();

  const tableNames: {
    /**
     * Schema variable name used by relational queries that expose a property name.
     */
    variable: string;

    /**
     * Storage graph node associated with the schema variable.
     */
    node: GraphNode;
  }[] = [];

  /**
   * Identify router and schema declarations by their original source offsets.
   */
  const identity = (node: ts.Node) => `${c.location(node).file}@${node.getStart()}`;

  /**
   * Find a storage definition through the compiler-resolved schema declaration.
   */
  const table = (node: ts.Node): GraphNode | undefined => {
    const decl = c.declaration(node);
    return decl ? tables.get(identity(decl)) : undefined;
  };
  return {
    id: "drizzle",
    /**
     * Register storage definitions before visiting queries.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (
            ts.isVariableDeclaration(node) &&
            node.initializer &&
            ts.isCallExpression(node.initializer)
          ) {
            const call = node.initializer;
            const imported = c.imported(call.expression);
            if (
              imported?.module.startsWith("drizzle-orm/") &&
              ["sqliteTable", "pgTable", "mysqlTable"].includes(imported.name)
            ) {
              const name = c.value(call.arguments[0]);
              if (name) {
                const resource = c.addNode("store", name, node, {
                  runtime: "database",
                  layer: "data",
                  properties: { storage: "table", extractor: "drizzle-schema" },
                });
                tables.set(identity(node), resource);
                tableNames.push({ variable: node.name.getText(), node: resource });
              }
            }
          }
        });
    },
    /**
     * Distinguish resolved table arguments from inferred relational table names.
     */
    call(node) {
      const expression = node.expression;

      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      if (
        [
          "from",
          "innerJoin",
          "leftJoin",
          "rightJoin",
          "fullJoin",
          "insert",
          "update",
          "delete",
        ].includes(method) &&
        node.arguments[0]
      ) {
        const resource = table(node.arguments[0]);
        if (resource) {
          c.addEdge(
            c.owner(node),
            resource,
            node,
            ["insert", "update", "delete"].includes(method) ? "write" : "read",
            "resolved",
            "drizzle-table-reference",
          );
          return true;
        }
      }

      if (
        ["findMany", "findFirst"].includes(method) &&
        ts.isPropertyAccessExpression(expression) &&
        ts.isPropertyAccessExpression(expression.expression)
      ) {
        const member = expression.expression;
        if (
          ts.isPropertyAccessExpression(member.expression) &&
          member.expression.name.text === "query"
        ) {
          const resources = tableNames.filter(
            (item) =>
              item.variable === member.name.text &&
              item.node.projectId === c.source(node).projectId,
          );
          if (resources.length === 1) {
            c.addEdge(
              c.owner(node),
              resources[0].node,
              node,
              "read",
              "inferred",
              "drizzle-relational-table-name",
            );
            return true;
          }
        }
      }
    },
  };
}
