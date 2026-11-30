import type { EvidenceCall, KotlinContext, KotlinRule } from "@flower-code-analysis/kotlin";

/**
 * Query builder methods that write their entity's table.
 */
const writes = /^(?:insert|update|delete|upsert|merge)/;

/**
 * Connect Komapper queries to the tables of their entities. An argument whose static type is an
 * entity's generated metamodel `_Entity` identifies the table named by `@KomapperTable`, or the
 * entity class name without one. Options may name the database, as in `{ "database": "orders" }`.
 */
export function komapperRules(c: KotlinContext, options?: unknown): KotlinRule {
  const database =
    (options &&
    typeof options === "object" &&
    "database" in options &&
    typeof options.database === "string"
      ? options.database
      : undefined) ?? "komapper";
  const entities = new Map<
    string,
    {
      /** Table name. */
      table: string;
      /** File declaring the entity. */
      file: string;
      /** Line of the entity class. */
      line: number;
    }
  >();
  for (const declaration of c.classes.values()) {
    if (
      !declaration.annotations.some(
        (annotation) => annotation.type === "org.komapper.annotation.KomapperEntity",
      )
    )
      continue;
    const table = declaration.annotations.find(
      (annotation) => annotation.type === "org.komapper.annotation.KomapperTable",
    );
    const name = table?.arguments.name;
    const packageName = declaration.id.slice(0, declaration.id.length - declaration.name.length);
    entities.set(`${packageName}_${declaration.name}`, {
      table: typeof name === "string" && name ? name : declaration.name,
      file: declaration.file,
      line: declaration.line ?? 1,
    });
  }
  return {
    id: "komapper",
    /**
     * Add table edges for metamodel arguments of Komapper calls.
     */
    call(call: EvidenceCall, owner) {
      if (!call.package?.startsWith("org.komapper.")) {
        // Generated metamodel accessors, such as `Meta.entity`, are only references to the entity.
        return call.type !== undefined &&
          entities.has(call.type) &&
          !c.captured(call.targetFile ?? "")
          ? true
          : undefined;
      }
      const method = call.name.split(".").at(-1)!;
      let matched = false;
      for (const argument of call.arguments ?? []) {
        if (argument.kind !== "Regular") continue;
        const entity = entities.get(argument.type);
        if (!entity) continue;
        matched = true;
        const at = c.location(call);
        const store = c.addNode(
          "store",
          entity.table,
          c.captured(entity.file) ? { file: entity.file, line: entity.line } : at,
          {
            id: `store:komapper:${database}:${entity.table}`,
            runtime: "database",
            layer: "data",
            properties: { storage: "table", database, sourceRole: "reference" },
          },
        );
        c.addEdge(
          owner,
          store,
          at,
          writes.test(method) ? "write" : "read",
          "resolved",
          "komapper-metamodel",
        );
      }
      return matched || undefined;
    },
  };
}
