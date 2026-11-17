import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { betterAuthRules } from "../addons/better-auth/src/index.ts";
import { milkdownRules } from "../addons/milkdown/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("provider registry arrays retain mapped SDK members and appended source implementations", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'better-auth'{export interface OAuthProvider{getUserInfo():unknown}export interface Plugin{init(context:{socialProviders:OAuthProvider[]}):{context:{socialProviders:OAuthProvider[]}}}export function betterAuth(options:{plugins:Plugin[]}):unknown}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "better-auth": "1.0.0" },
    }),
    "main.ts": `import{betterAuth}from'better-auth';import type{Plugin}from'better-auth';const extra={getUserInfo(){return null}};const first:Plugin={init(ctx){return{context:{socialProviders:[...ctx.socialProviders.map(provider=>provider),extra]}}}};const second:Plugin={init(ctx){return{context:{socialProviders:ctx.socialProviders.map(provider=>{provider.getUserInfo();return provider})}}}};betterAuth({plugins:[first,second]})`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [betterAuthRules],
        undefined,
        [],
        [{ name: "better-auth", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "provider.getUserInfo"));
  const target = snapshot.nodes.find(
    (node) => node.kind === "function" && node.label === "getUserInfo",
  )!;
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.to === target.id && edge.evidence === "typescript-source-value",
    ),
  );
});

test("mutated provider inputs and mixed application invocations preserve registry uncertainty", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'better-auth'{export interface OAuthProvider{getUserInfo():unknown}export interface Plugin{init(context:{socialProviders:OAuthProvider[]}):{context:{socialProviders:OAuthProvider[]}}}export function betterAuth(options:{plugins:Plugin[]}):unknown}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "better-auth": "1.0.0" },
    }),
    "main.ts": `import{betterAuth}from'better-auth';import type{Plugin,OAuthProvider}from'better-auth';function change(provider:OAuthProvider){provider.getUserInfo=()=>null}const plugin:Plugin={init(ctx){return{context:{socialProviders:ctx.socialProviders.map(provider=>{change(provider);provider.getUserInfo();return provider})}}}};function mapper(provider:OAuthProvider){provider.getUserInfo();return provider}const mixed:Plugin={init(ctx){return{context:{socialProviders:ctx.socialProviders.map(mapper)}}}};betterAuth({plugins:[plugin]});betterAuth({plugins:[mixed]});export function run(){mapper({getUserInfo:()=>null})}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [betterAuthRules],
        undefined,
        [],
        [{ name: "better-auth", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(snapshot.unresolved.some((item) => item.reason === "mixed-runtime-callback-input"));
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.expression === "provider.getUserInfo" && item.reason === "dynamic-call",
    ),
  );
});

test("registered provider maps retain SDK methods and earlier source overrides while opaque predecessors remain unknown", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'better-auth'{export interface OAuthProvider{getUserInfo():unknown;createAuthorizationURL():unknown}export interface Plugin{init(context:{socialProviders:OAuthProvider[]}):{context:{socialProviders:OAuthProvider[]}}}export function betterAuth(options:{plugins:Plugin[]}):unknown}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "better-auth": "1.0.0" },
    }),
    "main.ts": `import{betterAuth}from'better-auth';import type{Plugin,OAuthProvider}from'better-auth';function previous():Plugin{return{init(ctx){return{context:{socialProviders:ctx.socialProviders.map(provider=>({...provider,getUserInfo(){return 'source'}}))}}}}}function wrap(provider:OAuthProvider){return{...provider,createAuthorizationURL(){return provider.createAuthorizationURL()}}}function observed():Plugin{return{init(ctx){return{context:{socialProviders:ctx.socialProviders.map(provider=>{const wrapped=wrap(provider);return{...wrapped,getUserInfo(){return wrapped.getUserInfo()}}})}}}}}betterAuth({plugins:[previous(),observed()]});function unknownPlugin():Plugin{return{init(ctx){return{context:{socialProviders:ctx.socialProviders.map(provider=>{provider.getUserInfo();return provider})}}}}}export function unknown(input){betterAuth({plugins:[...input,unknownPlugin()]})}export function ordinary(provider:OAuthProvider){provider.getUserInfo()}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [betterAuthRules],
        undefined,
        [],
        [{ name: "better-auth", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "wrapped.getUserInfo"));
  assert.ok(
    !snapshot.unresolved.some((item) => item.expression === "provider.createAuthorizationURL"),
  );
  assert.equal(
    snapshot.unresolved.filter((item) => item.expression === "provider.getUserInfo").length,
    2,
  );
  const forwarded = snapshot.edges.filter((edge) => edge.evidence === "typescript-source-value");
  assert.ok(
    forwarded.some((edge) =>
      snapshot.nodes.some(
        (node) => node.id === edge.to && node.kind === "function" && node.label === "getUserInfo",
      ),
    ),
  );
});

test("Better Auth callback contracts preserve runtime operations and reject SDK-typed application callbacks", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'better-auth/api'{export interface Context{redirect(value:string):unknown;onSave:()=>void;context:{logger:{warn(value:string):void};internalAdapter:{createAccount():unknown}}}export function createAuthMiddleware(callback:(context:Context)=>unknown):unknown}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "better-auth": "1.0.0" },
    }),
    "main.ts": `import{createAuthMiddleware}from'better-auth/api';import type{Context}from'better-auth/api';createAuthMiddleware(ctx=>{const redirect=ctx.redirect;redirect('/login');ctx.context.logger.warn('failed');ctx.context.internalAdapter.createAccount();ctx.onSave()});export function application(ctx:Context){ctx.redirect('/app')}export function shadow(createAuthMiddleware){createAuthMiddleware(ctx=>ctx.redirect('/shadow'))}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [betterAuthRules],
        undefined,
        [],
        [{ name: "better-auth", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(
    !snapshot.unresolved.some((item) =>
      ["redirect", "ctx.context.logger.warn", "ctx.context.internalAdapter.createAccount"].includes(
        item.expression,
      ),
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "ctx.onSave"));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "ctx.redirect").length, 2);
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.runtimeProvidedInput === true &&
        node.properties.implementationCaptured === false,
    ),
  );
});

test("Milkdown contracts distinguish previous schemas and position callbacks from configured render functions", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module '@milkdown/kit/utils'{export function $view(type:unknown,view:(ctx:unknown)=>(node:{render:()=>unknown},view:unknown,getPos:()=>number)=>unknown):unknown}declare module '@milkdown/kit/preset/commonmark'{export const schema:{extendSchema(callback:(previous:(ctx:unknown)=>unknown)=>unknown):unknown}}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "@milkdown/kit": "1.0.0" },
    }),
    "main.ts": `import{$view}from'@milkdown/kit/utils';import{schema}from'@milkdown/kit/preset/commonmark';schema.extendSchema(previous=>ctx=>previous(ctx));$view(schema,()=> (node,view,getPos)=>{getPos();node.render()});export function unknown(getPos){getPos()}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [milkdownRules],
        undefined,
        [],
        [{ name: "@milkdown/contracts", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "previous"));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "getPos").length, 1);
  assert.ok(snapshot.unresolved.some((item) => item.expression === "node.render"));
});

test("named runtime callbacks retain uncertainty when application callers supply their own context", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module 'better-auth/api'{export interface Context{redirect(value:string):unknown}export function createAuthMiddleware(callback:(context:Context)=>unknown):unknown}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "better-auth": "1.0.0" },
    }),
    "main.ts": `import{createAuthMiddleware}from'better-auth/api';import type{Context}from'better-auth/api';function handler(ctx:Context){ctx.redirect('/login')}function runtimeOnly(ctx:Context){ctx.redirect('/runtime')}function applicationRedirect(){}export function register(){createAuthMiddleware(handler);createAuthMiddleware(runtimeOnly)}export function application(){handler({redirect:applicationRedirect})}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [betterAuthRules],
        undefined,
        [],
        [{ name: "better-auth", root: provider, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(snapshot.unresolved.some((item) => item.reason === "mixed-runtime-callback-input"));
  const runtime = snapshot.nodes.find((node) => node.label === "runtimeOnly")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === runtime.id));
  const application = snapshot.nodes.find((node) => node.label === "application")!;
  assert.ok(snapshot.edges.some((edge) => edge.from === application.id));
});

test("standalone framework overlays read installed types without executing SDK implementation files", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "better-auth": "1.0.0" },
    }),
    "node_modules/better-auth/package.json": JSON.stringify({
      name: "better-auth",
      version: "1.0.0",
      type: "module",
      exports: { "./api": { types: "./api.d.ts", default: "./api.js" } },
    }),
    "node_modules/better-auth/api.d.ts": `export interface Context{redirect(value:string):unknown}export function createAuthMiddleware(callback:(context:Context)=>unknown):unknown`,
    "node_modules/better-auth/api.js": `throw new Error('dependency implementation must not execute')`,
    "main.ts": `import{createAuthMiddleware}from'better-auth/api';createAuthMiddleware(ctx=>ctx.redirect('/login'))`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter()],
    config: {
      addons: [
        {
          id: "better-auth",
          command: [process.execPath, resolve("addons/better-auth/dist/cli.js")],
          extensions: [".ts"],
        },
      ],
    },
    allowAddons: true,
  });
  assert.equal(snapshot.unresolved.length, 0);
  assert.equal(snapshot.coverage.files, 1);
  assert.ok(snapshot.nodes.some((node) => node.properties?.runtimeProvidedInput === true));
});
