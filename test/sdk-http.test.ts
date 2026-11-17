import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { npmDeclarations } from "../addons/npm-types/src/index.ts";
import { discordRules } from "../addons/discord/src/index.ts";
import { workboxRules } from "../addons/workbox/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { cloudflareRules } from "../addons/cloudflare/src/index.ts";
import { createHttpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("REST custom transports retain declared SDK origins while overrides and mutations remain explicit", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      type: "module",
      dependencies: { "@discordjs/rest": "1.0.0" },
    }),
    "node_modules/@discordjs/rest/package.json": JSON.stringify({
      name: "@discordjs/rest",
      version: "1.0.0",
      type: "module",
      exports: { ".": { types: "./index.d.ts" } },
    }),
    "node_modules/@discordjs/rest/index.d.ts": `export declare const DefaultRestOptions:{readonly api:'https://provider.example/api'};export declare class REST{constructor(options:any);options:any}`,
    "main.ts": `import{REST}from'@discordjs/rest';
export const standard=new REST({makeRequest:(input,init)=>fetch(input,init)});
export const custom=new REST({api:'https://custom.example',makeRequest:(input,init)=>fetch(input,init)});
export const opaque=new REST({api:unknown,makeRequest:(input,init)=>fetch(input,init)});
export const mutated=new REST({makeRequest:(input,init)=>fetch(input,init)});mutated.options.api=unknown;`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const declarations = npmDeclarations(root, ["@discordjs/rest"]).declarations;
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([discordRules, fetchRules], undefined, [], declarations)],
    resolvers: [createHttpResolver(["https://custom.example"])],
  });
  const boundary = snapshot.nodes.find((node) => node.label === "@discordjs/rest::REST HTTP API")!;
  assert.equal(boundary.properties?.httpOrigin, "https://provider.example");
  assert.equal(boundary.properties?.implementationCaptured, false);
  assert.ok(snapshot.edges.some((edge) => edge.kind === "http" && edge.to === boundary.id));
  assert.ok(
    !snapshot.unresolved.some(
      (gap) => gap.reason === "dynamic-address" && [2, 3].includes(gap.line!),
    ),
  );
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 4));
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 5));
});

test("NavigationRoute requests reach the owning service without inventing runtime route selection", async (t) => {
  const root = await sourceWorkspace({
    "wrangler.json": JSON.stringify({ name: "site", main: "main.ts" }),
    "main.ts": `import{NavigationRoute}from'workbox-routing';
export const navigation=new NavigationRoute(async({request})=>fetch(request));
export default{fetch(request){return new Response('document')}};
export function arbitrary({request}){return fetch(request)}
export function shadow(NavigationRoute){return new NavigationRoute(({request})=>fetch(request))}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([workboxRules, cloudflareRules, fetchRules])],
    resolvers: [createHttpResolver()],
  });
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.kind === "http" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.properties?.httpDispatchBoundary ===
          true,
    ),
  );
  assert.ok(!snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 2));
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 4));
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 5));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.httpDispatchBoundary === true &&
        node.properties.endpointSelectionKnown === false,
    ),
  );
});
