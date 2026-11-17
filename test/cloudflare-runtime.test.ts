import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import {
  cloudflareRules,
  cloudflareDeclarations,
  cloudflareBindingDeclarations,
} from "../addons/cloudflare/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("Worker declarations identify platform state APIs independently of generated project environments", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{DurableObject}from'cloudflare:workers';export class Counter extends DurableObject{async alarm(){await this.ctx.storage.setAlarm(Date.now());await this.ctx.storage.getAlarm();return this.ctx.storage.sync()}}export function custom(ctx){return ctx.storage.getAlarm()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([cloudflareRules], undefined, [], cloudflareDeclarations)],
  });
  const alarm = snapshot.nodes.find((node) => node.label === "alarm")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === alarm.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "ctx.storage.getAlarm"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryModule === "@cloudflare/workers-types" &&
        node.properties.standardLibrary === true,
    ),
  );
  assert.ok(
    snapshot.diagnostics.every((item) => !item.file?.endsWith("worker-configuration.d.ts")),
  );
});

test("existing generated Worker bindings are selected only from configured owning projects", async (t) => {
  const root = await sourceWorkspace({
    "worker/wrangler.jsonc": `{"name":"worker","main":"main.ts"}`,
    "worker/worker-configuration.d.ts": `interface Env{DB:D1Database}`,
    "worker/main.ts": `export function run(env:Env){return env.DB.prepare('SELECT 1').bind().all()}`,
    "unconfigured/worker-configuration.d.ts": `interface Env{OTHER:D1Database}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const declarations = cloudflareBindingDeclarations(root, ["worker", "unconfigured"]);
  assert.equal(declarations.length, 1);
  assert.deepEqual(declarations[0].projects, ["worker"]);
  const snapshot = await analyze(root, {
    config: { projects: [{ root: "worker" }], exclude: ["**/*.d.ts", "unconfigured/**"] },
    adapters: [
      createTypeScriptAdapter([], undefined, [], [...cloudflareDeclarations, ...declarations]),
    ],
  });
  assert.equal(snapshot.unresolved.length, 0);
  assert.equal(snapshot.coverage.files, 1);
});
