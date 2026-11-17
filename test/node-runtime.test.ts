import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { nodeDeclarations } from "../addons/node/src/index.ts";
import { cloudflareDeclarations } from "../addons/cloudflare/src/declarations.ts";
import { sourceWorkspace } from "./helpers.ts";

test("optional Node declarations retain runtime boundaries and preserve application shadows", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{createServer}from'node:http';export function serve(){return createServer((request,response)=>{request.headers;response.writeHead(200);response.end(Buffer.from('ok').toString())})}export function run(){Buffer.from('one').toString();process.exitCode=0;process.cwd();setTimeout(()=>run(),10)}export function shadowed(Buffer:{from:()=>void},process:{cwd:()=>void}){Buffer.from();process.cwd()}export function unknown(dispatch:()=>void){dispatch()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const separate of [false, true]) {
    const snapshot = await analyze(root, {
      adapters: [createTypeScriptAdapter([], undefined, [], separate ? [] : nodeDeclarations)],
      config: separate
        ? {
            addons: [
              {
                id: "node",
                command: [process.execPath, resolve("addons/node/dist/cli.js")],
                extensions: [".ts"],
              },
            ],
          }
        : {},
      allowAddons: true,
    });
    for (const label of ["serve", "run", "createServer callback"]) {
      const entry = snapshot.nodes.find((node) => node.label === label)!;
      assert.ok(entry, label);
      assert.ok(!snapshot.unresolved.some((item) => item.from === entry.id), label);
    }
    for (const expression of ["Buffer.from", "process.cwd", "dispatch"])
      assert.ok(
        snapshot.unresolved.some((item) => item.expression === expression),
        expression,
      );
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.properties?.libraryModule === "@types/node" &&
          node.properties.implementationCaptured === false,
      ),
    );
    assert.ok(snapshot.edges.some((edge) => edge.evidence === "callback-reference"));
  }
  assert.throws(
    () =>
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "bad", root, files: ["../outside.d.ts"] }],
      ),
    /inside/,
  );
});

test("conditional SDK producers retain ownership only when every branch is captured", async (t) => {
  const provider = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "example-sdk",
      types: "index.d.ts",
      exports: { ".": { types: "./index.d.ts" } },
    }),
    "index.d.ts": `export interface Validator{allows:(value:unknown)=>boolean}export declare function create():Validator;`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "main.ts": `import{create}from'example-sdk';import type{Validator}from'example-sdk';export function run(flag){const check=flag?create():create();check.allows(1)}export function unknown(flag,input:Validator){const check=flag?create():input;check.allows(1)}`,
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
        [{ name: "example-sdk", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "check.allows").length, 1);
});

test("declaration providers support ESM and CommonJS declaration variants without capturing their bodies", async (t) => {
  const root = await sourceWorkspace({
    "types/esm.d.mts": `export {};declare global{class PlatformClock{static now():number}}`,
    "types/common.d.cts": `export {};declare global{class PlatformCounter{static next():number}}`,
    "main.ts": `export function run(){return PlatformClock.now()+PlatformCounter.next()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    config: { exclude: ["types/**"] },
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [
          {
            name: "example-runtime",
            root: resolve(root, "types"),
            files: ["esm.d.mts", "common.d.cts"],
          },
        ],
      ),
    ],
  });
  assert.equal(snapshot.coverage.files, 1);
  assert.equal(snapshot.unresolved.length, 0);
  assert.ok(snapshot.nodes.some((node) => node.properties?.libraryExport === "PlatformClock.now"));
  assert.ok(
    snapshot.nodes.some((node) => node.properties?.libraryExport === "PlatformCounter.next"),
  );
  assert.ok(snapshot.nodes.every((node) => node.file === "main.ts"));
});

test("external declaration providers resolve imported instance methods without adding runtime implementations", async (t) => {
  const provider = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "example-sdk",
      type: "module",
      exports: { ".": { types: "./index.d.mts" } },
    }),
    "index.d.mts": `export interface Client{read():number}export function create():Client`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      type: "module",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "main.ts": `import{create}from'example-sdk';const client=create();export function run(){return client.read()}export function unknown(client){return client.read()}`,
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
        [{ name: "example-sdk", root: provider, files: ["index.d.mts"] }],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "client.read"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryExport === "Client.read" &&
        node.properties.standardLibrary === false,
    ),
  );
  assert.ok(snapshot.diagnostics.some((item) => item.code === "DECLARED_LIBRARY_CALLS"));
  assert.ok(snapshot.nodes.every((node) => node.file === "main.ts"));
});

test("SDK callable values retain producer ownership while app callback types remain unresolved", async (t) => {
  const provider = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "example-sdk",
      type: "module",
      exports: { ".": { types: "./index.d.mts" } },
    }),
    "index.d.mts": `export interface Inputs{onSave:()=>void;onClose():void}export class Client{change:()=>void;value:string}export function create():Client;export interface Validator{(value:string):boolean}export function schema():Validator`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      type: "module",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "main.ts": `import{create,schema}from'example-sdk';import type{Inputs}from'example-sdk';const client=create();const validate=schema();export function run(){client.change();validate('one')}export function callbacks(props:Inputs){props.onSave();props.onClose();const{onSave}=props;onSave()}`,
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
        [{ name: "example-sdk", root: provider, files: ["index.d.mts"] }],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(snapshot.nodes.some((node) => node.properties?.libraryExport === "Client.change"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.returnedFunction === true && node.properties.libraryExport === "schema",
    ),
  );
  for (const expression of ["props.onSave", "props.onClose", "onSave"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
});

test("selected concrete runtime globals refine ambient any placeholders without refining source shadows", async (t) => {
  const provider = await sourceWorkspace({
    "placeholder.d.ts": `declare var Clock:any`,
    "concrete.d.ts": `interface ClockApi{read():{format():string}}declare var Clock:ClockApi`,
  });
  const root = await sourceWorkspace({
    "main.ts": `export function run(){const value=Clock.read();return value.format()}export function shadow(Clock:any){return Clock.read()}`,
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
        [
          {
            name: "placeholder-runtime",
            root: provider,
            files: ["placeholder.d.ts"],
            standard: true,
          },
          { name: "concrete-runtime", root: provider, files: ["concrete.d.ts"], standard: true },
        ],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "Clock.read").length, 1);
  assert.ok(snapshot.diagnostics.some((item) => item.code === "RUNTIME_DECLARATION_FALLBACK"));
});

test("project-scoped ambient declarations do not merge same-named environment types", async (t) => {
  const root = await sourceWorkspace({
    "a/main.ts": `export function run(env:Env){env.primary.read();env.secondary.read()}`,
    "a/tsconfig.json": `{}`,
    "b/main.ts": `export function run(env:Env){env.secondary.read();env.primary.read()}`,
    "b/tsconfig.json": `{}`,
    "types/a.d.ts": `interface Env{primary:Resource}declare class Resource{read():void}`,
    "types/b.d.ts": `interface Env{secondary:Resource}declare class Resource{read():void}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    config: { projects: [{ root: "a" }, { root: "b" }], exclude: ["types/**"] },
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [
          {
            name: "runtime-a",
            root: resolve(root, "types"),
            files: ["a.d.ts"],
            projects: ["a"],
            standard: true,
          },
          {
            name: "runtime-b",
            root: resolve(root, "types"),
            files: ["b.d.ts"],
            projects: ["b"],
            standard: true,
          },
        ],
      ),
    ],
  });
  assert.equal(snapshot.unresolved.length, 2);
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "a/main.ts" && item.expression === "env.secondary.read",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "b/main.ts" && item.expression === "env.primary.read",
    ),
  );
});

test("Node and Worker runtime declarations retain concrete Buffer operations together", async (t) => {
  const root = await sourceWorkspace({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ES2023", "ES2024.Promise"],
      },
    }),
    "main.ts": `import{Buffer as ImportedBuffer}from'node:buffer';function decode(){const bytes=ImportedBuffer.from('value');return bytes}export function returned(){return decode().readUInt32BE(0)}export function run(){const bytes=Buffer.from('value');ImportedBuffer.from('value').toString();return bytes.toString()}export function encode(bytes:ImportedBuffer){return bytes.readUInt32BE(0)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter([], undefined, [], [...nodeDeclarations, ...cloudflareDeclarations]),
    ],
  });
  assert.equal(snapshot.unresolved.length, 0);
});

test("SDK producer provenance crosses source wrappers, namespace exports, and captured inputs", async (t) => {
  const provider = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "example-sdk",
      exports: { ".": { types: "./index.d.mts" } },
    }),
    "index.d.mts": `export interface Client{read():void}export function create():Client;export function action():()=>void;export interface Inputs{onSave:()=>void}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ dependencies: { "example-sdk": "1.0.0" } }),
    "shared.ts": `import{create,action}from'example-sdk';export const save=action();export function factory(){return create()}`,
    "main.ts": `import*as shared from'./shared.ts';import{create}from'example-sdk';import type{Client,Inputs}from'example-sdk';const client=shared.factory();export function run(){client.read();shared.save();injected(create())}function injected(value:Client){value.read()}export function unknown(props:Inputs){props.onSave()}`,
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
        [{ name: "example-sdk", root: provider, files: ["index.d.mts"] }],
      ),
    ],
  });
  assert.equal(snapshot.unresolved.length, 1);
  assert.equal(snapshot.unresolved[0].expression, "props.onSave");
  assert.ok(snapshot.nodes.some((node) => node.properties?.libraryExport === "Client.read"));
});
