import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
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
