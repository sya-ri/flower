import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { cloudflareRules } from "../addons/cloudflare/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("Hono consumes caller-scoped bound transports in composed and separate analyzers", async (t) => {
  const root = await sourceWorkspace({
    "portal/wrangler.json": JSON.stringify({
      name: "portal",
      main: "main.ts",
      services: [
        { binding: "REMOTE", service: "one" },
        { binding: "OTHER", service: "two" },
      ],
    }),
    "portal/main.ts": `import {hc} from 'hono/client';export function publicRead(env){const forward=env.REMOTE.fetch.bind(env.REMOTE);return hc('https://internal',{fetch:forward}).health.$get()}export function overridden(env){return hc('https://internal',{fetch:env.REMOTE.fetch.bind(env.REMOTE),...unknownOptions}).health.$get()}export function wrongThis(env){return hc('https://internal',{fetch:env.REMOTE.fetch.bind(env.OTHER)}).health.$get()}function factory(env,flag){if(flag)return hc('https://internal',{fetch:env.REMOTE.fetch.bind(env.REMOTE)});return hc('https://internal',{fetch:env.OTHER.fetch.bind(env.OTHER)})}export function mixed(env,flag){return factory(env,flag).health.$get()}`,
    "staff/wrangler.json": JSON.stringify({
      name: "staff",
      main: "main.ts",
      services: [{ binding: "REMOTE", service: "two" }],
    }),
    "staff/main.ts": `import {hc} from 'hono/client';export function staffRead(env){return hc('https://internal',{fetch:env.REMOTE.fetch.bind(env.REMOTE)}).health.$get()}`,
    "portal/transport.ts": `import {env} from 'cloudflare:workers';export const forward=env.REMOTE.fetch.bind(env.REMOTE);`,
    "staff/cross.ts": `import {hc} from 'hono/client';import {forward} from '../portal/transport.ts';export function cross(){return hc('https://internal',{fetch:forward}).health.$get()}`,
    "unknown/wrangler.json": JSON.stringify({
      name: "unknown",
      main: "main.ts",
      services: [{ binding: "MISSING", service: "uncaptured" }],
    }),
    "unknown/main.ts": `import {hc} from 'hono/client';export function missing(env){return hc('https://internal',{fetch:env.MISSING.fetch.bind(env.MISSING)}).health.$get()}`,
    "one/wrangler.json": JSON.stringify({ name: "one", main: "main.ts" }),
    "one/main.ts": `import {Hono} from 'hono';export const app=new Hono().get('/health',()=>readPublic());function readPublic(){return 1}`,
    "two/wrangler.json": JSON.stringify({ name: "two", main: "main.ts" }),
    "two/main.ts": `import {Hono} from 'hono';export const app=new Hono().get('/health',()=>readStaff());function readStaff(){return 2}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const composed of [true, false]) {
    const adapters = composed ? [createTypeScriptAdapter([honoRules, cloudflareRules])] : [];
    const snapshot = await analyze(root, {
      adapters,
      resolvers: [httpResolver],
      allowAddons: true,
      config: {
        services: ["portal", "staff", "one", "two", "unknown"].map((name) => ({
          name,
          root: name,
        })),
        addons: composed
          ? []
          : ["cloudflare", "hono"].map((name) => ({
              id: name,
              command: [process.execPath, resolve("addons", name, "dist/cli.js")],
              extensions: [".ts"],
            })),
      },
    });
    for (const [label, expected, excluded] of [
      ["publicRead", "readPublic", "readStaff"],
      ["staffRead", "readStaff", "readPublic"],
    ]) {
      const from = snapshot.nodes.find((node) => node.label === label)!;
      const path = trace(snapshot, from.id, "down");
      assert.ok(
        snapshot.nodes.some((node) => node.label === expected && path.nodes.has(node.id)),
        `${composed}:${label}`,
      );
      assert.ok(!snapshot.nodes.some((node) => node.label === excluded && path.nodes.has(node.id)));
    }
    for (const label of ["overridden", "wrongThis", "mixed", "cross", "missing"]) {
      const from = snapshot.nodes.find((node) => node.label === label)!;
      assert.ok(
        snapshot.unresolved.some(
          (item) => item.from === from.id && item.expression.startsWith("http:"),
        ),
        `${composed}:${label}`,
      );
    }
    assert.ok(snapshot.nodes.some((node) => node.properties?.transportProtocol === "http"));
  }
});
