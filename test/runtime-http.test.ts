import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { tanstackRules } from "../addons/tanstack/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { createHttpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";
import { npmDeclarations } from "../addons/npm-types/src/index.ts";

test("Hono transports retain both isomorphic implementations and forwarded HTTP inputs", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      type: "module",
      dependencies: { "@tanstack/react-start": "1.0.0" },
    }),
    "node_modules/@tanstack/react-start/package.json": JSON.stringify({
      name: "@tanstack/react-start",
      version: "1.0.0",
      type: "module",
      exports: { ".": { types: "./index.d.ts" } },
    }),
    "node_modules/@tanstack/react-start/index.d.ts": `export declare function createIsomorphicFn():{server(fn:typeof fetch):{client(fn:typeof fetch):typeof fetch}}`,
    "main.ts": `import{hc}from'hono/client';import{createIsomorphicFn}from'@tanstack/react-start';
function observe(input,init){return fetch(input,init)}
const transport:typeof fetch=createIsomorphicFn().server(input=>fetch(input)).client((input,init)=>observe(input,init));
export const client=hc('https://service.example',{fetch:transport});
const local=createIsomorphicFn().server(()=>1).client(()=>2);export function run(){return local()}
export function sourceCaller(){return transport('https://caller.example/items')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [honoRules, tanstackRules, fetchRules],
        undefined,
        ["lib.esnext.d.ts", "lib.dom.d.ts"],
        npmDeclarations(root, ["@tanstack/react-start"]).declarations,
      ),
    ],
    resolvers: [createHttpResolver(["https://service.example", "https://caller.example"])],
  });
  assert.equal(
    snapshot.nodes.filter((node) => node.properties?.valueType === "http-input").length,
    2,
  );
  assert.ok(!snapshot.unresolved.some((gap) => gap.reason === "dynamic-address"));
  assert.ok(snapshot.edges.filter((edge) => edge.kind === "http").length >= 2);
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.kind === "http" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label.includes("caller.example"),
    ),
  );
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.equal(
    snapshot.edges.filter((edge) => edge.from === run.id && edge.kind === "call").length,
    2,
  );
});

test("opaque or shadowed isomorphic builders do not create runtime transport inputs", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{hc}from'hono/client';import{createIsomorphicFn}from'@tanstack/react-start';
declare const opaque:any;const transport=createIsomorphicFn().server(opaque).client(input=>fetch(input));
export const client=hc('https://service.example',{fetch:transport});
function shadow(createIsomorphicFn){return createIsomorphicFn().server(x=>x).client(input=>fetch(input))}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, tanstackRules, fetchRules])],
    resolvers: [createHttpResolver(["https://service.example"])],
  });
  assert.equal(
    snapshot.nodes.filter((node) => node.properties?.valueType === "http-input").length,
    0,
  );
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address"));
});
