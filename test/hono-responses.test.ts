import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("Hono response protocols follow awaited RPC calls while ordinary objects remain unknown", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{hc}from'hono/client';const client=hc('/');export async function load(){const response=await client.records.$get();await response.json();response.headers.get('ETag');await response.body?.cancel()}export function unknown(response){response.json()}export function promise(){const pending=client.records.$get();pending.json()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const separate of [false, true]) {
    const snapshot = await analyze(root, {
      adapters: [createTypeScriptAdapter(separate ? [] : [honoRules])],
      config: separate
        ? {
            addons: [
              {
                id: "hono",
                command: [process.execPath, resolve("addons/hono/dist/cli.js")],
                extensions: [".ts"],
              },
            ],
          }
        : {},
      allowAddons: true,
    });
    const load = snapshot.nodes.find((node) => node.label === "load")!;
    assert.ok(
      !snapshot.unresolved.some((item) => item.from === load.id && item.reason === "dynamic-call"),
    );
    assert.ok(snapshot.unresolved.some((item) => item.expression === "response.json"));
    assert.ok(snapshot.unresolved.some((item) => item.expression === "pending.json"));
    assert.ok(snapshot.edges.some((edge) => edge.evidence === "hono-response"));
  }
});

test("Hono endpoint aliases and path values reach actual requests in composed and separate analyzers", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{Hono}from'hono';import{hc}from'hono/client';const app=new Hono().post('/records',()=>1);const client=hc('/');const records=client.records;export async function load(){const url=records.$path();return fetch(url,{method:'POST'})}export function rpc(){return records.$post()}let mutable=client.records;export function unknown(){mutable=other;mutable.$post()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const separate of [false, true]) {
    const snapshot = await analyze(root, {
      adapters: [createTypeScriptAdapter(separate ? [] : [honoRules, fetchRules])],
      config: separate
        ? {
            addons: ["hono", "fetch"].map((id) => ({
              id,
              command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
              extensions: [".ts"],
            })),
          }
        : {},
      allowAddons: true,
      resolvers: [httpResolver],
    });
    for (const name of ["load", "rpc"]) {
      const owner = snapshot.nodes.find((node) => node.label === name)!;
      assert.ok(
        snapshot.edges.some(
          (edge) =>
            edge.from === owner.id &&
            snapshot.nodes.find((node) => node.id === edge.to)?.kind === "api",
        ),
        name,
      );
      assert.ok(!snapshot.unresolved.some((item) => item.from === owner.id), name);
    }
    assert.ok(snapshot.unresolved.some((item) => item.expression === "mutable.$post"));
    assert.ok(snapshot.nodes.some((node) => node.properties?.stringValue === "/records"));
  }
});

test("Hono execution context methods require framework declaration ownership", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'hono'{export interface ExecutionContext{waitUntil(value:Promise<unknown>):void;passThroughOnException():void}}`,
  });
  const root = await sourceWorkspace({
    "main.ts": `import type{ExecutionContext as Runtime}from'hono';export function run(ctx:Runtime){ctx.waitUntil(Promise.resolve());ctx.passThroughOnException()}interface ExecutionContext{waitUntil(value:unknown):void}export function unknown(ctx:ExecutionContext){ctx.waitUntil(null)}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [honoRules],
        undefined,
        [],
        [{ name: "hono", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.equal(
    snapshot.edges.filter((edge) => edge.evidence === "hono-execution-context").length,
    2,
  );
  assert.equal(snapshot.unresolved.length, 1);
});
