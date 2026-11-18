import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { tanstackRules } from "../addons/tanstack/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("awaited native Promise.all follows literal positions, re-exports, and forwarded SDK values", async (t) => {
  const provider = await sourceWorkspace({
    "package.json": '{"name":"schema-sdk","exports":{".":{"types":"./index.d.mts"}}}',
    "index.d.mts": "export function schema(): () => void;",
  });
  const root = await sourceWorkspace({
    "package.json": '{"type":"module","dependencies":{"schema-sdk":"1.0.0"}}',
    "data.ts": "export function lookup(){return 1}",
    "registry.ts":
      "import {schema} from 'schema-sdk';export const rule=schema();export {lookup as load} from './data.ts'",
    "main.ts": `
function invoke(callback:typeof import('./registry.ts').rule){ callback() }
export async function run(){
  const [, {load: read, rule}] = await Promise.all([0, import('./registry.ts')] as const);
  read();invoke(rule)
}
export async function shadow(Promise:PromiseConstructor){
  const [{load}]=await Promise.all([import('./registry.ts')]);load()
}
export async function variadic(inputs: unknown[]){
  const [{load}]=await Promise.all([...inputs,import('./registry.ts')]);load()
}
export async function opaque(path:string){
  const [{load}]=await Promise.all([import(path)]);load()
}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    await rm(provider, { recursive: true, force: true, maxRetries: 5 });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "schema-sdk", root: provider, files: ["index.d.mts"] }],
      ),
    ],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const invoke = snapshot.nodes.find((node) => node.label === "invoke")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id || item.from === invoke.id));
  const path = trace(snapshot, run.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "lookup" && path.nodes.has(node.id)));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryModule === "schema-sdk" &&
        node.properties?.returnedFunction === true &&
        node.properties?.implementationCaptured === false &&
        path.nodes.has(node.id),
    ),
  );
  for (const label of ["shadow", "variadic", "opaque"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === owner.id && item.expression === "load"),
      label,
    );
  }
});

test("TanStack server entry imports retain the supplied fetch body and reject local lookalikes", async (t) => {
  const root = await sourceWorkspace({
    "package.json": '{"type":"module","dependencies":{"@tanstack/react-start":"1.0.0"}}',
    "entry.ts": `import {createServerEntry} from '@tanstack/react-start/server-entry';
export default createServerEntry({fetch(){return retained()}});
function retained(){return 1}`,
    "custom.ts": `declare function createServerEntry(entry: unknown): unknown;
export default createServerEntry({fetch(){return 2}})`,
    "main.ts": `export async function run(){const {default: handler}=await import('./entry.ts');return handler.fetch()}
export async function unknown(){const {default: handler}=await import('./custom.ts');return handler.fetch()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([tanstackRules])] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const unknown = snapshot.nodes.find((node) => node.label === "unknown")!;
  const path = trace(snapshot, run.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "retained" && path.nodes.has(node.id)));
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.from === unknown.id && item.expression === "handler.fetch",
    ),
  );
});
