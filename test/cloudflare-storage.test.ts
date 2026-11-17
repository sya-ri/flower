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

test("forwarded buckets retain configured identity without trusting reassigned or uncalled typed parameters", async (t) => {
  const root = await sourceWorkspace({
    "wrangler.jsonc": JSON.stringify({
      name: "worker",
      main: "main.ts",
      r2_buckets: [{ binding: "FILES", bucket_name: "uploads" }],
    }),
    "main.ts":
      "function save(bucket:R2Bucket){return bucket.put('key','value')}function changed(bucket:R2Bucket){bucket=other;return bucket.get('key')}export function opaque(bucket:R2Bucket){return bucket.get('key')}export default{fetch(request,bindings){save(bindings.FILES);return changed(bindings.FILES)}}",
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([cloudflareRules], undefined, [], cloudflareDeclarations)],
  });
  const stores = new Set(
    snapshot.nodes.filter((node) => node.properties?.resourceKind === "r2").map((node) => node.id),
  );
  const edges = snapshot.edges.filter((edge) => stores.has(edge.to));
  assert.equal(edges.length, 1);
  assert.equal(edges[0].kind, "write");
  assert.equal(edges[0].evidence, "cloudflare-forwarded-storage-binding");
});

test("R2 operations retain configured bucket scope, aliases, and caller evidence while application receivers stay unknown", async (t) => {
  const root = await sourceWorkspace({
    "one/wrangler.jsonc": JSON.stringify({
      name: "one",
      main: "main.ts",
      r2_buckets: [{ binding: "FILES", bucket_name: "uploads" }],
    }),
    "one/worker-configuration.d.ts": "interface Env{FILES:R2Bucket}",
    "one/main.ts": `export default {async fetch(request,bindings){const bucket=bindings.FILES;await bucket.put('key','value');return bucket.get('key')}};export function helper(env:Pick<Env,'FILES'>){return env.FILES.delete('key')}export function fake(env:{FILES:{get:(key:string)=>void}}){return env.FILES.get('key')}`,
    "two/wrangler.jsonc": JSON.stringify({
      name: "two",
      main: "main.ts",
      r2_buckets: [{ binding: "FILES", bucket_name: "uploads" }],
    }),
    "two/main.ts": `export default {fetch(request,env){return env.FILES.head('key')}}`,
    "duplicate/wrangler.jsonc": JSON.stringify({
      name: "duplicate",
      main: "main.ts",
      r2_buckets: [
        { binding: "FILES", bucket_name: "one" },
        { binding: "FILES", bucket_name: "two" },
      ],
    }),
    "duplicate/main.ts": `export default {fetch(request,env){return env.FILES.get('key')}}`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    config: {
      projects: [{ root: "one" }, { root: "two" }, { root: "duplicate" }],
      exclude: ["**/*.d.ts"],
    },
    adapters: [
      createTypeScriptAdapter(
        [cloudflareRules],
        undefined,
        [],
        [...cloudflareDeclarations, ...cloudflareBindingDeclarations(root, ["one"])],
      ),
    ],
  });
  const stores = snapshot.nodes.filter((node) => node.properties?.resourceKind === "r2");
  assert.equal(stores.length, 2);
  assert.notEqual(stores[0].id, stores[1].id);
  const edges = snapshot.edges.filter((edge) => stores.some((node) => node.id === edge.to));
  assert.deepEqual(edges.map((edge) => edge.kind).sort(), ["delete", "read", "read", "write"]);
  const helper = snapshot.nodes.find((node) => node.label === "helper")!;
  assert.equal(edges.find((edge) => edge.from === helper.id)?.confidence, "inferred");
  const fake = snapshot.nodes.find((node) => node.label === "fake")!;
  assert.ok(!edges.some((edge) => edge.from === fake.id));
  assert.ok(!edges.some((edge) => edge.file.startsWith("duplicate/")));
});
