import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("constructors retain source inheritance and selected SDK super boundaries", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare class PlatformBase{constructor(value:string)}`,
  });
  const root = await sourceWorkspace({
    "main.ts": `function persist(){}class Base{constructor(){persist()}}class Child extends Base{constructor(){super()}}export function run(){return new Child()}export class Remote extends PlatformBase{constructor(){super('value')}}`,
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
        [{ name: "example-runtime", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const path = trace(snapshot, run.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "persist" && path.nodes.has(node.id)));
  assert.ok(
    snapshot.nodes.some((node) => node.properties?.libraryExport === "PlatformBase.constructor"),
  );
  assert.equal(snapshot.unresolved.length, 0);
});

test("structural source inputs retain supplied runtime methods without accepting typed application callbacks", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `interface RuntimeBucket{get(key:string):string}declare const platform:{bucket:RuntimeBucket};interface Inputs{onSave:()=>void}`,
  });
  const root = await sourceWorkspace({
    "main.ts": `function read(bucket:{get(key:string):string}){bucket.get('key')}function unknown(inputs:Inputs){inputs.onSave()}export function run(){read(platform.bucket)}`,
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
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "bucket.get"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "inputs.onSave"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryExport === "RuntimeBucket.get" &&
        node.properties.implementationCaptured === false,
    ),
  );
});

test("Promise resolver objects preserve native ownership while array forwarding does not create SDK implementations", async (t) => {
  const provider = await sourceWorkspace({ "index.d.ts": `interface Inputs{onSave:()=>void}` });
  const root = await sourceWorkspace({
    "main.ts": `export function run(){const {resolve,reject}=Promise.withResolvers();resolve(1);reject(2)}export function unknown(input:Inputs){const [save]=[input.onSave].map(value=>value);save()}`,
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
        ["lib.es2024.promise.d.ts"],
        [{ name: "example-sdk", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "save"));
});

test("structural wrappers retain SDK return signatures across chained methods", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `interface Statement{bind(value:string):Statement;run():Promise<void>}interface Database{prepare(query:string):Statement}declare const platform:{db:Database}`,
  });
  const root = await sourceWorkspace({
    "main.ts": `type LocalStatement={bind(value:string):LocalStatement;run():Promise<void>};function execute(db:{prepare(query:string):LocalStatement}){db.prepare('select 1').bind('value').run()}export function run(){execute(platform.db)}export function unknown(db:{prepare(query:string):LocalStatement}){db.prepare('select 1').run()}`,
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
  const execute = snapshot.nodes.find((node) => node.label === "execute")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === execute.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "db.prepare().run"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryExport === "Statement.run" &&
        node.properties.implementationCaptured === false,
    ),
  );
});

test("native Promise executor callbacks are boundaries while application executors remain unknown", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function run(){return new Promise((done,fail)=>{const finish=done;finish(1);fail(new Error('bad'))})}export function shadowed(Promise){return new Promise((resolve)=>resolve(1))}export function unknown(executor){return executor((resolve)=>resolve(1))}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const path = trace(snapshot, run.id, "down");
  for (const name of ["resolve", "reject"])
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.properties?.libraryExport === `Promise executor ${name}` && path.nodes.has(node.id),
      ),
    );
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "resolve").length, 2);
});
