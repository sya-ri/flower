import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { cloudflareRules } from "../addons/cloudflare/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("public deployment variables follow Worker runtime inputs while similarly typed inputs and writes remain unknown", async (t) => {
  for (const changed of [false, true]) {
    for (const executable of [false, true]) {
      const root = await sourceWorkspace({
        "wrangler.jsonc": JSON.stringify({
          name: "api",
          main: "main.ts",
          vars: { ORIGIN: "https://api.example" },
        }),
        "main.ts": `function probe(bindings){return fetch(bindings.ORIGIN+'/health')}export default{scheduled(event,bindings){${changed ? "bindings.ORIGIN='https://other.example';" : ""}return probe(bindings)},fetch(){return new Response()}};export function application(env:{ORIGIN:string}){return fetch(env.ORIGIN)}`,
      });
      t.after(() => rm(root, { recursive: true, force: true }));
      const snapshot = await analyze(root, {
        adapters: [createTypeScriptAdapter(executable ? [] : [cloudflareRules, fetchRules])],
        resolvers: [httpResolver],
        allowAddons: executable,
        config: {
          services: [{ root: ".", name: "api", addresses: { http: ["https://api.example"] } }],
          ...(executable
            ? {
                addons: ["cloudflare", "fetch"].map((id) => ({
                  id,
                  command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
                  extensions: [".ts"],
                })),
              }
            : {}),
        },
      });
      assert.equal(snapshot.unresolved.length, changed ? 2 : 1);
      if (!changed) {
        const scheduled = snapshot.nodes.find((node) => node.label === "scheduled")!;
        const dispatcher = snapshot.nodes.find(
          (node) => node.properties?.httpDispatchBoundary === true,
        )!;
        assert.ok(trace(snapshot, scheduled.id, "down").nodes.has(dispatcher.id));
        assert.equal(dispatcher.properties?.endpointSelectionKnown, false);
        assert.ok(
          snapshot.nodes.some((node) => node.properties?.stringValue === "https://api.example"),
        );
      }
    }
  }
});
