import ts from "typescript";
import { type GraphNode } from "flower-code-analysis";
import {
  walk,
  expressionLabel,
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
  const table = (node: ts.Node, seen = new Set<ts.Node>()): GraphNode | undefined => {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isCallExpression(node)) {
      const factory = c.imported(node.expression);
      if (
        factory &&
        /^drizzle-orm\/(?:sqlite|pg|mysql)-core$/.test(factory.module) &&
        factory.name === "alias" &&
        node.arguments[0]
      )
        return table(node.arguments[0], seen);
    }
    const decl = c.declaration(node);
    if (!decl || !c.files.includes(decl.getSourceFile())) return;
    const found = tables.get(identity(decl));
    if (found) return found;
    if (ts.isVariableDeclaration(decl) && decl.initializer && immutable(decl))
      return table(decl.initializer, seen);
  };
  const known = new Set<ts.CallExpression>();
  const transactions = new Set<ts.ParameterDeclaration>();
  const schemaFactories = new Set([
    "sqliteTable",
    "pgTable",
    "mysqlTable",
    "integer",
    "int",
    "smallint",
    "bigint",
    "bigserial",
    "serial",
    "text",
    "varchar",
    "char",
    "boolean",
    "blob",
    "real",
    "doublePrecision",
    "numeric",
    "decimal",
    "timestamp",
    "date",
    "time",
    "json",
    "jsonb",
    "uuid",
    "index",
    "uniqueIndex",
    "primaryKey",
    "foreignKey",
    "unique",
    "check",
    "customType",
    "pgEnum",
  ]);
  const schemaMethods = new Set([
    "notNull",
    "default",
    "primaryKey",
    "unique",
    "references",
    "generatedAlwaysAs",
    "generatedAlwaysAsIdentity",
    "array",
    "defaultNow",
    "defaultRandom",
    "on",
    "where",
    "using",
    "include",
    "nullsNotDistinct",
    "$type",
    "$default",
    "$defaultFn",
    "$onUpdate",
    "$onUpdateFn",
    "autoincrement",
    "unsigned",
    "onDelete",
    "onUpdate",
  ]);
  const sqlFactories = new Set(["raw", "join", "empty", "fromList", "param", "identifier"]);
  const sqlMethods = new Set(["as", "mapWith", "append", "inlineParams", "if", "getSQL"]);

  /**
   * Reassigned bindings cannot establish builder or database provenance.
   */
  function immutable(node: ts.VariableDeclaration): boolean {
    return ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.Const);
  }

  /**
   * Imported database annotations retain provenance across dependency injection and local type aliases.
   */
  function databaseType(node: ts.TypeNode | undefined, seen = new Set<ts.Node>()): boolean {
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (ts.isParenthesizedTypeNode(node)) return databaseType(node.type, seen);
    if (!ts.isTypeReferenceNode(node)) return false;
    const imported = c.imported(node.typeName);
    if (imported?.module === "drizzle-orm/d1" && imported.name === "DrizzleD1Database") return true;
    if (
      imported?.module === "drizzle-orm/durable-sqlite" &&
      imported.name === "DrizzleSqliteDODatabase"
    )
      return true;
    const declaration = c.declaration(node.typeName);
    return (
      !!declaration &&
      ts.isTypeAliasDeclaration(declaration) &&
      databaseType(declaration.type, seen)
    );
  }

  /**
   * Follow explicit Drizzle factories and supported builder methods through immutable aliases.
   */
  function origin(
    node: ts.Node,
    kind: "schema" | "sql" | "tag" | "database",
    seen = new Set<ts.Node>(),
  ): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return origin(node.expression, kind, seen);
    const imported = c.imported(node);
    if (kind === "tag" && imported?.module === "drizzle-orm" && imported.name === "sql")
      return true;
    const declaration = c.declaration(node);
    if (
      kind === "database" &&
      declaration &&
      (ts.isParameter(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isVariableDeclaration(declaration)) &&
      databaseType(declaration.type)
    )
      return true;
    if (
      kind === "database" &&
      declaration &&
      ts.isParameter(declaration) &&
      transactions.has(declaration)
    )
      return true;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    )
      return origin(declaration.initializer, kind, seen);
    if (kind === "sql" && ts.isTaggedTemplateExpression(node)) return origin(node.tag, "tag", seen);
    if (!ts.isCallExpression(node)) return false;
    const factory = c.imported(node.expression);
    if (
      kind === "database" &&
      factory?.module.startsWith("drizzle-orm/") &&
      factory.name === "drizzle"
    )
      return true;
    if (
      kind === "schema" &&
      factory &&
      /^drizzle-orm\/(?:sqlite|pg|mysql)-core$/.test(factory.module) &&
      schemaFactories.has(factory.name)
    )
      return true;
    if (!ts.isPropertyAccessExpression(node.expression)) return false;
    const receiver = node.expression.expression;
    const method = node.expression.name.text;
    if (kind === "sql" && sqlFactories.has(method) && origin(receiver, "tag", new Set(seen)))
      return true;
    const methods = kind === "schema" ? schemaMethods : kind === "sql" ? sqlMethods : undefined;
    return !!methods?.has(method) && origin(receiver, kind, seen);
  }

  /**
   * SQL interpolation is a structural table reference, separate from query execution.
   */
  function sqlReferences(call: ts.CallExpression, expression: ts.Node) {
    const seen = new Set<ts.Node>();
    /**
     * Traverse SQL values and immutable aliases without entering decoder function bodies.
     */
    const visit = (node: ts.Node) => {
      if (seen.has(node) || ts.isFunctionLike(node)) return;
      seen.add(node);
      const resource = ts.isPropertyAccessExpression(node) ? table(node.expression) : table(node);
      if (resource) {
        c.addEdge(c.owner(call), resource, call, "reference", "inferred", "drizzle-sql-reference");
        return;
      }
      const declaration = ts.isIdentifier(node) ? c.declaration(node) : undefined;
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        immutable(declaration) &&
        declaration.initializer &&
        origin(declaration.initializer, "sql")
      )
        visit(declaration.initializer);
      ts.forEachChild(node, visit);
    };
    visit(expression);
  }
  const operators = new Set([
    "eq",
    "ne",
    "gt",
    "gte",
    "lt",
    "lte",
    "exists",
    "notExists",
    "isNull",
    "isNotNull",
    "inArray",
    "notInArray",
    "between",
    "notBetween",
    "like",
    "notLike",
    "ilike",
    "notIlike",
    "not",
    "and",
    "or",
    "arrayContains",
    "arrayContained",
    "arrayOverlaps",
    "asc",
    "desc",
    "count",
    "countDistinct",
    "avg",
    "avgDistinct",
    "sum",
    "sumDistinct",
    "min",
    "max",
    "getTableColumns",
  ]);
  const queryMethods = new Set([
    "select",
    "selectDistinct",
    "selectDistinctOn",
    "$count",
    "from",
    "innerJoin",
    "leftJoin",
    "rightJoin",
    "fullJoin",
    "crossJoin",
    "insert",
    "update",
    "delete",
    "values",
    "set",
    "where",
    "groupBy",
    "having",
    "orderBy",
    "limit",
    "offset",
    "returning",
    "onConflictDoNothing",
    "onConflictDoUpdate",
    "onDuplicateKeyUpdate",
    "$dynamic",
    "prepare",
    "execute",
    "all",
    "get",
    "run",
    "toSQL",
    "as",
  ]);
  const queryCache = new Map<ts.Node, boolean>();

  /**
   * A table-bearing Drizzle chain establishes builder provenance for its surrounding operations.
   */
  const query = (node: ts.CallExpression): boolean => {
    let root: ts.Node = node;
    while (
      ts.isPropertyAccessExpression(root.parent) &&
      root.parent.expression === root &&
      ts.isCallExpression(root.parent.parent) &&
      root.parent.parent.expression === root.parent
    )
      root = root.parent.parent;
    const cached = queryCache.get(root);
    if (cached !== undefined) return cached;
    let known = false;
    walk(root, (item) => {
      if (
        ts.isCallExpression(item) &&
        ts.isPropertyAccessExpression(item.expression) &&
        [
          "from",
          "insert",
          "update",
          "delete",
          "innerJoin",
          "leftJoin",
          "rightJoin",
          "fullJoin",
        ].includes(item.expression.name.text) &&
        item.arguments[0] &&
        table(item.arguments[0])
      )
        known = true;
    });
    queryCache.set(root, known);
    return known;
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
      for (const file of c.files) {
        let count = 0;
        walk(file, (node) => {
          if (!ts.isCallExpression(node) || c.target(node.expression)) return;
          const expression = node.expression;
          const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
          const database =
            ts.isPropertyAccessExpression(expression) && origin(expression.expression, "database");
          if (database && method === "transaction" && node.arguments[0]) {
            let callback: ts.Node | undefined = node.arguments[0];
            if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))
              callback = c.declaration(callback);
            if (callback && ts.isVariableDeclaration(callback) && immutable(callback))
              callback = callback.initializer;
            if (
              callback &&
              (ts.isFunctionDeclaration(callback) ||
                ts.isFunctionExpression(callback) ||
                ts.isArrowFunction(callback)) &&
              callback.parameters[0]
            )
              transactions.add(callback.parameters[0]);
          }
          if (
            origin(node, "schema") ||
            origin(node, "sql") ||
            origin(node, "database") ||
            (database &&
              [
                "batch",
                "transaction",
                "execute",
                "run",
                "all",
                "get",
                "select",
                "selectDistinct",
                "$count",
              ].includes(method))
          ) {
            known.add(node);
            count++;
          }
        });
        if (count)
          c.fragment.diagnostics.push({
            code: "DRIZZLE_BUILDER_CALLS",
            file: c.source(file).path,
            message: `${count} schema, SQL-builder, or database calls have explicit Drizzle provenance; table references and callbacks are retained separately.`,
          });
      }
    },
    /**
     * Distinguish resolved table arguments from inferred relational table names.
     */
    call(node) {
      const expression = node.expression;
      if (c.target(expression)) return;
      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      const declaration = c.declaration(expression);
      const foreign = declaration && !c.files.includes(declaration.getSourceFile());
      if (foreign && c.declarationProvider(declaration)?.name !== "drizzle-orm") return;
      const tableMethod = [
        "from",
        "innerJoin",
        "leftJoin",
        "rightJoin",
        "fullJoin",
        "insert",
        "update",
        "delete",
        "$count",
      ].includes(method);
      const resource = tableMethod && node.arguments[0] && table(node.arguments[0]);
      if (resource)
        c.addEdge(
          c.owner(node),
          resource,
          node,
          ["insert", "update", "delete"].includes(method) ? "write" : "read",
          "inferred",
          "drizzle-table-reference",
        );
      if (known.has(node)) {
        const boundary = c.addNode(
          "external",
          `drizzle-orm::${method || expressionLabel(expression)}`,
          node,
          {
            id: `library:${c.source(node).projectId}:drizzle-orm:${method || expressionLabel(expression)}`,
            runtime: "library",
            layer: "library",
            properties: {
              sourceRole: "reference",
              libraryModule: "drizzle-orm",
              libraryExport: method || expressionLabel(expression),
              implementationCaptured: false,
            },
          },
        );
        c.addEdge(c.owner(node), boundary, node, "library", "resolved", "drizzle-builder");
        for (const argument of node.arguments) {
          const callback = c.target(argument);
          if (callback)
            c.addEdge(
              c.owner(node),
              callback,
              argument,
              "callback",
              "inferred",
              "drizzle-builder-callback",
            );
          if (origin(argument, "sql")) sqlReferences(node, argument);
        }
        if (origin(node, "sql")) sqlReferences(node, node);
        if (
          ts.isPropertyAccessExpression(expression) &&
          expression.name.text === "transaction" &&
          node.arguments[0] &&
          !c.target(node.arguments[0])
        )
          c.fragment.unresolved.push({
            from: c.owner(node).id,
            ...c.location(node.arguments[0]),
            expression: expressionLabel(node.arguments[0]),
            reason: "drizzle-transaction-callback",
          });
        return true;
      }
      const imported = c.imported(expression);
      if (imported?.module.startsWith("drizzle-orm") && operators.has(imported.name)) return true;

      if (resource) return true;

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
      if (queryMethods.has(method) && query(node)) {
        for (const argument of node.arguments) {
          const callback = c.target(argument);
          if (callback)
            c.addEdge(
              c.owner(node),
              callback,
              argument,
              "call",
              "inferred",
              "drizzle-query-callback",
            );
        }
        return true;
      }
    },
  };
}
