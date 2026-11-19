import assert from "node:assert/strict";
import { rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { analyze } from "../src/index.ts";
import type { BoundaryRequest } from "../src/analysis-types.ts";
import { boundaryGroups } from "../src/graph.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { expressRules } from "../addons/express/src/index.ts";
import { fetchRules, serverHttpRules } from "../addons/fetch/src/index.ts";
import { createHttpResolver } from "../addons/http/src/index.ts";
import { npmDeclarations } from "../addons/npm-types/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("destructuring and read-only calls preserve route constants while escapes affect only their own member path", async (t) => {
  const root = await sourceWorkspace({
    "settings.ts": `export default {
      Headers: { Accept: "text/html" },
      Routes: { A: "/a/:version", B: "/b/:version", Escaped: { C: "/c" }, Written: { D: "/d" } },
    };`,
    "readers.ts": `import settings from "./settings";
      const { Headers: { Accept }, Routes: { Written } } = settings;
      use(Accept);
      use(settings.Headers);
      Object.keys(settings.Routes);
      Object.values(settings.Routes);
      Object.entries(settings.Routes);
      JSON.stringify(settings.Routes);
      use(settings.Routes.Escaped);
      Written.D = customPath;
    `,
    "main.ts": `import express from "express";
      import settings from "./settings";
      const app = express(), child = express.Router();
      app.use([settings.Routes.A, settings.Routes.B, settings.Routes.Escaped.C, settings.Routes.Written.D], child);
      child.get("/items", () => {});
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  const routes = snapshot.nodes.filter((item) => item.kind === "api").map((item) => item.label);
  assert.deepEqual(
    routes.sort(),
    ["GET /a/:version/items", "GET /b/:version/items", "GET /{dynamic}/items"].sort(),
  );
});

test("caller verbs select their branch while source helper returns preserve gateway URL segments", async (t) => {
  const root = await sourceWorkspace({
    "web.ts": `
      const basePath = (country, language, brand) => \`/\${country}/api/\${channel(brand)}/v1/\${language}\`;
      export const add = (info) => (body) => request({
        method: "POST",
        endpoint: \`\${info.origin}\${basePath(info.country, "en", info.brand)}/items\`,
        body
      });
      function request({ endpoint, method, ...rest }) {
        switch (method) {
          case "GET": return fetch(endpoint, { ...rest, method });
          case "POST": return dispatch({ endpoint, ...rest, method });
        }
      }
      function dispatch({ endpoint, ...init }) {
        if (init.method === "GET") { return fetch(endpoint); }
        else { return fetch(endpoint, init); }
      }
    `,
    "api/index.ts": `import express from "express"; const api = express();
      api.post("/:channel/v1/:tenant/:country/en/items", function create() {});
      api.get("/:channel/v1/:tenant/:country/en/items", function list() {});
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const observed: BoundaryRequest[] = [];
  const gateway = createHttpResolver(
    [],
    [],
    [
      {
        from: "/{country}/api/{channel}/{version}/{lang}/{rest*}",
        to: "/{channel}/{version}/{tenant}/{country}/{lang}/{rest*}",
        service: "backend",
      },
    ],
  );
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
    config: { services: [{ name: "backend", root: "api" }] },
    resolvers: [
      {
        protocol: "http",
        /** Observe the input before applying the real gateway resolver. */
        resolve(request, graph) {
          observed.push(request);
          return gateway.resolve(request, graph);
        },
      },
    ],
  });
  assert.deepEqual(
    observed.map(({ method, address }) => [method, address]),
    [["POST", "{origin}/{param}/api/{param}/v1/en/items"]],
  );
  const post = snapshot.nodes.find((node) => node.endpoint?.method === "POST")!;
  assert.ok(
    snapshot.edges.some((edge) => edge.to === post.id && edge.evidence.includes("Gateway rewrite")),
  );
});

test("opt-in HTTP suffix matching retains ambiguous candidates and does not confirm an unknown endpoint", async (t) => {
  const root = await sourceWorkspace({
    "web.ts": `export function lookup(base, id, init) { return fetch(\`\${base}/addresses/autofill/\${id}\`, init); }
      export function knownVerb(base, id) { return fetch(\`\${base}/addresses/autofill/\${id}\`, { method: "GET" }); }
      export function short(base, id) { return fetch(\`\${base}/autofill/\${id}\`); }`,
    "api.ts": `import express from "express"; const app = express(), child = express.Router();
      app.use(configured, child);
      child.get("/addresses/autofill/:id", () => {});
      child.post("/addresses/autofill/:id", () => {});
      child.get("/autofill/:id", () => {});
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapters = [createTypeScriptAdapter([expressRules, fetchRules])];
  const standard = await analyze(root, { adapters, resolvers: [createHttpResolver()] });
  assert.ok(!standard.edges.some((edge) => edge.confidence === "candidate"));
  const snapshot = await analyze(root, {
    adapters,
    config: {
      resolvers: [
        {
          protocol: "http",
          command: [process.execPath, resolve("addons/http/dist/cli.js"), "--suffix-match"],
        },
      ],
    },
    allowAddons: true,
  });
  const candidates = snapshot.edges.filter((edge) => edge.confidence === "candidate");
  const methods = new Map(snapshot.nodes.map((node) => [node.id, node.endpoint?.method]));
  assert.deepEqual(
    candidates
      .filter((edge) => edge.line === 1)
      .map((edge) => methods.get(edge.to))
      .sort(),
    ["GET", "POST"],
  );
  assert.deepEqual(
    candidates.filter((edge) => edge.line === 2).map((edge) => methods.get(edge.to)),
    ["GET"],
  );
  assert.ok(!candidates.some((edge) => edge.line === 3));
  assert.ok(candidates.every((edge) => edge.evidence.includes("3 matching segments")));
  assert.ok(
    snapshot.unresolved.some((row) => row.line === 1 && row.reason === "ambiguous-http-suffix"),
  );
  assert.ok(
    snapshot.unresolved.some((row) => row.line === 2 && row.reason === "http-suffix-candidate"),
  );
});

test("selected types behind runtime-only exports resolve generic curried SDK calls from CommonJS packages", async (t) => {
  const root = await sourceWorkspace({
    "server/package.json": '{"type":"commonjs","dependencies":{"example-future":"1"}}',
    "server/run.ts": `import { fork, resolve, map, type Future } from "example-future";
      declare const print: (value: unknown) => void;
      export function run() { return fork(print)(print)(resolve("value")); }
      export const client = (env: { base: string }) => (req: { id: string }): Future<never, string> =>
        resolve(\`\${env.base}/\${req.id}\`);
      export function use() { return client({ base: "/b" })({ id: "1" }).pipe(map((s: string) => s.length)); }
      export function opaque(x: Future<never, string>) { return x.pipe(map((s: string) => s.length)); }
    `,
    "server/tsconfig.json": '{ "compilerOptions": { "preserveSymlinks": true } }',
    "installed/node_modules/example-future/package.json": JSON.stringify({
      name: "example-future",
      type: "module",
      version: "1.0.0",
      main: "index.cjs",
      types: "index.d.ts",
      exports: { ".": { require: "./index.cjs", import: "./index.js", default: "./index.cjs" } },
    }),
    "installed/node_modules/example-future/index.cjs": "throw new Error('not executed');",
    "installed/node_modules/example-future/index.js": "throw new Error('not executed');",
    "installed/node_modules/example-future/index.d.ts": `
      export interface Future<L, R> { pipe<T>(fn: (value: this) => T): T; }
      export function resolve<R>(value: R): Future<never, R>;
      export function fork<L>(reject: (value: L) => void): <R>(accept: (value: R) => void) => (future: Future<L, R>) => void;
      export function map<A, B>(mapper: (value: A) => B): <L>(future: Future<L, A>) => Future<L, B>;
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(
    join(root, "installed/node_modules"),
    join(root, "server/node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const { declarations } = npmDeclarations(root, ["example-future"], ["server"]);
  assert.equal(declarations[0]?.name, "example-future");
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([], undefined, [], declarations)],
  });
  /** Look up the caller independently of declaration-file offsets. */
  const from = (label: string) => snapshot.nodes.find((node) => node.label === label)!.id;
  assert.ok(
    !snapshot.unresolved.some(
      (row) =>
        row.reason.startsWith("missing-dependency-types") ||
        row.from === from("run") ||
        row.from === from("use"),
    ),
    JSON.stringify(snapshot.unresolved),
  );
  assert.equal(
    snapshot.edges.filter(
      (edge) =>
        edge.from === from("run") &&
        snapshot.nodes.some((node) => node.id === edge.to && node.properties?.returnedFunction),
    ).length,
    2,
  );
  assert.ok(
    !snapshot.nodes.some((node) => node.label.includes("returned callable returned callable")),
  );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.from === from("use") &&
        snapshot.nodes.some(
          (node) => node.id === edge.to && node.label === "example-future::Future.pipe",
        ),
    ),
  );
  assert.ok(
    snapshot.unresolved.some((row) => row.from === from("opaque") && row.expression === "x.pipe"),
  );
});

test("one Express middleware gap records all affected routes and fluent SDK middleware retain their callable declaration", async (t) => {
  const root = await sourceWorkspace({
    "package.json": '{"type":"module","dependencies":{"example-validator":"1"}}',
    "api.ts": `import express from "express";
      import logger from "opaque-logger";
      import { query } from "example-validator";
      const app = express();
      app.use(logger.attach());
      app.get("/items", query("a").optional().isBoolean().withMessage("message"), function list() {});
      app.post("/items", function create() {});
    `,
    "node_modules/example-validator/package.json":
      '{"name":"example-validator","type":"module","types":"index.d.ts"}',
    "node_modules/example-validator/index.d.ts": `
      export interface ValidationChain {
        (request: unknown, response: unknown, next: () => void): void;
        optional(): this;
        isBoolean(): this;
        withMessage(text: string): this;
      }
      export function query(name: string): ValidationChain;
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const { declarations } = npmDeclarations(root, ["example-validator"]);
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules], undefined, [], declarations)],
  });
  const gaps = snapshot.unresolved.filter((row) => row.reason.includes("route-handler"));
  assert.equal(gaps.length, 1, JSON.stringify(gaps));
  assert.equal(gaps[0].affectedRoutes?.length, 2);
  for (const route of gaps[0].affectedRoutes!)
    assert.ok(
      boundaryGroups(snapshot, new Set([route])).unclassified.some((row) =>
        row.evidence.includes("Affected routes: 2"),
      ),
    );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "http-route-handler-library-boundary" &&
        snapshot.nodes.some((node) => node.id === edge.to && node.properties?.returnedFunction),
    ),
  );
});

test("router JSX and Redux registrations supply props through source helpers and into child classes", async (t) => {
  const root = await sourceWorkspace({
    "routes.tsx": `
      import { Route } from "react-router-dom";
      import { connect } from "react-redux";
      import { createStore } from "redux";
      function action() {}
      const store = createStore(action);
      export function fromStore() { return store.dispatch(action()); }
      const actions = (dispatch) => ({ reset: () => dispatch(action()) });
      const mapper = (dispatch) => ({ ...actions(dispatch) });
      class Child {
        render() { this.props.history.replace("/child"); this.props.onDone?.(); }
      }
      class Page {
        render() {
          this.props.history.push("/page");
          this.props.reset();
          return <Child history={this.props.history} />;
        }
      }
      class Panel { render() { this.props.history.goBack(); } }
      class Footer { render() { this.props.history.goForward(); } }
      const Wrapped = connect(null, mapper)(Page);
      export function routes() {
        return <><Route component={Wrapped} /><Route render={(props) => <Panel {...props} />} />
          <Route>{(props) => <Footer {...props} />}</Route></>;
      }
    `,
    "node_modules/redux/package.json": '{"name":"redux","type":"module","types":"index.d.ts"}',
    "node_modules/redux/index.d.ts": `export interface Store { dispatch(action: unknown): void; }
      export function createStore(reducer: () => unknown): Store;`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [reactRules],
        [".tsx"],
        [],
        npmDeclarations(root, ["redux"]).declarations,
      ),
    ],
  });
  const labels = new Set(snapshot.nodes.map((node) => node.label));
  for (const expected of [
    "redux::Dispatch",
    "redux::Store.dispatch",
    "@types/history::History.push",
    "@types/history::History.replace",
    "@types/history::History.goBack",
    "@types/history::History.goForward",
    "react-router::RouteComponentProps.location",
    "react-router::RouteComponentProps.match",
    "onDone omitted",
  ])
    assert.ok(labels.has(expected), `${expected}: ${JSON.stringify(snapshot.unresolved)}`);
  assert.ok(
    snapshot.nodes.some((node) => node.label === "onDone omitted" && node.properties?.valueAbsent),
  );
  assert.ok(
    !snapshot.unresolved.some(
      (row) => row.expression === "dispatch" || row.expression.startsWith("this.props."),
    ),
    JSON.stringify(snapshot.unresolved),
  );
});

test("client contracts accept captured paths with spaces and parentheses and reject parent traversal", async (t) => {
  const root = await sourceWorkspace({
    "Other Code (SDK)/client.ts":
      "export const create = (environment) => (input) => send(environment, input);",
    "main.ts": `import { create } from "./Other Code (SDK)/client";
      export function run(env) { return create(env)({ url: env.platforms.search.endpoints.lookup, verb: "post" }); }`,
    "search/index.ts": "export const service = true;",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const contract = {
    file: "Other Code (SDK)/client.ts",
    export: "create",
    call: 2,
    methodProperty: "verb",
    pathProperty: "url",
    pathFrom: "*.platforms.{service}.endpoints.{operation}",
  };
  const options = {
    config: { services: [{ root: "search", name: "search" }] },
    resolvers: [createHttpResolver()],
  };
  const snapshot = await analyze(root, {
    ...options,
    adapters: [createTypeScriptAdapter([(c) => serverHttpRules(c, [contract])])],
  });
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.label === "POST search:lookup" && node.properties?.requestAddressKnown === false,
    ),
  );
  for (const file of [
    "../client.ts",
    "folder\\..\\client.ts",
    "C:client.ts",
    "C:\\folder\\client.ts",
  ])
    await assert.rejects(
      analyze(root, {
        ...options,
        adapters: [createTypeScriptAdapter([(c) => serverHttpRules(c, [{ ...contract, file }])])],
      }),
      /Invalid server HTTP contract/,
    );
});

test("suffix matching reads unknown request segments left by a gateway rewrite", async (t) => {
  const root = await sourceWorkspace({
    "web/load.ts": `export function load(origin: string, region: string, channel: string) {
      return fetch(\`\${origin}/\${region}/api/\${channel}/v1/items/list\`);
    }`,
    "api/routes.ts": `import express from "express"; const app = express();
      app.get("/live/:version/:tenant/:region/items/list", () => {});
      app.get("/app/:version/:tenant/:region/items/list", () => {});
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const rewrites = [
    {
      from: "/{region}/api/{channel}/{version}/{rest*}",
      to: "/{channel}/{version}/{tenant}/{region}/{rest*}",
      service: "api",
    },
  ];
  const options = {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
    config: {
      services: [
        { root: "web", name: "web" },
        { root: "api", name: "api" },
      ],
    },
  };
  const exact = await analyze(root, {
    ...options,
    resolvers: [createHttpResolver([], [], rewrites)],
  });
  assert.ok(!exact.edges.some((edge) => edge.confidence === "candidate"));
  const snapshot = await analyze(root, {
    ...options,
    resolvers: [createHttpResolver([], [], rewrites, true)],
  });
  const paths = new Map(snapshot.nodes.map((node) => [node.id, node.endpoint?.path]));
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.confidence === "candidate")
      .map((edge) => paths.get(edge.to))
      .sort(),
    ["/app/:version/:tenant/:region/items/list", "/live/:version/:tenant/:region/items/list"],
  );
  assert.ok(snapshot.unresolved.some((row) => row.reason === "ambiguous-http-suffix"));
});
