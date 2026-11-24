import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, inspect, trace } from "../src/index.ts";
import { createTypeScriptAdapter, storeContractRules } from "../addons/typescript/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("declared imports remain explicit library boundaries while missing application sources stay unresolved", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "example-sdk": "1.0.0", "@workspace/missing": "workspace:*" },
    }),
    "packages/missing/package.json": JSON.stringify({
      name: "@workspace/missing",
      exports: "./dist/index.js",
    }),
    "main.ts": `import sdk,{format}from'example-sdk';import*as net from'node:net';import{missing}from'@workspace/missing';import{local}from'./missing.ts';import{undeclared}from'unknown-sdk';const alias=format;export function run(){format('SOURCE_ONLY_MARKER');alias();sdk.read();net.createConnection()}const client=sdk.create();export function unknown(key){missing();local();undeclared();client.read();sdk[key]()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  const boundary = snapshot.nodes.find(
    (node) =>
      node.properties?.libraryModule === "example-sdk" &&
      node.properties.libraryExport === "format",
  )!;
  assert.equal(boundary.kind, "external");
  assert.equal(boundary.properties?.implementationCaptured, false);
  assert.equal(
    snapshot.edges.filter((edge) => edge.from === run.id && edge.to === boundary.id).length,
    2,
  );
  for (const expression of ["missing", "local", "undeclared", "client.read", "sdk[computed]"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
  assert.ok(snapshot.nodes.some((node) => node.properties?.libraryModule === "node:net"));
  assert.ok(!JSON.stringify(snapshot).includes("SOURCE_ONLY_MARKER"));
});

test("literal SDK imports retain namespaces and destructured exports without treating missing source as external", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "main.ts": `export async function run(){const {read:load}=await import('example-sdk');load();const sdk=await import('example-sdk');sdk.read()}export async function unknown(key){await import('./missing.ts');await import(key)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryModule === "example-sdk" &&
        node.properties.libraryExport === "read" &&
        node.properties.implementationCaptured === false,
    ),
  );
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "ImportKeyword").length, 2);
});

test("dynamic workspace re-exports retain SDK members and selected virtual modules retain runtime ownership", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'runtime:services'{export const env:{}}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "@workspace/ui": "workspace:*" },
    }),
    "ui/package.json": JSON.stringify({
      name: "@workspace/ui",
      exports: "./index.ts",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "ui/index.ts": `export{notify}from'example-sdk'`,
    "main.ts": `export async function run(){await import('runtime:services');return import('@workspace/ui').then(({notify})=>notify.error())}export function unknown(){return import('unknown:services')}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "example-runtime", root: provider, files: ["index.d.ts"], standard: true }],
      ),
    ],
  });
  assert.equal(snapshot.unresolved.length, 1);
  assert.equal(snapshot.unresolved[0].expression, "ImportKeyword");
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryModule === "example-sdk" &&
        node.properties.libraryExport === "notify.error",
    ),
  );
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryModule === "runtime:services" &&
        node.properties.implementationCaptured === false,
    ),
  );
});

test("library middleware boundaries retain application callbacks as separate inferred paths", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { hono: "4.0.0" } }),
    "main.ts": `import{Hono}from'hono';import{bodyLimit}from'hono/body-limit';function reject(){return audit()}function audit(){return 1}new Hono().use('*',bodyLimit({maxSize:1024,onError:reject})).get('/records',()=>1)`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([honoRules])] });
  const api = snapshot.nodes.find((node) => node.kind === "api")!;
  const path = trace(snapshot, api.id, "down");
  for (const label of ["reject", "audit", "hono/body-limit::bodyLimit"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(
    snapshot.edges.some((edge) => edge.kind === "callback" && edge.confidence === "inferred"),
  );
  assert.equal(snapshot.unresolved.length, 0);
});

test("workspace re-exports retain the actual dependency owner and preserve application exports", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "@workspace/ui": "workspace:*", "@workspace/absent": "workspace:*" },
    }),
    "ui/package.json": JSON.stringify({
      name: "@workspace/ui",
      exports: "./index.ts",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "ui/index.ts": `export {notify} from './notifications.ts';export {read} from './read.ts'`,
    "ui/notifications.ts": `export {toast as notify} from 'example-sdk'`,
    "ui/read.ts": `export function read(){return 1}`,
    "main.ts": `import{notify,read}from'@workspace/ui';import{absent}from'@workspace/absent';export function run(){notify.error('one');notify();read();absent()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  for (const name of ["toast", "toast.error"])
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.properties?.libraryModule === "example-sdk" &&
          node.properties.libraryExport === name,
      ),
      name,
    );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "typescript-symbol" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label === "read",
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "absent"));
  assert.ok(
    !snapshot.unresolved.some((item) =>
      ["notify", "notify.error", "read"].includes(item.expression),
    ),
  );
});

test("library option callbacks retain application behavior without importing library implementations", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "main.ts": `import{configure}from'example-sdk';function persist(){return 1}function reject(){return 2}export function setup(){return configure({onSave:()=>persist(),nested:{onReject:reject},close(){reject()}})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const setup = snapshot.nodes.find((node) => node.label === "setup")!;
  const path = trace(snapshot, setup.id, "down");
  for (const label of ["persist", "reject", "close"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "library-option-reference" &&
        edge.kind === "reference" &&
        edge.confidence === "inferred",
    ),
  );
  assert.equal(snapshot.unresolved.length, 0);
});

test("function literals passed to a library call receive the callbacks its own types declare", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'tasks'{export type Reject<L>=(error:L)=>void;export type Resolve<R>=(value:R)=>void;export function Task<L,R>(computation:(reject:Reject<L>,resolve:Resolve<R>)=>void):unknown}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { tasks: "1.0.0" } }),
    "main.ts": `import{Task}from'tasks';export function load(url:string){return Task<Error,string>((reject,resolve)=>{if(url)resolve(url);else reject(new Error())})}export function typed(){return Task((reject:(error:unknown)=>void)=>reject(1))}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "tasks", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  // Application-typed parameters still need source evidence.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.expression}`),
    ["reject"],
  );
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const callbacks = snapshot.edges
    .filter((edge) => edge.kind === "library")
    .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!)
    .filter((node) => node.properties?.runtimeProvidedInput === true && node.file === load.file)
    .map((node) => node.label)
    .sort();
  assert.deepEqual(callbacks, [
    "tasks::Task callback parameter 0",
    "tasks::Task callback parameter 1",
  ]);
});

test("library wrappers typed as the function they wrap return a library callable", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'timing'{export function delay<F extends(...args:any[])=>any>(fn:F,wait?:number):F&{clear():void};export function lookup<T>(key:string):T}
declare module 'pause'{namespace wrap{const pause:typeof wrap}function wrap<A extends Function>(f:A,wait?:number):A&{clear():void}&{flush():void};export=wrap}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { pause: "1.0.0", timing: "1.0.0" },
    }),
    "main.ts": `import{delay,lookup}from'timing';
export class Manager{run:(value:number)=>void;constructor(wait:number){this.run=delay((value:number)=>{},wait)}start(){this.run(0)}}
export class Swapped{run:(value:number)=>void;constructor(wait:number){this.run=delay((value:number)=>{},wait)}start(){this.run(0)}swap(other:(value:number)=>void){this.run=other}}
export function local(){const go=delay((value:string)=>{},10);go('a');const found=lookup<()=>void>('key');found()}
export class Base{run:(value:number)=>void;constructor(wait:number){this.run=delay((value:number)=>{},wait)}start(){this.run(0)}}
export class Derived extends Base{swap(other:(value:number)=>void){this.run=other}}
import{pause}from'pause';export class Scroll{sync:(x:number)=>void;constructor(){this.sync=pause((x:number)=>{},5)}go(){this.sync(1)}}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "timing", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  // Fields reassigned by the class or a subclass, and a value typed by an unrelated type
  // parameter, keep their gaps.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    ["3:ThisKeyword.run", "4:found", "5:ThisKeyword.run"],
  );
  assert.equal(
    snapshot.nodes.filter((node) => node.label === "timing::delay returned callable").length,
    2,
  );
  assert.ok(snapshot.nodes.some((node) => node.label === "pause::pause returned callable"));
});

test("configured store contracts turn untyped client calls into store reads and writes", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "example-cache": "1.0.0" },
    }),
    "cache.ts": `import createCache from "example-cache";
let client: ReturnType<typeof createCache>;
export const cache = () => {
  if (client === undefined) client = createCache({ host: "localhost" });
  return client;
};`,
    "main.ts": `import { cache } from "./cache";
import { shared } from "example-cache";
export async function save(key: string, value: string) { await cache().set(key, value); }
export async function load(key: string) { const store = cache(); return store.get(key); }
export function forget(key: string) { shared.del(key); }
export function expire(key: string) { return cache().ttl(key); }
export function remember(key: string) { return cache().cacheEntry(key)(60); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const contracts = [
    {
      module: "example-cache",
      store: "cache",
      operations: { get: "read", set: "write", del: "delete", "cache*": "write" },
    },
  ];
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([(c) => storeContractRules(c, contracts)])],
  });
  const store = snapshot.nodes.find((node) => node.kind === "store")!;
  assert.equal(store.label, "cache");
  assert.equal(store.projectId, "project:.");
  assert.equal(store.properties?.storage, "key-value");
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.to === store.id)
      .map((edge) => [snapshot.nodes.find((node) => node.id === edge.from)!.label, edge.kind])
      .sort(),
    [
      ["forget", "delete"],
      ["load", "read"],
      ["remember", "write"],
      ["save", "write"],
    ],
  );
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.expression}:${row.reason}`),
    ["cache().ttl:missing-dependency-types:example-cache"],
  );
  const invalid = [{ module: "example-cache", store: "cache", operations: { get: "scan" } }];
  await assert.rejects(
    analyze(root, {
      adapters: [createTypeScriptAdapter([(c) => storeContractRules(c, invalid)])],
    }),
    /Invalid store contract/,
  );
});

test("a configured store shared by several projects adds no dependency between them", async (t) => {
  const root = await sourceWorkspace({
    "one/package.json": JSON.stringify({ name: "one", dependencies: { "example-cache": "1.0.0" } }),
    "one/main.ts": `import cache from "example-cache"; export const read = (key: string) => cache.get(key);`,
    "two/package.json": JSON.stringify({ name: "two", dependencies: { "example-cache": "1.0.0" } }),
    "two/main.ts": `import cache from "example-cache"; export const write = (key: string) => cache.set(key, 1);`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const contracts = [
    { module: "example-cache", store: "cache", operations: { get: "read", set: "write" } },
  ];
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([(c) => storeContractRules(c, contracts)])],
  });
  assert.equal(
    snapshot.edges.filter((edge) => edge.evidence === "configured-store-contract").length,
    2,
  );
  assert.deepEqual(inspect(snapshot).codeDependencies, []);
});

test("functions exported under another name record that name", async (t) => {
  const root = await sourceWorkspace({
    "lib.ts": `function implementation() { return 1; }
function other() { return 2; }
export { implementation as publicName, implementation as alias, other };`,
    "main.ts": `import { publicName } from "./lib"; export const run = () => publicName();`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.deepEqual(
    snapshot.nodes
      .filter((node) => ["implementation", "other"].includes(node.label))
      .map((node) => [node.label, node.properties?.exportedAs]),
    [
      ["implementation", "publicName, alias"],
      ["other", undefined],
    ],
  );
});
