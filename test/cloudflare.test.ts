import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { cloudflareRules } from "../addons/cloudflare/src/index.ts";
import { sqlRules } from "../addons/sql/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("finite computed RPC methods retain every configured destination while opaque keys remain unknown", async (t) => {
  const root = await sourceWorkspace({
    "caller/wrangler.jsonc": JSON.stringify({
      name: "caller",
      main: "main.ts",
      services: [{ binding: "REMOTE", service: "receiver" }],
    }),
    "caller/main.ts": `export function invoke(env,operation:'read'|'write'){return env.REMOTE[operation]()}export function unknown(env,operation:string){return env.REMOTE[operation]()}`,
    "receiver/wrangler.jsonc": JSON.stringify({ name: "receiver", main: "main.ts" }),
    "receiver/main.ts": `import{WorkerEntrypoint}from'cloudflare:workers';export default class extends WorkerEntrypoint{read(){return 1}write(){return 2}}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([cloudflareRules])] });
  const invoke = snapshot.nodes.find((node) => node.label === "invoke")!;
  const path = trace(snapshot, invoke.id, "down");
  for (const method of ["read", "write"])
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.kind === "api" && node.endpoint?.method === method && path.nodes.has(node.id),
      ),
    );
  assert.ok(!snapshot.unresolved.some((item) => item.from === invoke.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "env.REMOTE[computed]"));
});

test("caller-owned bindings connect RPC and Durable Object stubs to exported source methods", async (t) => {
  const root = await sourceWorkspace({
    "portal/wrangler.jsonc": `{"name":"portal","main":"main.ts","services":[{"binding":"REMOTE","service":"one"}],"durable_objects":{"bindings":[{"name":"COUNTERS","class_name":"Counter","script_name":"two"}]}}`,
    "portal/main.ts": `export function load(env){const remote=env.REMOTE;return remote.status()}export function increment(env){const stub=env.COUNTERS.getByName('shared');return stub.increment()}export function missing(env){return env.REMOTE.secret()}export function local(){const env={REMOTE:{status:()=>42}};return env.REMOTE.status()}export function ordinary(env){env.LIMITER.limit();return env.GREETING.trim()}`,
    "staff/wrangler.json": JSON.stringify({
      name: "staff",
      main: "main.ts",
      services: [{ binding: "REMOTE", service: "two", entrypoint: "Staff" }],
    }),
    "staff/main.ts": `export function inspect(env){return env.REMOTE.status()}`,
    "one/wrangler.json": JSON.stringify({ name: "one", main: "main.ts" }),
    "one/main.ts": `import {WorkerEntrypoint} from 'cloudflare:workers';export default class extends WorkerEntrypoint {status(){return db.prepare('SELECT * FROM public_records').all()} #secret(){return 0} private internal(){return 0} static local(){return 1} alarm(){return 2} dup(){return 3}}`,
    "two/wrangler.jsonc": `{"name":"two","main":"main.ts",/* metadata never executes */"durable_objects":{"bindings":[]}}`,
    "two/main.ts": `import {WorkerEntrypoint} from 'cloudflare:workers';export {Counter} from './counter.ts';export class Staff extends WorkerEntrypoint {status(){return db.prepare('SELECT * FROM staff_records').all()}}`,
    "two/counter.ts": `import {DurableObject as Stateful} from 'cloudflare:workers';export class Counter extends Stateful {increment(){return db.prepare('UPDATE counters SET value=1').run()}}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([cloudflareRules, sqlRules])],
  });
  for (const [owner, table, unexpected] of [
    ["load", "public_records", "staff_records"],
    ["inspect", "staff_records", "public_records"],
    ["increment", "counters", "staff_records"],
  ]) {
    const from = snapshot.nodes.find((node) => node.label === owner)!;
    const path = trace(snapshot, from.id, "down");
    assert.ok(
      snapshot.nodes.some(
        (node) => node.kind === "store" && node.label === table && path.nodes.has(node.id),
      ),
      `${owner} reaches ${table}`,
    );
    assert.ok(!snapshot.nodes.some((node) => node.label === unexpected && path.nodes.has(node.id)));
  }
  assert.ok(
    !snapshot.nodes.some(
      (node) => node.kind === "api" && /secret|alarm|dup|local/.test(node.label),
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) =>
        item.expression === "REMOTE.secret" && item.reason === "cloudflare-entrypoint-not-found",
    ),
  );
  const local = snapshot.nodes.find((node) => node.label === "local")!;
  assert.ok(!snapshot.edges.some((edge) => edge.from === local.id && edge.kind === "rpc"));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "durable-object-rpc"));
  assert.ok(
    snapshot.nodes.some((node) => node.kind === "api" && node.label === "default.internal"),
  );
  assert.ok(snapshot.diagnostics.some((item) => item.code === "CLOUDFLARE_TYPE_ONLY_VISIBILITY"));
  const ordinary = snapshot.nodes.find((node) => node.label === "ordinary")!;
  assert.ok(!snapshot.edges.some((edge) => edge.from === ordinary.id && edge.kind === "rpc"));
  const executable = await analyze(root, {
    allowAddons: true,
    config: {
      addons: ["typescript", "cloudflare", "sql"].map((id) => ({
        id,
        command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
        extensions: [".ts"],
        discovery: id === "typescript",
      })),
    },
  });
  const caller = executable.nodes.find((node) => node.label === "increment")!;
  const reachable = trace(executable, caller.id, "down");
  assert.ok(
    executable.nodes.some((node) => node.label === "counters" && reachable.nodes.has(node.id)),
  );
});

test("configured binding fetch outranks unrelated URL matches and ambiguous bindings remain unresolved", async (t) => {
  const root = await sourceWorkspace({
    "client/wrangler.json": JSON.stringify({
      name: "client",
      main: "main.ts",
      services: [
        { binding: "BACKEND", service: "backend" },
        { binding: "DUPLICATE", service: "backend" },
        { binding: "DUPLICATE", service: "other" },
      ],
    }),
    "client/main.ts": `export function load(env){return env.BACKEND.fetch(new Request('https://routing.example/items',{method:'POST'}))}export function ambiguous(env){return env.DUPLICATE.fetch('/items')}`,
    "api/wrangler.json": JSON.stringify({ name: "backend", main: "main.ts" }),
    "api/main.ts": `import {Hono} from 'hono';const app=new Hono().post('/items',()=>1);`,
    "other/wrangler.json": JSON.stringify({ name: "other", main: "main.ts" }),
    "other/main.ts": `import {Hono} from 'hono';const app=new Hono().post('/items',()=>2).get('/items',()=>3);`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([cloudflareRules, honoRules])],
    resolvers: [httpResolver],
    config: {
      projects: [{ root: "client" }, { root: "api" }, { root: "other" }],
      services: [
        { root: "api", name: "internal" },
        { root: "other", name: "other", addresses: { http: ["https://routing.example"] } },
      ],
    },
  });
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const path = trace(snapshot, load.id, "down");
  assert.ok(
    snapshot.nodes.some(
      (node) => node.file === "api/main.ts" && node.kind === "api" && path.nodes.has(node.id),
    ),
  );
  assert.ok(
    !snapshot.nodes.some((node) => node.file === "other/main.ts" && path.nodes.has(node.id)),
  );
  const ambiguous = snapshot.nodes.find((node) => node.label === "ambiguous")!;
  const uncertain = trace(snapshot, ambiguous.id, "down");
  assert.ok(!snapshot.nodes.some((node) => node.kind === "api" && uncertain.nodes.has(node.id)));
});

test("unsupported and oversized child configurations do not inherit a parent's RPC bindings", async (t) => {
  const root = await sourceWorkspace({
    "wrangler.json": JSON.stringify({
      name: "parent",
      main: "main.ts",
      services: [{ binding: "REMOTE", service: "api" }],
    }),
    "main.ts": "export function parent(env){return env.REMOTE.status()}",
    "script/cloudflare.config.ts": "throw new Error('TARGET_CODE_EXECUTED');",
    "script/main.ts": "export function scripted(env){return env.REMOTE.status()}",
    "toml/wrangler.toml": "name='child'\nmain='main.ts'",
    "toml/main.ts": "export function legacy(env){return env.REMOTE.status()}",
    "oversized/wrangler.json": " ".repeat(1024 * 1024 + 1),
    "oversized/main.ts": "export function oversized(env){return env.REMOTE.status()}",
    "api/wrangler.json": JSON.stringify({ name: "api", main: "main.ts" }),
    "api/main.ts":
      "import {WorkerEntrypoint} from 'cloudflare:workers';export default class extends WorkerEntrypoint {status(){return 1}}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([cloudflareRules])] });
  const parent = snapshot.nodes.find((node) => node.label === "parent")!;
  assert.ok(snapshot.edges.some((edge) => edge.from === parent.id && edge.kind === "rpc"));
  for (const label of ["scripted", "legacy", "oversized"]) {
    const child = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(!snapshot.edges.some((edge) => edge.from === child.id && edge.kind === "rpc"));
  }
  assert.ok(snapshot.diagnostics.some((item) => item.code === "CLOUDFLARE_CONFIG_UNSUPPORTED"));
  assert.ok(snapshot.diagnostics.some((item) => item.code === "CLOUDFLARE_CONFIG"));
});
