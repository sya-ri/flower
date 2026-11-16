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
