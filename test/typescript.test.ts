import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { analyze } from "../src/analyze.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { webRules, scriptExtensions } from "./rules.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { inspect, trace } from "../src/graph.ts";
import { sourceWorkspace } from "./helpers.ts";

test("TypeScript resolves imported symbols, screens, nested routers and indirect database access", async (t) => {
  const root = await sourceWorkspace({
    "web/package.json": '{"name":"web","dependencies":{"react":"*"}}',
    "web/routes.tsx": `import { createFileRoute } from '@tanstack/react-router';
import { load } from './load.ts';
export const Route=createFileRoute('/items')({loader:load,component:Screen});
function Screen(){ return <div/>; }`,
    "web/load.ts": `export async function load(){ const response=await fetch('/api/items');const rows=await response.json();return rows.filter(row=>row.active).map(row=>row.name); }`,
    "api/package.json": '{"name":"api"}',
    "api/schema.ts": `import { sqliteTable } from 'drizzle-orm/sqlite-core';export const items=sqliteTable('items',{});`,
    "api/data.ts": `import {items} from './schema.ts';export function readItems(){return db.select().from(items);}`,
    "api/routes.ts": `import {Hono} from 'hono';import {readItems} from './data.ts';export const routes=new Hono().get('/items',async()=>readItems());`,
    "api/main.ts": `import {Hono} from 'hono';import {routes} from './routes.ts';export const app=new Hono().basePath('/api');app.route('/',routes);`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    resolvers: [httpResolver],
  });
  const screen = snapshot.nodes.find((node) => node.kind === "screen")!;
  assert.equal(screen.label, "/items");
  const path = trace(snapshot, screen.id, "down");
  assert.ok(
    [...path.nodes].some(
      (id) => snapshot.nodes.find((node) => node.id === id)?.label === "GET /api/items",
    ),
  );
  assert.ok(
    [...path.nodes].some((id) => snapshot.nodes.find((node) => node.id === id)?.kind === "store"),
  );
  const call = snapshot.edges.find(
    (edge) =>
      edge.evidence === "typescript-symbol" &&
      snapshot.nodes.find((node) => node.id === edge.to)?.label === "readItems",
  )!;
  assert.equal(call.file, "api/routes.ts");
  assert.equal(snapshot.nodes.find((node) => node.id === call.to)!.file, "api/data.ts");
  assert.equal(
    inspect(snapshot).dataProcessing.find((item) => item.dataTransforms === 2)?.file,
    "web/load.ts",
  );
  assert.equal(snapshot.sources, undefined);
});

test("Hono RPC, worker bindings and raw SQL retain distinct extraction evidence", async (t) => {
  const root = await sourceWorkspace({
    "client.ts": `import {hc} from 'hono/client';const api=hc('https://inventory.example');export async function load(){await api.items[':id'].$get();await env.STATUS.fetch('https://internal.example/status/42');}`,
    "inventory/main.ts": `import {Hono} from 'hono';const app=new Hono();app.get('/items/:id',()=>db.prepare('SELECT * FROM inventory').all());`,
    "status/main.ts": `import {Hono} from 'hono';const app=new Hono();app.get('/status/:id',()=>fetch('https://provider.example/status'));`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    resolvers: [httpResolver],
    config: {
      services: [
        {
          root: "inventory",
          name: "inventory",
          addresses: { http: ["https://inventory.example"] },
        },
        { root: "status", name: "status", bindings: ["STATUS"] },
      ],
    },
  });
  for (const evidence of ["hono-rpc", "service-binding-fetch", "sql-literal-table"])
    assert.ok(
      snapshot.edges.some((edge) => edge.evidence === evidence),
      evidence,
    );
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const path = trace(snapshot, load.id, "down");
  assert.ok(
    [...path.nodes].some(
      (id) => snapshot.nodes.find((node) => node.id === id)?.label === "inventory",
    ),
  );
  assert.ok(
    [...path.nodes].some(
      (id) => snapshot.nodes.find((node) => node.id === id)?.kind === "boundary",
    ),
  );
});

test("plain TypeScript needs no web rules, handles recursion and leaves dynamic calls unresolved", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function onEvent(){ dispatch(action); helper(); } function helper(){helper();}`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.ok(snapshot.nodes.every((node) => !["screen", "api"].includes(node.kind)));
  assert.ok(snapshot.edges.some((edge) => edge.from === edge.to));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "dispatch"));
});

test("a local fetch parameter is not mistaken for network I/O", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function local(fetch:(value:string)=>string){return fetch('/not-a-network-call');}`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    resolvers: [httpResolver],
  });
  assert.ok(snapshot.edges.every((edge) => edge.kind !== "http"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "fetch"));
});

test("same-line call occurrences remain distinct and metadata omits factory argument bodies", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function helper(){} export function start(){helper(); helper();} unknownFactory({payload:'SOURCE_ONLY_MARKER'}).on('event',()=>helper());`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const calls = snapshot.edges.filter(
    (edge) => snapshot.nodes.find((node) => node.id === edge.from)?.label === "start",
  );
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].column, calls[1].column);
  assert.ok(!JSON.stringify(snapshot).includes("SOURCE_ONLY_MARKER"));
});

test("default-exported router factories and server routes retain API identities", async (t) => {
  const root = await sourceWorkspace({
    "routes.ts": `import {Hono} from 'hono';function createRoutes(){return new Hono().get('/items',()=>1);} const routes=createRoutes();export default routes;`,
    "main.ts": `import {Hono} from 'hono';import routes from './routes.ts';const app=new Hono();app.route('/api',routes);`,
    "server.ts": `import {createFileRoute} from '@tanstack/react-router';export const Route=createFileRoute('/health')({server:{handlers:{GET:()=>({ok:true})}}});`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    resolvers: [httpResolver],
  });
  assert.ok(snapshot.nodes.some((node) => node.label === "GET /api/items" && node.kind === "api"));
  assert.ok(snapshot.nodes.some((node) => node.label === "GET /health" && node.kind === "api"));
  assert.ok(!snapshot.nodes.some((node) => node.kind === "screen" && node.label === "/health"));
  assert.ok(!snapshot.diagnostics.some((item) => item.code === "DYNAMIC_ROUTER_MOUNT"));
});

test("ECMAScript calls resolve separately from dynamic application behavior", async (t) => {
  const root = await sourceWorkspace({
    "main.ts":
      "export function run(values:number[]){const doubled=values.map(value=>value*2);return JSON.stringify(doubled)}export function dynamic(code:string){return eval(code)}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(snapshot.diagnostics.some((item) => item.code === "STANDARD_LIBRARY_CALLS"));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "callback-reference"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "eval"));
});

test("literal dynamic imports preserve destructured export identities without executing modules", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "example", type: "module" }),
    "main.ts": `export async function load(){const {read:lookup,default:save}=await import('./data.ts');lookup();return save()}export async function opaque(path){const {read}=await import(path);return read()}`,
    "data.ts": `throw new Error('TARGET_CODE_EXECUTED');export {read as read} from './repository.ts';export default function save(){return 1}`,
    "repository.ts": `export function read(){return db.prepare('SELECT * FROM records').all()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
  });
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const path = trace(snapshot, load.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "records" && path.nodes.has(node.id)));
  assert.ok(snapshot.nodes.some((node) => node.label === "save" && path.nodes.has(node.id)));
  const opaque = snapshot.nodes.find((node) => node.label === "opaque")!;
  assert.ok(
    snapshot.unresolved.some((item) => item.from === opaque.id && item.expression === "read"),
  );
  assert.ok(
    !snapshot.edges.some(
      (edge) =>
        edge.from === opaque.id &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label === "read",
    ),
  );
});

test("functions read only as values are referenced by the code reading them, and exports alone read nothing", async (t) => {
  const root = await sourceWorkspace({
    "items.ts": [
      'import { useQuery } from "query-library";',
      "const shouldRetry = (count: number) => count < 3;",
      "export function useItems() {",
      "  return useQuery({ retry: shouldRetry, next: (page: number) => page + 1 });",
      "}",
      "export function handlers() {",
      "  const save = () => 1;",
      "  return { onSave: save, onCancel: () => 0 };",
      "}",
      "export function unused() { return 1; }",
      "export { unused as alias };",
      "export type Unused = typeof unused;",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([], [".ts"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  const references = snapshot.edges
    .filter((edge) => edge.evidence === "typescript-value-reference")
    .map((edge) => `${label(edge.from)} -> ${label(edge.to)}`)
    .sort();
  assert.deepEqual(references, [
    "handlers -> onCancel",
    "handlers -> save",
    "useItems -> next",
    "useItems -> shouldRetry",
  ]);
  const unused = snapshot.nodes.find((node) => node.label === "unused")!;
  assert.deepEqual(
    snapshot.edges.filter((edge) => edge.to === unused.id),
    [],
  );
});
