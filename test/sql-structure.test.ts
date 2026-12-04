import { test } from "node:test";
import assert from "node:assert/strict";
import { sqlReferences } from "../addons/sql/src/parser.ts";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sqlRules } from "../addons/sql/src/index.ts";
import { pythonSqlAdapter } from "../addons/python-sql/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";
import { rm } from "node:fs/promises";

test("SQL scopes distinguish CTE aliases, literal text, upserts, and write destinations", () => {
  assert.deepEqual(
    sqlReferences("SELECT setval('sequence', COALESCE((SELECT MAX(id) FROM records), 1), false)"),
    [{ name: "records", operation: "read" }],
  );
  // MERGE writes its target and reads its source, a table or a subquery.
  assert.deepEqual(
    sqlReferences(
      `MERGE INTO summary t USING (SELECT :code AS code FROM DUAL) s ON (t.code = s.code)
 WHEN MATCHED THEN UPDATE SET body = :body
 WHEN NOT MATCHED THEN INSERT (code, body) VALUES (s.code, :body);
 MERGE INTO stock USING arrivals a ON (stock.id = a.id) WHEN MATCHED THEN DELETE`,
    ),
    [
      { name: "summary", operation: "write" },
      { name: "stock", operation: "write" },
      { name: "arrivals", operation: "read" },
    ],
  );
  // The placeholder that constants are selected from is not a table.
  assert.deepEqual(sqlReferences("SELECT SYSDATE FROM dual JOIN DUAL d ON 1 = 1"), []);
  const sql = `/* FROM hidden */ WITH selected AS (SELECT id FROM source WHERE note='JOIN secret')
 INSERT INTO destination(id) SELECT id FROM selected JOIN lookup ON selected.id=lookup.id
 ON CONFLICT(id) DO UPDATE SET id=excluded.id RETURNING id;
 UPDATE second SET value=(SELECT count(*) FROM nested);
 DELETE FROM retired WHERE id IN (SELECT id FROM archive);`;
  assert.deepEqual(sqlReferences(sql), [
    { name: "source", operation: "read" },
    { name: "destination", operation: "write" },
    { name: "lookup", operation: "read" },
    { name: "second", operation: "write" },
    { name: "nested", operation: "read" },
    { name: "retired", operation: "write" },
    { name: "archive", operation: "read" },
  ]);
  assert.deepEqual(
    sqlReferences(`SELECT * FROM "SET", schema.[items] JOIN json_each('["FROM secret"]') ON 1=1`),
    [
      { name: "SET", operation: "read" },
      { name: "schema.items", operation: "read" },
    ],
  );
  assert.deepEqual(
    sqlReferences(
      `WITH selected AS(SELECT * FROM original) SELECT * FROM selected; SELECT * FROM selected`,
    ),
    [
      { name: "original", operation: "read" },
      { name: "selected", operation: "read" },
    ],
  );
});

test("TypeScript and Python SQL add-ons preserve source reads in an upsert without creating SET tables", async (t) => {
  const sql =
    "WITH selected AS(SELECT id FROM source) INSERT INTO destination SELECT id FROM selected ON CONFLICT(id) DO UPDATE SET id=excluded.id";
  const root = await sourceWorkspace({
    "main.ts": `export function save(){db.prepare(${JSON.stringify(sql)})}`,
    "main.py": `def save():\n    db.execute(${JSON.stringify(sql)})\n`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([sqlRules]), pythonSqlAdapter],
  });
  for (const file of ["main.ts", "main.py"]) {
    const edges = snapshot.edges.filter(
      (edge) => edge.file === file && edge.evidence === "sql-literal-table",
    );
    assert.deepEqual(
      edges
        .map((edge) => [snapshot.nodes.find((node) => node.id === edge.to)?.label, edge.kind])
        .sort(),
      [
        ["destination", "write"],
        ["source", "read"],
      ],
    );
  }
  assert.ok(!snapshot.nodes.some((node) => ["selected", "SET"].includes(node.label)));
});

test("same-named tables on distinct source receivers retain separate uncertain database scopes", async (t) => {
  const root = await sourceWorkspace({
    "main.ts":
      "export function read(first,second){const alias=first;alias.query('SELECT * FROM records');second.query('SELECT * FROM records')}",
    "main.py":
      "def read(first, second):\n    first.execute('SELECT * FROM records')\n    second.execute('SELECT * FROM records')\n",
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([sqlRules]), pythonSqlAdapter],
  });
  for (const file of ["main.ts", "main.py"]) {
    const stores = snapshot.nodes.filter((node) => node.kind === "store" && node.file === file);
    assert.equal(stores.length, 2);
    assert.notEqual(stores[0].properties?.databaseScope, stores[1].properties?.databaseScope);
    assert.ok(stores.every((node) => node.properties?.databaseIdentityKnown === false));
  }
});
