import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { drizzleRules } from "../addons/drizzle/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("Drizzle builders retain table and callback evidence without swallowing unrelated methods", async (t) => {
  const root = await sourceWorkspace({
    "query.ts": `import {sqliteTable} from 'drizzle-orm/sqlite-core';import {eq as equal,desc} from 'drizzle-orm';const records=sqliteTable('records',{});export function query(){return db.select().from(records).where(equal(records.id,1)).orderBy(desc(records.id)).limit(10)}export function callback(){return db.select().from(records).where(()=>customFilter())}function customFilter(){return remoteOperation()}export function ordinary(){return Array.from([1,2]).map(value=>value+1)}const helper={from: value=>value};export function local(){return helper.from(records)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([drizzleRules])] });
  const query = snapshot.nodes.find((node) => node.label === "query")!;
  const ordinary = snapshot.nodes.find((node) => node.label === "ordinary")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === query.id));
  assert.ok(
    !snapshot.edges.some(
      (edge) =>
        edge.from === ordinary.id &&
        snapshot.nodes.find((node) => node.id === edge.to)?.kind === "store",
    ),
  );
  const callback = snapshot.nodes.find((node) => node.label === "callback")!;
  const path = trace(snapshot, callback.id, "down");
  assert.ok(
    snapshot.nodes.some((node) => node.label === "customFilter" && path.nodes.has(node.id)),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "remoteOperation"));
  const local = snapshot.nodes.find((node) => node.label === "local")!;
  assert.ok(
    !snapshot.edges.some(
      (edge) => edge.from === local.id && edge.evidence === "drizzle-table-reference",
    ),
  );
  assert.ok(
    snapshot.edges.some((edge) => edge.from === local.id && edge.evidence === "typescript-symbol"),
  );
});

test("Drizzle SQL fragments, schema builders, batches, and transactions retain table and callback evidence", async (t) => {
  const root = await sourceWorkspace({
    "schema.ts": `import {sqliteTable,text,index} from 'drizzle-orm/sqlite-core';export const records=sqliteTable('records',{id:text().primaryKey(),name:text().notNull().default('')},table=>[index('by_name').on(table.name)]);`,
    "query.ts": `import {drizzle} from 'drizzle-orm/d1';import {sql} from 'drizzle-orm';import {records} from './schema.ts';const db=drizzle(binding);export async function batch(){const alias=records;return db.batch([db.select().from(alias),db.insert(records).values({id:'one'})])}export async function transaction(){return db.transaction(async tx=>{await tx.update(records).set({name:'two'});await tx.execute(sql\`update \${records} set name = \${'three'}\`);return tx.transaction(inner=>inner.delete(records))})}export function fragment(){const expression=sql\`lower(\${records.name})\`;return expression.as('name').mapWith(value=>normalize(value))}function normalize(value){return decode(value)}export function opaque(operation){return db.transaction(operation)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([drizzleRules])] });
  const table = snapshot.nodes.find((node) => node.kind === "store" && node.label === "records")!;
  for (const label of ["batch", "transaction", "fragment"]) {
    const node = snapshot.nodes.find((node) => node.label === label)!;
    const path = trace(snapshot, node.id, "down");
    assert.ok(path.nodes.has(table.id), label);
    assert.ok(!snapshot.unresolved.some((item) => item.from === node.id), label);
  }
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.evidence === "drizzle-sql-reference" && edge.kind === "reference",
    ),
  );
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "drizzle-builder-callback"));
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.reason === "drizzle-transaction-callback" && item.expression === "operation",
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "decode"));
  assert.ok(snapshot.diagnostics.some((item) => item.code === "DRIZZLE_BUILDER_CALLS"));
});

test("Drizzle provenance does not swallow shadowed SQL, mutable aliases, or custom builder methods", async (t) => {
  const root = await sourceWorkspace({
    "query.ts": `import {sql} from 'drizzle-orm';import {integer} from 'drizzle-orm/sqlite-core';export function shadowed(sql){return sql.raw('unknown')}export function mutable(){let expression=sql\`one\`;expression=other;return expression.as('unknown')}export function custom(){return integer().customMethod()}export function batch(receiver){return receiver.batch([])}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([drizzleRules])] });
  for (const expression of ["sql.raw", "expression.as", "integer().customMethod", "receiver.batch"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
});

test("imported D1 database annotations support injected batch and transaction calls without trusting type names", async (t) => {
  const root = await sourceWorkspace({
    "queries.ts": `import type {DrizzleD1Database as Database} from 'drizzle-orm/d1';import{sqliteTable,text}from'drizzle-orm/sqlite-core';type AppDatabase=Database;const records=sqliteTable('records',{id:text('id')});export function batch(db:AppDatabase){return db.batch([db.select().from(records)])}export function transaction(db:Database){return db.transaction(tx=>tx.batch([tx.select().from(records)]))}type DrizzleD1Database={batch:Function};export function fake(db:DrizzleD1Database){return db.batch([])}export function custom(db:Database){return db.customMethod()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([drizzleRules])] });
  for (const label of ["batch", "transaction"]) {
    const entry = snapshot.nodes.find((node) => node.label === label)!;
    const path = trace(snapshot, entry.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === "records" && path.nodes.has(node.id)),
      label,
    );
    assert.ok(!snapshot.unresolved.some((item) => item.from === entry.id), label);
  }
  assert.ok(
    snapshot.unresolved.some(
      (item) =>
        item.expression === "db.batch" &&
        snapshot.nodes.find((node) => node.id === item.from)?.label === "fake",
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "db.customMethod"));
});

test("Durable SQLite databases retain private-field transactions and aliased table reads", async (t) => {
  const root = await sourceWorkspace({
    "query.ts": `import type{DrizzleSqliteDODatabase}from'drizzle-orm/durable-sqlite';import{sqliteTable,alias}from'drizzle-orm/sqlite-core';const records=sqliteTable('records',{});const newer=alias(records,'newer');export class Store{readonly #db:DrizzleSqliteDODatabase;read(){return this.#db.transaction(tx=>tx.select().from(newer))}count(){return this.#db.$count(records)}}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([drizzleRules])] });
  const table = snapshot.nodes.find((node) => node.kind === "store" && node.label === "records")!;
  for (const name of ["read", "count"]) {
    const caller = snapshot.nodes.find((node) => node.label === name)!;
    assert.ok(trace(snapshot, caller.id, "down").nodes.has(table.id));
  }
  assert.equal(snapshot.unresolved.length, 0);
});

test("selected Drizzle declarations preserve table edges from typed query methods", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'drizzle-orm/d1'{export interface Database{select():{from(table:unknown):unknown}}export function drizzle(binding:unknown):Database}declare module 'drizzle-orm/sqlite-core'{export function sqliteTable(name:string,columns:unknown):unknown}`,
  });
  const root = await sourceWorkspace({
    "query.ts": `import{drizzle}from'drizzle-orm/d1';import{sqliteTable}from'drizzle-orm/sqlite-core';const records=sqliteTable('records',{});const db=drizzle(null);export function read(){return db.select().from(records)}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [drizzleRules],
        undefined,
        [],
        [{ name: "drizzle-orm", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  const read = snapshot.nodes.find((node) => node.label === "read")!;
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.from === read.id && edge.evidence === "drizzle-table-reference",
    ),
  );
  assert.equal(snapshot.unresolved.length, 0);
});
