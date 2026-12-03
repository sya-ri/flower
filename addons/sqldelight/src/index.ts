import type { EvidenceCall, KotlinContext, KotlinRule } from "@flower-code-analysis/kotlin";
import { sqlReferences } from "@flower-code-analysis/sql/parser";
import type { GraphNode, SourceFile } from "flower-code-analysis";

/**
 * A labeled statement of a `.sq` file, which SQLDelight generates as a query method.
 */
interface LabeledStatement {
  /**
   * Label, which names the generated method.
   */
  name: string;
  /**
   * One-based line of the label.
   */
  line: number;
  /**
   * Statement text.
   */
  sql: string;
}

/**
 * Split a `.sq` file into labeled statements and the tables its schema statements create.
 */
function parseSq(text: string): {
  /**
   * Labeled statements in source order.
   */
  statements: LabeledStatement[];
  /**
   * Tables and views created by unlabeled statements, with their lines.
   */
  tables: Map<string, number>;
} {
  const statements: LabeledStatement[] = [];
  const tables = new Map<string, number>();
  const lines = text.split("\n");
  let current: LabeledStatement | undefined;
  let unlabeled = "";
  let unlabeledLine = 1;
  /**
   * Record the table an unlabeled schema statement creates.
   */
  const flushUnlabeled = () => {
    const created =
      /\bCREATE\s+(?:TABLE|VIEW|VIRTUAL\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([\w.]+)/i.exec(
        unlabeled,
      );
    if (created) tables.set(created[1].toLowerCase(), unlabeledLine);
    unlabeled = "";
  };
  lines.forEach((raw, index) => {
    const line = raw.replace(/--.*$/, "");
    const label = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*$/.exec(line.trim());
    if (label && !current) {
      current = { name: label[1], line: index + 1, sql: "" };
      return;
    }
    if (current) {
      current.sql += `${line}\n`;
      if (/;\s*$/.test(line)) {
        statements.push(current);
        current = undefined;
      }
      return;
    }
    if (!unlabeled.trim()) unlabeledLine = index + 1;
    unlabeled += `${line}\n`;
    if (/;\s*$/.test(line)) flushUnlabeled();
  });
  if (current) statements.push(current);
  return { statements, tables };
}

/**
 * A name for the database of one SQLDelight source root.
 */
interface DatabaseName {
  /**
   * Source root holding the `.sq` files, such as `app/src/main/sqldelight`, matched as a suffix of
   * the workspace path.
   */
  root: string;
  /**
   * Database name; source roots with the same name share their tables.
   */
  name: string;
}

/**
 * Read `{ "databases": [{ "root": "...", "name": "..." }] }` from the rule options.
 */
function databaseNames(options: unknown): DatabaseName[] {
  if (!options || typeof options !== "object" || !("databases" in options)) return [];
  const databases = options.databases;
  if (!Array.isArray(databases)) return [];
  return databases.flatMap((item) =>
    item &&
    typeof item === "object" &&
    typeof item.root === "string" &&
    typeof item.name === "string"
      ? [{ root: item.root.replace(/\/+$/, ""), name: item.name }]
      : [],
  );
}

/**
 * Connect calls to SQLDelight's generated `<File>Queries` methods to the labeled statements of
 * the `.sq` file they come from, and those statements to the tables they read and write. Select
 * the `.sq` extension for the Kotlin adapter so the files are captured.
 */
export function sqldelightRules(c: KotlinContext, options?: unknown): KotlinRule {
  const named = databaseNames(options);

  /**
   * The database a `.sq` file belongs to: the name configured for its source root, or the root.
   */
  const databaseOf = (root: string) =>
    named.find((item) => root === item.root || root.endsWith(`/${item.root}`))?.name ?? root;

  /**
   * `.sq` files by the qualified name of the queries class generated from them.
   */
  const queryFiles = new Map<
    string,
    {
      /**
       * Captured `.sq` file.
       */
      file: SourceFile;
      /**
       * Database of the source root the file belongs to; its `.sq` files share the tables.
       */
      database: string;
      /**
       * Statements by label.
       */
      statements: Map<string, LabeledStatement>;
    }
  >();
  const tables = new Map<
    string,
    {
      /** File declaring the table. */
      file: string;
      /** Line of its CREATE statement. */
      line: number;
    }
  >();
  for (const file of c.files.values()) {
    if (!file.path.endsWith(".sq")) continue;
    const match = /^(.*?sqldelight)\/(.+)\/([^/]+)\.sq$/.exec(file.path);
    if (!match) continue;
    const database = databaseOf(match[1]);
    const packageName = match[2].replaceAll("/", ".");
    const parsed = parseSq(file.text);
    for (const [table, line] of parsed.tables)
      if (!tables.has(`${database}:${table}`))
        tables.set(`${database}:${table}`, { file: file.path, line });
    queryFiles.set(`${packageName}.${match[3]}Queries`, {
      file,
      database,
      statements: new Map(parsed.statements.map((statement) => [statement.name, statement])),
    });
    c.fragment.analyzedFiles.push(file.path);
  }
  const queries = new Map<string, GraphNode>();

  /**
   * The node of one labeled statement, with edges to the tables it uses.
   */
  function query(owner: string, name: string): GraphNode | undefined {
    const source = queryFiles.get(owner);
    const statement = source?.statements.get(name);
    if (!source || !statement) return;
    const key = `${owner}.${name}`;
    const existing = queries.get(key);
    if (existing) return existing;
    const at = { file: source.file.path, line: statement.line };
    const node = c.addNode("function", `${owner.split(".").at(-1)}.${name}`, at, {
      language: "sql",
      properties: { sqldelightQuery: key },
    });
    queries.set(key, node);
    for (const reference of sqlReferences(statement.sql)) {
      const table = reference.name.toLowerCase();
      const declared = tables.get(`${source.database}:${table}`);
      const store = c.addNode("store", table, declared ?? at, {
        id: `store:sqldelight:${source.database}:${table}`,
        runtime: "database",
        layer: "data",
        language: "sql",
        properties: { storage: "table", database: source.database, sourceRole: "reference" },
      });
      c.addEdge(node, store, at, reference.operation, "inferred", "sqldelight-statement-table");
    }
    return node;
  }

  return {
    id: "sqldelight",
    /**
     * Replace calls to generated query methods with edges to their statements.
     */
    call(call: EvidenceCall, owner) {
      if (!call.owner || !queryFiles.has(call.owner)) return;
      if (call.kind !== "call" && call.kind !== "reference") return true;
      const name = call.name.split(".").at(-1)!;
      const node = query(call.owner, name);
      if (!node) return;
      c.addEdge(
        owner,
        node,
        c.location(call),
        call.kind === "reference" ? "reference" : "call",
        "resolved",
        "sqldelight-generated-query",
        call.kind === "call" ? { executes: true } : {},
      );
      return true;
    },
  };
}
