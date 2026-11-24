import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  analyze,
  conditions,
  explore,
  propagateExecutionContexts,
  parseSnapshot,
} from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { tanstackRules } from "../addons/tanstack/src/index.ts";
import { expressRules } from "../addons/express/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { webPlatformTimingRules, webPlatformLibraries } from "../addons/web-platform/src/index.ts";
import { fixture, sourceWorkspace } from "./helpers.ts";

test("executable overlays preserve contexts on existing TypeScript and Python definitions", async (t) => {
  const root = await sourceWorkspace({
    "main.ts":
      "import{useEffect}from'react';function effect(){return 1}export function run(){useEffect(effect,[])}",
    "main.py":
      "from fastapi import FastAPI\napp=FastAPI()\ndef helper():\n    return 1\n@app.get('/records')\nasync def read(enabled: bool):\n    if enabled:\n        return helper()\n",
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    allowAddons: true,
    config: {
      addons: ["typescript", "react", "python", "fastapi"].map((id) => ({
        id,
        command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
        extensions: [id === "python" || id === "fastapi" ? ".py" : ".ts"],
      })),
    },
  });
  for (const [label, context] of [
    ["effect", "browser"],
    ["helper", "server"],
  ])
    assert.ok(
      snapshot.nodes
        .find((node) => node.label === label)
        ?.executionContexts?.some((item) => item.name === context),
    );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "python-symbol" &&
        edge.invocation?.completion === "returned" &&
        edge.invocation.conditions[0]?.branch === "then",
    ),
  );
});

test("context propagation follows source execution but stops at registrations and protocol traffic", () => {
  const snapshot = fixture();
  snapshot.nodes[0].executionContexts = [
    {
      name: "native-client",
      confidence: "resolved",
      evidence: "event",
      file: "src/Main.java",
      line: 1,
    },
  ];
  snapshot.edges[0].executes = true;
  snapshot.edges[1].executes = true;
  snapshot.edges[3].executes = true;
  snapshot.edges[3].protocol = "database";
  propagateExecutionContexts(snapshot);
  assert.equal(snapshot.nodes[2].executionContexts?.[0].name, "native-client");
  assert.equal(snapshot.nodes[3].executionContexts, undefined);
  assert.equal(snapshot.nodes[4].executionContexts, undefined);
  parseSnapshot(snapshot);
  const invalid = structuredClone(snapshot);
  invalid.nodes[0].executionContexts![0].file = "../outside";
  assert.throws(() => parseSnapshot(invalid), /nodes/);
});

test("isomorphic implementations and React effects retain independent execution evidence", async (t) => {
  const root = await sourceWorkspace({
    "route.ts": `import {createFileRoute} from '@tanstack/react-router';import {createIsomorphicFn} from '@tanstack/react-start';import {useEffect} from 'react';
function shared(){return 1} function serverWork(){return shared()} function browserWork(){return shared()}
const invoke=createIsomorphicFn().server(serverWork).client(browserWork);
function Page(){useEffect(()=>{browserWork()},[]);return invoke()}
export const Route=createFileRoute('/')({component:Page});`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([tanstackRules, reactRules])],
  });
  const server = snapshot.nodes.find((node) => node.label === "serverWork")!;
  const browser = snapshot.nodes.find((node) => node.label === "browserWork")!;
  assert.deepEqual(
    [...new Set(server.executionContexts?.map((context) => context.name))],
    ["server"],
  );
  assert.deepEqual(
    [...new Set(browser.executionContexts?.map((context) => context.name))],
    ["browser"],
  );
  assert.deepEqual(
    [
      ...new Set(
        snapshot.nodes
          .find((node) => node.label === "shared")!
          .executionContexts?.map((context) => context.name),
      ),
    ].sort(),
    ["browser", "server"],
  );
  const page = snapshot.nodes.find((node) => node.label === "Page")!;
  assert.deepEqual(page.executionContexts?.map((context) => context.name).sort(), [
    "browser",
    "server",
  ]);
  assert.ok(
    snapshot.nodes.some((node) =>
      node.executionContexts?.some((context) => context.evidence === "react-client-effect"),
    ),
  );
});

test("invocations retain direct completion, local guards, and caller-specific timing without cancellation claims", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function work(){return Promise.resolve(1)}
async function request(enabled:boolean){if(enabled){await work()}else{return work()} enabled&&work();const result=work();work();return result}
function timeout(ms:number){return AbortSignal.timeout(ms)}
export function run(){timeout(30);timeout(90);const deadline=Date.now()+45*1000;return deadline}
export function shadow(AbortSignal:{timeout:(ms:number)=>void}){AbortSignal.timeout(100)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([webPlatformTimingRules], undefined, webPlatformLibraries)],
  });
  const work = snapshot.nodes.find((node) => node.label === "work")!;
  const calls = snapshot.edges
    .filter((edge) => edge.to === work.id)
    .sort((a, b) => (a.column ?? 0) - (b.column ?? 0));
  assert.deepEqual(
    calls.map((edge) => edge.invocation?.completion),
    ["awaited", "returned", "captured", "captured", "discarded"],
  );
  assert.deepEqual(
    calls.map((edge) => edge.invocation?.conditions.map((condition) => condition.branch)),
    [["then"], ["else"], ["short-circuit-&&"], [], []],
  );
  const timing = snapshot.nodes.filter((node) => node.properties?.valueType === "timing");
  assert.deepEqual(
    timing.map((node) => node.properties?.durationMs).sort((a, b) => Number(a) - Number(b)),
    [30, 90, 45000],
  );
  assert.ok(timing.every((node) => node.properties?.cancellationProven === false));
  assert.equal(timing.filter((node) => node.properties?.suppliedLine !== undefined).length, 2);
});

test("invocation guards retain the tested expression and the values it reads", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `const Keys = { fastCheckout: "fast-checkout" } as const;
function isDomestic(region: string) { return region === "home"; }
function send(path: string) { return fetch("https://orders.example" + path); }
export async function submit(flags: Record<string, boolean>, region: string, items: string[]) {
  if (flags[Keys.fastCheckout] && isDomestic(region)) await send("/fast");
  else await send("/standard");
  switch (region) { case "away": send("/abroad"); }
  for (const item of items) send(item);
  try { send("/retry"); } catch { send("/fallback"); }
}
export function preview(flags: Record<string, boolean>) {
  if (flags[Keys.fastCheckout]) return fetch("https://orders.example/preview/fast");
  return fetch("https://orders.example/preview");
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = parseSnapshot(
    JSON.parse(
      JSON.stringify(
        await analyze(root, {
          adapters: [createTypeScriptAdapter([fetchRules])],
          resolvers: [httpResolver],
        }),
      ),
    ),
  );
  const send = snapshot.nodes.find((node) => node.label === "send")!;
  const guards = snapshot.edges
    .filter((edge) => edge.to === send.id)
    .sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0))
    .map((edge) =>
      edge.invocation?.conditions.map(({ branch, expression, references }) => ({
        branch,
        expression,
        references,
      })),
    );
  const fast = {
    expression: "flags[Keys.fastCheckout] && isDomestic(region)",
    references: ["flags[Keys.fastCheckout]", "Keys.fastCheckout", "isDomestic", "region"],
  };
  assert.deepEqual(guards, [
    [{ branch: "then", ...fast }],
    [{ branch: "else", ...fast }],
    [{ branch: "case", expression: 'region === "away"', references: ["region"] }],
    [{ branch: "loop", expression: "items", references: ["items"] }],
    [],
    [{ branch: "catch", expression: undefined, references: undefined }],
  ]);
  const leads = explore(snapshot, { condition: "fastCheckout" });
  assert.equal(leads.selection.condition, "fastCheckout");
  assert.deepEqual(
    leads.leads.map((lead) => [lead.label, lead.region?.branch, lead.region?.references]),
    [["preview", "then", ["flags[Keys.fastCheckout]", "Keys.fastCheckout"]]],
  );
  assert.deepEqual(explore(snapshot, { condition: "missingFlag" }).leads, []);
});

test("guarded calls list what each branch reaches, whether or not explore counts them", async (t) => {
  const root = await sourceWorkspace({
    "client/flags.ts": `export const Keys = { styles: "styles", banner: "banner" } as const;`,
    "client/page.ts": `import { Keys } from "./flags";
function request() { return fetch("https://server.example/styles"); }
function load() { return request(); }
function prepare() { return load(); }
function show() { return prepare(); }
function paint() { return "banner"; }
export function page(flags: Record<string, boolean>) {
  if (flags[Keys.styles]) show();
  else paint();
  if (flags[Keys.banner]) paint();
}
`,
    "server/main.ts": `import express from "express";
const app = express();
app.get("/styles", async function styles(req, res) {
  res.json(await fetch("https://styles.example/search"));
});
`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = parseSnapshot(
    JSON.parse(
      JSON.stringify(
        await analyze(root, {
          config: {
            projects: [
              { root: "client", runtime: "browser" },
              { root: "server", runtime: "node" },
            ],
            services: [
              { name: "client", root: "client" },
              { name: "server", root: "server", addresses: { http: ["https://server.example"] } },
            ],
          },
          adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
          resolvers: [httpResolver],
        }),
      ),
    ),
  );
  const styles = conditions(snapshot, { condition: "Keys.styles" });
  assert.deepEqual(
    styles.guards.map((guard) => [
      guard.branch,
      guard.expression,
      guard.calls.map((call) => call.target.label),
      guard.reaches.apis.map((api) => api.label),
      guard.reaches.operations.map((operation) => operation.label),
    ]),
    [
      ["else", "flags[Keys.styles]", ["paint"], [], []],
      [
        "then",
        "flags[Keys.styles]",
        ["show"],
        ["GET /styles"],
        ["GET https://styles.example/search"],
      ],
    ],
  );
  assert.deepEqual(styles.guards[1].reaches.services, ["service:server"]);
  const banner = explore(snapshot, { condition: "Keys.banner" });
  assert.deepEqual(banner.leads, []);
  assert.match(banner.note ?? "", /inspect --condition/);
  assert.equal(conditions(snapshot, { condition: "Keys.banner" }).total, 1);
  assert.throws(() => conditions(snapshot, { condition: " " }), /nonempty/);
});
