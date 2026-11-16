import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("fetch follows Request and URL aliases, clones, and ordered method overrides", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import {Hono} from 'hono'; const app=new Hono().post('/items',()=>1).patch('/items',()=>2).delete('/items',()=>3);
const address=new URL('/items','https://api.example');const options={method:'POST'} as const;const request=new Request(address,options);
export function create(){return fetch(request.clone())}
export function update(){return globalThis.fetch(new Request(request,{...options,method:'PATCH'}))}
export function remove(){const send=fetch;return send(request,{...options,method:'DELETE'})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, honoRules])],
    resolvers: [httpResolver],
    config: {
      services: [{ root: ".", name: "api", addresses: { http: ["https://api.example"] } }],
    },
  });
  for (const [name, method] of [
    ["create", "POST"],
    ["update", "PATCH"],
    ["remove", "DELETE"],
  ]) {
    const owner = snapshot.nodes.find((node) => node.label === name)!;
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.from === owner.id &&
          snapshot.nodes.find((node) => node.id === edge.to)?.endpoint?.method === method,
      ),
    );
  }
  assert.ok(!snapshot.unresolved.some((item) => item.reason === "endpoint-not-found"));
});

test("opaque requests and init spreads retain unknown methods and shadowed constructors are not evaluated", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import {Hono} from 'hono';const app=new Hono().get('/items',()=>1).post('/items',()=>2);
export function opaque(request,options){fetch(request);fetch('/items',options);fetch('/items',{method:'POST',...options})}
export function shadow(Request){return fetch(new Request('/items',{method:'POST'}))}
export function qualified(globalThis){return globalThis.fetch('/items')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, honoRules])],
    resolvers: [httpResolver],
  });
  assert.equal(
    snapshot.edges.filter(
      (edge) =>
        edge.kind === "http" && snapshot.nodes.find((node) => node.id === edge.to)?.kind === "api",
    ).length,
    0,
  );
  assert.ok(
    snapshot.nodes.some((node) => node.kind === "boundary" && node.label === "UNKNOWN /items"),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "globalThis.fetch"));
});
