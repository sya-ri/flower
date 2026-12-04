import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  analyze,
  conditions,
  explore,
  reachability,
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

test("invocations record passed functions, early exits, effect order, and the values guards come from", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import { call, all } from "redux-saga/effects";
const Keys = { fast: "fast", wide: "wide" } as const;
function primary() { return 1; }
function backup() { return 2; }
function report() {}
function run(task: () => number) { return task; }
const select = (flags: Record<string, boolean>) => ({ fastEnabled: !!flags[Keys.fast] });
const isWide = (flags: Record<string, boolean>) => flags[Keys.wide];
export function* checkout(flags: Record<string, boolean>, ready: boolean) {
  if (!ready) {
    yield call(report);
    return;
  }
  yield all([call(primary), call(backup)]);
  const view = select(flags);
  if (view.fastEnabled) yield call(run, primary);
  if (isWide(flags)) run(ready ? primary : backup);
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  /** Label of a node by identity. */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  const passed = snapshot.edges
    .filter((edge) => edge.evidence === "callback-reference")
    .sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0))
    .map((edge) => [
      edge.line,
      label(edge.to),
      edge.invocation?.conditions.map(
        (condition) => `${condition.branch}:${condition.expression}:${condition.sources ?? ""}`,
      ),
      edge.invocation?.step && JSON.stringify(edge.invocation.step),
    ]);
  assert.deepEqual(passed, [
    [11, "report", ["then:!ready:"], '{"yield":0}'],
    [14, "primary", ["after-exit:!ready:"], '{"yield":1,"combined":"all"}'],
    [14, "backup", ["after-exit:!ready:"], '{"yield":1,"combined":"all"}'],
    [
      16,
      "run",
      ["after-exit:!ready:", "then:view.fastEnabled:flags[Keys.fast],Keys.fast"],
      '{"yield":2}',
    ],
    [
      16,
      "primary",
      ["after-exit:!ready:", "then:view.fastEnabled:flags[Keys.fast],Keys.fast"],
      '{"yield":2}',
    ],
    [
      17,
      "primary",
      ["after-exit:!ready:", "then:isWide(flags):flags[Keys.wide],Keys.wide", "then:ready:"],
      undefined,
    ],
    [
      17,
      "backup",
      ["after-exit:!ready:", "then:isWide(flags):flags[Keys.wide],Keys.wide", "else:ready:"],
      undefined,
    ],
  ]);
  const wide = conditions(parseSnapshot(JSON.parse(JSON.stringify(snapshot))), {
    condition: "Keys.wide",
  });
  assert.deepEqual(
    wide.guards.map((guard) => [guard.line, guard.calls.map((call) => label(call.target.id))]),
    [[17, ["run", "primary", "backup"]]],
  );
});

test("a guard longer than the recorded text says it was shortened", async (t) => {
  const long = Array.from({ length: 12 }, (_, index) => `flags.optionNumber${index}`).join(" && ");
  const root = await sourceWorkspace({
    "main.ts": `function send() {}
export function run(flags: Record<string, boolean>) { if (${long}) send(); if (flags.short) send(); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const guards = snapshot.edges
    .filter((edge) => edge.invocation?.conditions.length)
    .sort((a, b) => (a.column ?? 0) - (b.column ?? 0))
    .map((edge) => edge.invocation!.conditions[0]);
  assert.deepEqual(
    guards.map((guard) => [guard.expression!.length, guard.expressionTruncated]),
    [
      [160, true],
      [11, undefined],
    ],
  );
  assert.ok(guards[0].expression!.endsWith("…"));
});

test("calls made for a member a helper picks by a flag carry that flag as their guard", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `const pick = (mocked: boolean) => (sources: { mock: number; live: number }) =>
  mocked ? sources.mock : sources.live;
const choose = (useCache: boolean, sources: { cached: number; fresh: number }) =>
  useCache ? sources.cached : sources.fresh;
function fake() { return 1; }
function real() { return 2; }
export function load(env: { mocks: { load: boolean } }) {
  const isMocked = env.mocks.load;
  pick(isMocked)({ mock: fake(), live: real() });
  return choose(env.mocks.load, { cached: fake(), fresh: real() });
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  /** Label of a node by identity. */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => ["fake", "real"].includes(label(edge.to)!))
      .sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0))
      .map((edge) => [
        edge.line,
        label(edge.to),
        edge.invocation?.conditions.map(
          (condition) => `${condition.branch}:${condition.expression}:${condition.sources ?? ""}`,
        ),
      ]),
    [
      [9, "fake", ["then:isMocked:env.mocks.load"]],
      [9, "real", ["else:isMocked:env.mocks.load"]],
      [10, "fake", ["then:env.mocks.load:"]],
      [10, "real", ["else:env.mocks.load:"]],
    ],
  );
});

test("routes count as called only from code an entry point or a declared outside caller reaches, and functions nothing links to are listed", async (t) => {
  const root = await sourceWorkspace({
    "client/main.ts": `function orders() { return fetch("https://server.example/orders"); }
export function subscriptions() { return fetch("https://server.example/subscriptions"); }
orders();
`,
    "client/gen/api.ts": "export function generatedClient() { return 1; }\n",
    "server/main.ts": `import express from "express";
const app = express();
app.get("/orders", function listOrders(req, res) { res.json([]); });
app.get("/subscriptions", function listSubscriptions(req, res) { res.json([]); });
app.get("/native/home", function home(req, res) { res.json({}); });
app.get("/idle", function idle(req, res) { res.json({}); });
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
            externalCallers: [{ name: "native app", routes: ["GET /native/**"] }],
            generated: ["client/gen/**"],
          },
          adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
          resolvers: [httpResolver],
        }),
      ),
    ),
  );
  assert.equal(
    snapshot.nodes.find((node) => node.label === "GET /native/home")?.properties?.externalCallers,
    "native app",
  );
  const result = reachability(snapshot);
  assert.deepEqual(
    [result.routes.total, result.routes.called, result.routes.external, result.unreachedRequests],
    [4, 1, 1, 1],
  );
  assert.deepEqual(
    result.routes.uncalled.map((route) => [
      route.label,
      route.unreachedRequests.map((request) => request.from.label),
    ]),
    [
      ["GET /idle", []],
      ["GET /subscriptions", ["subscriptions"]],
    ],
  );
  // An exported function that nothing calls is a candidate for unused code, unless a code
  // generator writes it.
  assert.equal(
    snapshot.nodes.find((node) => node.label === "generatedClient")?.properties?.generatedSource,
    true,
  );
  assert.deepEqual(
    result.functions.unreferenced.map((node) => node.label),
    ["subscriptions"],
  );
});

test("guards that literal types decide are marked as always true or false", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `type Brand = "one" | "two" | "three";
function send(path: string) { return path; }
export function route(brand: Brand, open: boolean) {
  if (brand === "one" || brand === "two" || brand === "three") send("/known");
  else send("/never");
  if (brand === "one") send("/one");
  if (brand !== "four") send("/always");
  if (open) send("/open");
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const send = snapshot.nodes.find((node) => node.label === "send")!;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.to === send.id)
      .sort((a, b) => a.line - b.line)
      .map((edge) =>
        edge.invocation?.conditions.map((condition) => `${condition.branch}:${condition.constant}`),
      ),
    [["then:true"], ["else:true"], ["then:undefined"], ["then:true"], ["then:undefined"]],
  );
});
