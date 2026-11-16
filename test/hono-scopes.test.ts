import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { sqlRules } from "../addons/sql/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("RPC types disambiguate separate app factories sharing routes and a common base", async (t) => {
  const root = await sourceWorkspace({
    "service/package.json": JSON.stringify({
      name: "@example/service",
      exports: {
        "./client": { types: "./build/service/types.d.ts" },
        "./*": { types: "./build/service/*.d.ts" },
      },
    }),
    "service/tsconfig.types.json": JSON.stringify({
      compilerOptions: { declaration: true, rootDir: "..", outDir: "build" },
      include: ["types.ts"],
    }),
    "service/build/service/types.d.ts": "export {};",
    "service/public.ts":
      "import {Hono} from 'hono';export const routes=new Hono().get('/me',()=> 'public');",
    "service/staff.ts":
      "import {Hono} from 'hono';export const routes=new Hono().get('/me',()=> 'staff').get('/restricted',()=> 'staff');",
    "service/apps.ts": `import {Hono} from 'hono';import {routes as users} from './public.ts';import {routes as staff} from './staff.ts';
function base(){return new Hono().get('/health',()=> 'ready')}
function createUsers(){return base().route('/api',users)}
function createStaff(){return base().route('/api',staff)}
export type UsersApp=ReturnType<typeof createUsers>;
export type StaffApp=ReturnType<typeof createStaff>;`,
    "service/types.ts": `import type {ApplyGlobalResponse as Enhance} from 'hono/client';import type {UsersApp,StaffApp} from './apps.ts';export type Users=Enhance<UsersApp,{}>;export type Staff=Enhance<StaffApp,{}>;`,
    "ui/client.ts": `import {hc} from 'hono/client';import type {Users} from '@example/service/client';import type {Staff} from '@example/service/types';const users=hc<Users>('/');const staff=hc<Staff>('/');export function loadUsers(){return users.api.me.$get()}export function loadStaff(){return staff.api.me.$get()}export function missing(){return users.api.restricted.$get()}export function unknown(){return fetch('/api/me')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, fetchRules])],
    resolvers: [httpResolver],
  });
  const users = snapshot.nodes.find((node) => node.label === "loadUsers")!;
  const staff = snapshot.nodes.find((node) => node.label === "loadStaff")!;
  const usersPath = trace(snapshot, users.id, "down");
  const staffPath = trace(snapshot, staff.id, "down");
  const apis = snapshot.nodes.filter(
    (node) => node.kind === "api" && node.endpoint?.path === "/api/me",
  );
  assert.equal(apis.length, 2);
  assert.ok(apis.some((node) => node.file === "service/public.ts" && usersPath.nodes.has(node.id)));
  assert.ok(apis.some((node) => node.file === "service/staff.ts" && staffPath.nodes.has(node.id)));
  assert.ok(!apis.some((node) => node.file === "service/staff.ts" && usersPath.nodes.has(node.id)));
  assert.ok(
    !apis.some((node) => node.file === "service/public.ts" && staffPath.nodes.has(node.id)),
  );
  assert.equal(
    snapshot.edges.filter(
      (edge) =>
        edge.evidence === "hono-rpc-type" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.kind === "api",
    ).length,
    2,
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.expression.includes("/api/restricted") && item.reason === "endpoint-not-found",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.expression.includes("/api/me") && item.reason.startsWith("ambiguous-endpoint"),
    ),
  );
  const executable = await analyze(root, {
    allowAddons: true,
    config: {
      addons: ["typescript", "hono", "fetch"].map((id) => ({
        id,
        command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
        extensions: [".ts"],
        discovery: id === "typescript",
      })),
      resolvers: [
        { protocol: "http", command: [process.execPath, resolve("addons/http/dist/cli.js")] },
      ],
    },
  });
  const executablePath = trace(executable, users.id, "down");
  assert.ok(
    apis.some((node) => node.file === "service/public.ts" && executablePath.nodes.has(node.id)),
  );
  assert.ok(
    !apis.some((node) => node.file === "service/staff.ts" && executablePath.nodes.has(node.id)),
  );
});

test("returned middleware handlers retain database paths and context operations use declaration identity", async (t) => {
  const root = await sourceWorkspace({
    "app.ts": `import {Hono} from 'hono';
function audit(){return db.prepare('SELECT * FROM audit_records').all()}
function middleware(){return (context,next)=>{audit();context.set('checked',true);return next()}}
const app=new Hono().use('*',middleware()).get('/records',context=>context.json([1,2].map(value=>value+1)));
function recursive(){return recursive()}
app.get('/cycle',recursive());
export function unrelated(){const object={json:()=>unknownOperation()};return object.json()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, sqlRules])],
  });
  const entry = snapshot.nodes.find(
    (node) => node.kind === "api" && node.endpoint?.path === "/records",
  )!;
  const path = trace(snapshot, entry.id, "down");
  assert.ok(
    snapshot.nodes.some(
      (node) => node.kind === "store" && node.label === "audit_records" && path.nodes.has(node.id),
    ),
  );
  assert.ok(
    !snapshot.unresolved.some(
      (item) => item.expression === "context.json" || item.expression === "context.set",
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "unknownOperation"));
  assert.ok(snapshot.unresolved.some((item) => item.reason === "cyclic-handler-factory"));
});

test("source middleware aliases expose Hono identity helper bodies while library handlers remain uncertain", async (t) => {
  const root = await sourceWorkspace({
    "app.ts": `import {Hono} from 'hono';import {createMiddleware as define} from 'hono/factory';import {bodyLimit} from 'hono/body-limit';const check=define(async(context,next)=>{db.prepare('SELECT * FROM permissions').all();return next()});function factory(){return define((context,next)=>next())}const app=new Hono().use('*',check,factory(),bodyLimit({maxSize:1000})).get('/records',context=>context.json([]));`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, sqlRules])],
  });
  const api = snapshot.nodes.find((node) => node.kind === "api")!;
  const path = trace(snapshot, api.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "permissions" && path.nodes.has(node.id)));
  assert.ok(
    !snapshot.unresolved.some(
      (item) => item.expression === "check" || item.expression.startsWith("define"),
    ),
  );
  assert.ok(
    snapshot.unresolved.some((item) => item.reason === "external-route-handler:hono/body-limit"),
  );
});

test("Hono dispatch exposes only the mounted app's possible route handlers", async (t) => {
  const root = await sourceWorkspace({
    "app.ts": `import {Hono} from 'hono';const publicApp=new Hono().get('/records',()=>db.prepare('SELECT * FROM records').all());const privateApp=new Hono().get('/private',()=>db.prepare('SELECT * FROM secrets').all());export function handle(request){return publicApp.fetch(request)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, sqlRules])],
  });
  const owner = snapshot.nodes.find((node) => node.label === "handle")!;
  const path = trace(snapshot, owner.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "records" && path.nodes.has(node.id)));
  assert.ok(!snapshot.nodes.some((node) => node.label === "secrets" && path.nodes.has(node.id)));
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.from === owner.id &&
        edge.evidence === "hono-router-dispatch" &&
        edge.confidence === "inferred",
    ),
  );
});
