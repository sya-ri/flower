import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { drizzleRules } from "../addons/drizzle/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { trace } from "../src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("compiler libraries respect each tsconfig without hiding shadowed calls or HTTP boundaries", async (t) => {
  const root = await sourceWorkspace({
    "browser/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023", "DOM"] } }),
    "browser/main.ts": `export async function run(){document.querySelector('main')?.getAttribute('id');AbortSignal.timeout(10);crypto.randomUUID();performance.now();const response=await fetch('/health');return response.json()}export function shadowed(document:{querySelector:()=>unknown}){document.querySelector()}export function callback(onChange:()=>void){onChange()}`,
    "server/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023"] } }),
    "server/main.ts": `export function run(){document.querySelector('main');return JSON.stringify({ok:true})}`,
    "isolated/tsconfig.json": JSON.stringify({ compilerOptions: { noLib: true } }),
    "isolated/main.ts": `export function run(){return JSON.stringify({ok:true})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([fetchRules])] });
  assert.ok(
    snapshot.diagnostics.some(
      (item) => item.code === "STANDARD_LIBRARY_CALLS" && item.file === "browser/main.ts",
    ),
  );
  for (const expression of [
    "document.querySelector",
    "AbortSignal.timeout",
    "crypto.randomUUID",
    "performance.now",
    "response.json",
  ])
    assert.ok(
      !snapshot.unresolved.some(
        (item) =>
          item.file === "browser/main.ts" &&
          snapshot.nodes.find((node) => node.id === item.from)?.label === "run" &&
          item.expression === expression,
      ),
      expression,
    );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "browser/main.ts" && item.expression === "document.querySelector",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "browser/main.ts" && item.expression === "onChange",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "server/main.ts" && item.expression === "document.querySelector",
    ),
  );
  assert.ok(
    !snapshot.unresolved.some(
      (item) => item.file === "server/main.ts" && item.expression === "JSON.stringify",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "isolated/main.ts" && item.expression === "JSON.stringify",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) =>
        item.expression === "http:GET /health" && item.reason === "unsupported-protocol:http",
    ),
  );
});

test("cross-scope declarations preserve framework identities and route factory initialization", async (t) => {
  const root = await sourceWorkspace({
    "client/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023", "DOM"] } }),
    "client/main.ts": `export async function load(){return fetch('/api/records')}`,
    "service/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023"] } }),
    "service/main.ts": `import {Hono} from 'hono';import {createRoutes} from '../shared/routes.ts';new Hono().route('/api',createRoutes())`,
    "shared/routes.ts": `import {Hono} from 'hono';import {sqliteTable,text} from 'drizzle-orm/sqlite-core';const records=sqliteTable('records',{id:text('id')});function initialize(){return db.select().from(records)}function makeHandler(){initialize();return ()=>db.select().from(records)}export function createRoutes(){return new Hono().get('/records',makeHandler())}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, drizzleRules, fetchRules])],
    resolvers: [httpResolver],
  });
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const path = trace(snapshot, load.id, "down");
  for (const label of ["GET /api/records", "makeHandler", "initialize", "records"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "db.select().from"));
});

test("call, apply, and bind on a platform method stand for that method while source receivers stay opaque", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function run(value: object, key: string, items: string[]) {
  Object.prototype.hasOwnProperty.call(value, key);
  Array.prototype.push.apply(items, ["a"]);
  return Math.max.bind(null, 1);
}
export function local(callback: (value: number) => void) { callback.call(null, 1); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.deepEqual(
    snapshot.unresolved.filter((item) => item.from === run.id).map((item) => item.expression),
    [],
  );
  assert.deepEqual(
    snapshot
      .callBoundaries!.filter((item) => item.from === run.id && item.kind === "standard-api")
      .map((item) => item.evidence.replace(/:\d+$/, "")),
    Array(3).fill("Compiler declaration lib.es5.d.ts"),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "callback.call"));
});
