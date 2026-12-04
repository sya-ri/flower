/**
 * A table occurrence retains its operation independently of the statement's other tables.
 */
export interface SqlReference {
  /**
   * Unquoted table name, including an explicit schema when present.
   */
  name: string;
  /**
   * Reading a source table does not become a write merely because the statement inserts elsewhere.
   */
  operation: "read" | "write";
}

/**
 * Quoted identifiers and string values never participate in SQL keyword recognition.
 */
interface Token {
  /**
   * Decoded token value used only after its lexical role is established.
   */
  text: string;
  /**
   * Quoted names remain eligible identifiers even when they spell a reserved keyword.
   */
  kind: "word" | "identifier" | "value" | "punctuation";
}

/**
 * Recover supported DML table references without executing SQL or interpreting comments as syntax.
 */
export function sqlReferences(sql: string): SqlReference[] {
  const tokens: Token[] = [];
  const pattern =
    /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\$([a-zA-Z_]\w*)?\$[\s\S]*?\$\1\$|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[\p{L}_][\p{L}\p{N}_$]*|./gu;
  for (const match of sql.matchAll(pattern)) {
    const text = match[0];
    if (/^\s|^--|^\/\*/.test(text)) continue;
    if (text.startsWith("'") || text.startsWith("$")) tokens.push({ text: "", kind: "value" });
    else if (['"', "`", "["].includes(text[0]))
      tokens.push({
        text: text.slice(1, -1).replace(/""/g, '"').replace(/``/g, "`").replace(/\]\]/g, "]"),
        kind: "identifier",
      });
    else tokens.push({ text, kind: /^[\p{L}_]/u.test(text) ? "word" : "punctuation" });
  }
  const references = new Map<string, SqlReference>();
  const reserved = new Set([
    "SELECT",
    "SET",
    "WHERE",
    "VALUES",
    "RETURNING",
    "ON",
    "AS",
    "FROM",
    "JOIN",
    "GROUP",
    "ORDER",
    "HAVING",
    "LIMIT",
    "UNION",
    "EXCEPT",
    "INTERSECT",
    "DO",
    "INTO",
    "UPDATE",
    "DELETE",
    "INSERT",
    "MERGE",
    "USING",
  ]);
  /**
   * Only unquoted words identify SQL clauses.
   */
  const keyword = (index: number) =>
    tokens[index]?.kind === "word" ? tokens[index].text.toUpperCase() : "";
  /**
   * Balanced groups isolate subqueries and keep function arguments out of a parent FROM clause.
   */
  function close(open: number, end: number) {
    let depth = 0;
    for (let index = open; index < end; index++) {
      if (tokens[index].text === "(") depth++;
      if (tokens[index].text === ")" && !--depth) return index;
    }
    return end;
  }
  /**
   * Parse qualified names while refusing an unquoted clause keyword as a table.
   */
  function name(
    index: number,
    end: number,
  ):
    | {
        /**
         * Qualified identifier after decoding SQL quoting.
         */
        value: string;
        /**
         * First token after the identifier.
         */
        next: number;
      }
    | undefined {
    const parts: string[] = [];
    while (index < end) {
      const token = tokens[index];
      if (
        !["word", "identifier"].includes(token.kind) ||
        (token.kind === "word" && reserved.has(keyword(index)))
      )
        return;
      parts.push(token.text);
      index++;
      if (tokens[index]?.text !== ".") break;
      index++;
    }
    return parts.length ? { value: parts.join("."), next: index } : undefined;
  }
  /**
   * CTE names shadow table references only inside their containing query block.
   */
  function scan(start: number, end: number, inherited: ReadonlySet<string> = new Set()) {
    const aliases = new Set(inherited);
    let main = start;
    if (keyword(main) === "WITH") {
      main++;
      if (keyword(main) === "RECURSIVE") main++;
      const bodies: [number, number][] = [];
      while (main < end) {
        const alias = name(main, end);
        if (!alias) return;
        aliases.add(alias.value.toLowerCase());
        main = alias.next;
        if (tokens[main]?.text === "(") main = close(main, end) + 1;
        if (keyword(main) !== "AS") return;
        main++;
        if (keyword(main) === "NOT") main++;
        if (keyword(main) === "MATERIALIZED") main++;
        if (tokens[main]?.text !== "(") return;
        const finish = close(main, end);
        bodies.push([main + 1, finish]);
        main = finish + 1;
        if (tokens[main]?.text !== ",") break;
        main++;
      }
      for (const [begin, finish] of bodies) scan(begin, finish, aliases);
    }
    const statement = keyword(main);
    if (!["SELECT", "INSERT", "REPLACE", "UPDATE", "DELETE", "MERGE"].includes(statement)) {
      for (let index = main; index < end; index++)
        if (tokens[index].text === "(") {
          const finish = close(index, end);
          scan(index + 1, finish, aliases);
          index = finish;
        }
      return;
    }
    let from = false;
    for (let index = main; index < end; index++) {
      const token = tokens[index],
        word = keyword(index);
      if (token.text === "(") {
        const finish = close(index, end);
        scan(index + 1, finish, aliases);
        index = finish;
        continue;
      }
      if (
        [
          "WHERE",
          "GROUP",
          "ORDER",
          "HAVING",
          "LIMIT",
          "RETURNING",
          "UNION",
          "EXCEPT",
          "INTERSECT",
          "ON",
        ].includes(word)
      )
        from = false;
      let operation: "read" | "write" | undefined;
      let target = index + 1;
      if (index === main && statement === "UPDATE") {
        operation = "write";
        if (keyword(target) === "OR") target += 2;
      } else if (word === "INTO" && ["INSERT", "REPLACE"].includes(statement)) operation = "write";
      // `MERGE INTO target USING source ON (…) WHEN …` writes the target and reads a source table;
      // a source subquery is scanned as a group, and its WHEN actions name no other table.
      else if (index === main && statement === "MERGE") {
        operation = "write";
        if (keyword(target) === "INTO") target++;
      } else if (word === "USING" && statement === "MERGE") operation = "read";
      else if (word === "FROM" || word === "JOIN" || (word === "USING" && statement === "DELETE")) {
        operation =
          word === "FROM" && statement === "DELETE" && index === main + 1 ? "write" : "read";
        from = true;
      } else if (token.text === "," && from) operation = "read";
      if (!operation) continue;
      const table = name(target, end);
      if (!table) continue;
      if (tokens[table.next]?.text === "(" && operation === "read") continue;
      // `DUAL` is the one-row placeholder that Oracle and MySQL select constants from, not a table.
      if (!aliases.has(table.value.toLowerCase()) && table.value.toUpperCase() !== "DUAL")
        references.set(`${operation}:${table.value}`, { name: table.value, operation });
    }
  }
  let start = 0,
    depth = 0;
  for (let index = 0; index <= tokens.length; index++) {
    if (tokens[index]?.text === "(") depth++;
    if (tokens[index]?.text === ")") depth--;
    if (index === tokens.length || (tokens[index].text === ";" && depth === 0)) {
      scan(start, index);
      start = index + 1;
    }
  }
  return [...references.values()];
}
