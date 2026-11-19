import assert from "node:assert/strict";
import { rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { analyze, discover } from "../src/index.ts";
import { runProcess } from "../src/addon.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { expressRules } from "../addons/express/src/index.ts";
import { fetchRules, serverHttpRules } from "../addons/fetch/src/index.ts";
import { createHttpResolver } from "../addons/http/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { npmDeclarations } from "../addons/npm-types/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("executable response limits are configurable and warn before reaching the cap", async () => {
  const warning: string[] = [];
  const command = [
    process.execPath,
    "-e",
    "process.stdout.write(JSON.stringify({value:'a'.repeat(100)}))",
  ];
  await assert.rejects(
    runProcess(command, {}, process.cwd(), 10_000, undefined, 100),
    /maxResponseBytes/,
  );
  assert.deepEqual(
    await runProcess(command, {}, process.cwd(), 10_000, (line) => warning.push(line), 130),
    { value: "a".repeat(100) },
  );
  assert.equal(warning.length, 1);
  assert.match(warning[0], /approaching its limit/);
});

test("declared deployment roots own nested projects and directory fallback prunes only excluded names", async (t) => {
  const root = await sourceWorkspace({
    "web/packages/a/index.ts": "export function a() {}",
    "web/packages/b/index.ts": "export function b() {}",
    "web/packages/b/node_modules/noise/index.ts": "export function noise() {}",
    "standalone/index.ts": "export function other() {}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = await discover(
    root,
    {
      exclude: ["**/node_modules/**"],
      projects: [{ root: "web/packages/a" }, { root: "web/packages/b" }, { root: "standalone" }],
      services: [
        { name: "web", root: "web" },
        { name: "b", root: "web/packages/b" },
      ],
    },
    [".ts"],
  );
  assert.deepEqual(
    workspace.files.map((file) => [file.path, file.serviceId]),
    [
      ["standalone/index.ts", "service:default:standalone"],
      ["web/packages/a/index.ts", "service:web"],
      ["web/packages/b/index.ts", "service:b"],
    ],
  );
});

test("Express retains unknown mounts and recognizes registered middleware and handler inputs", async (t) => {
  const root = await sourceWorkspace({
    "paths.ts": 'export default { nested: { known: "/known" } };',
    "middleware.ts": "export default (req, res, next) => { req.get('accept'); next(); };",
    "main.ts": `import express from "express";
import parser from "opaque-parser";
import middleware from "./middleware";
import paths from "./paths";
const app = express();
const child = express.Router();
app.use(parser.json());
app.use([paths.nested.known, dynamicPrefix()], child);
child.use(middleware);
child.post("/items", function handle(req, res) { return res.cookie("key", "value").json({}); });
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  const endpoints = snapshot.nodes.filter((node) => node.kind === "api");
  assert.ok(
    endpoints.some((node) => node.endpoint?.path === "/known/items"),
    endpoints.map((node) => node.label).join(", "),
  );
  assert.ok(
    endpoints.some(
      (node) =>
        node.endpoint?.path === "/{dynamic}/items" && node.properties?.prefixKnown === false,
    ),
  );
  assert.deepEqual(
    snapshot.diagnostics
      .filter((row) => row.code === "DYNAMIC_ROUTER_MOUNT")
      .map((row) => row.line),
    [8],
  );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "express-next-registration-order" &&
        snapshot.nodes.some((node) => node.id === edge.to && node.label === "handle"),
    ),
  );
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.evidence === "http-middleware-registration" && edge.file === "main.ts",
    ),
  );
  for (const label of ["express::Request.get", "express::Response.cookie"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
});

test("typed curried and source-wrapped library results retain their declared call and method ownership", async (t) => {
  const root = await sourceWorkspace({
    "package.json": '{"type":"module","dependencies":{"missing-task":"1"}}',
    "main.ts": `import { fork, create } from "example-task";
import { make } from "missing-task";
const custom = (environment: string) => (value: number) => create(environment.length + value);
export function use() {
  fork(1)(2)(3);
  const later = fork(1)(2);
  later(3);
  create(1).pipe(2);
  custom("stage")(2).pipe(3);
}
export function missing() { return make().run(); }
let shared;
const client = () => {
  if (shared === undefined) shared = make();
  return shared;
};
export function cached() { return client().run(); }
let task: ReturnType<typeof create> | undefined;
const current = () => {
  if (!task) task = create(1);
  return task;
};
export function reused() { current().pipe(2); }
let chosen: ReturnType<typeof create>;
const choose = (flag: number) => {
  if (flag) chosen = flag > 1 ? create(1) : create(2);
  return chosen!;
};
export function picked() { choose(1).pipe(3); }
export function dynamic(value) { return value.run(); }`,
    "logger.ts": `import { make } from "missing-task";
const root = make();
export const logger = root.child("app");`,
    "report.ts": `import { logger } from "./logger";
export function report() { logger.error("failed"); }`,
    "node_modules/example-task/package.json":
      '{"name":"example-task","version":"1","types":"types.d.ts"}',
    "node_modules/example-task/types.d.ts": `export function fork(value: number): (value: number) => (value: number) => void;
export interface Task { pipe(value: number): Task; }
export function create(value: number): Task;`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const selected = npmDeclarations(root, ["example-task"]);
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([], undefined, [], selected.declarations)],
  });
  const use = snapshot.nodes.find((node) => node.label === "use")!;
  assert.deepEqual(
    snapshot.unresolved.filter((row) => row.from === use.id).map((row) => row.expression),
    [],
  );
  assert.ok(snapshot.nodes.some((node) => node.label.includes("fork returned callable")));
  assert.equal(
    snapshot.edges.filter(
      (edge) =>
        edge.from === use.id &&
        snapshot.nodes.some(
          (node) => node.id === edge.to && node.label === "example-task::Task.pipe",
        ),
    ).length,
    2,
  );
  assert.ok(
    snapshot.unresolved.some(
      (row) =>
        row.expression === "make().run" && row.reason === "missing-dependency-types:missing-task",
    ),
  );
  for (const expression of ["client().run", "logger.error"])
    assert.ok(
      snapshot.unresolved.some(
        (row) =>
          row.expression === expression && row.reason === "missing-dependency-types:missing-task",
      ),
      expression,
    );
  for (const label of ["reused", "picked"]) {
    const caller = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.from === caller.id &&
          snapshot.nodes.some(
            (node) => node.id === edge.to && node.label === "example-task::Task.pipe",
          ),
      ),
      label,
    );
  }
  assert.ok(
    snapshot.unresolved.some(
      (row) => row.expression === "value.run" && row.reason === "dynamic-call",
    ),
  );
});

test("class fields keep the library values their initializers and assignments supply", async (t) => {
  const root = await sourceWorkspace({
    "package.json": '{"type":"module"}',
    "main.ts": `import { fork, create, type Task } from "example-task";
export class Panel {
  later = fork(1)(2);
  task = create(1);
  replaced = create(2);
  assigned: Task;
  constructor() { this.assigned = create(3); }
  go() { this.later(3); this.task.pipe(1); this.assigned.pipe(3); }
  change() { this.replaced.pipe(2); }
  swap() { this.replaced = other(); }
}
function other(): any { return undefined; }
`,
    "node_modules/example-task/package.json":
      '{"name":"example-task","version":"1","types":"types.d.ts"}',
    "node_modules/example-task/types.d.ts": `export function fork(value: number): (value: number) => (value: number) => void;
export interface Task { pipe(value: number): Task; }
export function create(value: number): Task;`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const selected = npmDeclarations(root, ["example-task"]);
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([], undefined, [], selected.declarations)],
  });
  assert.deepEqual(
    snapshot.unresolved.map((row) => row.expression),
    ["ThisKeyword.replaced.pipe"],
  );
  const go = snapshot.nodes.find((node) => node.label === "go")!;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.from === go.id && edge.kind === "library")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label)
      .sort(),
    ["example-task::Task.pipe", "example-task::fork returned callable"],
  );
});

test("a warm dependency cache is reused and a changed package declaration invalidates it", async (t) => {
  const root = await sourceWorkspace({
    "package.json": '{"type":"module"}',
    "node_modules/example-types/package.json":
      '{"name":"example-types","version":"1","types":"index.d.ts"}',
    "node_modules/example-types/index.d.ts": "export declare const test: number;",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, ".cache", "types.json");
  const first = npmDeclarations(root, ["example-types"], ["."], [], cache);
  assert.equal(first.declarations[0]?.version, "1");
  await utimes(cache, 100, 100);
  const timestamp = (await stat(cache)).mtimeMs;
  assert.deepEqual(npmDeclarations(root, ["example-types"], ["."], [], cache), first);
  assert.equal((await stat(cache)).mtimeMs, timestamp);
  await writeFile(
    join(root, "node_modules/example-types/package.json"),
    '{"name":"example-types","version":"2.0","types":"index.d.ts"}',
  );
  const updated = npmDeclarations(root, ["example-types"], ["."], [], cache);
  assert.equal(updated.declarations[0]?.version, "2.0");
});

test("TypeScript discovery does not load configured declaration modules", async (t) => {
  const root = await sourceWorkspace({
    "package.json": '{"name":"fixture"}',
    "provider.mjs":
      'throw new Error("analysis-only provider loaded"); export const declarations = [];',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = [
    process.execPath,
    join(process.cwd(), "addons/typescript/dist/cli.js"),
    "--declarations",
    `${join(root, "provider.mjs")}#declarations`,
  ];
  const discovered = await runProcess(
    command,
    { protocolVersion: 1, action: "discover", root },
    root,
  );
  assert.match(JSON.stringify(discovered), /fixture/);
});

test("fetch recovers requests through object forwarding, query-only writes and gateway rewrites", async (t) => {
  const root = await sourceWorkspace({
    "web.ts": `export function send(data) { return route({ method: "POST", endpoint: \`/eu/api/web/v1/en/items/\${data.id}\`, params: data.params }); }
function route({ method, endpoint, ...options }) {
  switch (method) {
    case "POST": return post({ endpoint, ...options });
    case "GET": return fetch(endpoint);
  }
}
const query = (uri, text) => \`\${uri}?filter=\${text}\`;
const rest = ({ endpoint, ...init }) => init;
function post(data) {
  if (data.params) data.endpoint = query(data.endpoint, data.params);
  return transport(data.endpoint, { method: "POST", ...rest(data) });
}
function transport(input, init) { return Promise.race([fetch(input, init), Promise.resolve()]); }
`,
    "api/index.ts": `import express from "express";
const app = express();
app.post("/web/:version/:tenant/:region/:language/items/:id", function receive() {});
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
    config: { services: [{ name: "api", root: "api" }] },
    resolvers: [
      createHttpResolver(
        [],
        [],
        [
          {
            from: "/{region}/api/{channel}/{version}/{lang}/{rest*}",
            to: "/{channel}/{version}/{tenant}/{region}/{lang}/{rest*}",
            service: "api",
          },
        ],
      ),
    ],
  });
  const endpoint = snapshot.nodes.find((node) => node.kind === "api")!;
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.to === endpoint.id && edge.evidence?.includes("Gateway rewrite"),
    ),
    JSON.stringify(snapshot.unresolved.filter((row) => row.expression.startsWith("http:"))),
  );
  assert.ok(
    !snapshot.edges.some(
      (edge) => edge.kind === "http" && edge.file === "web.ts" && edge.line === 5,
    ),
  );
});

test("curried source contracts identify a logical service without reading configuration values", async (t) => {
  const root = await sourceWorkspace({
    "client.ts":
      "export const createClient = (environment) => (input) => execute(environment, input);",
    "main.ts": `import { createClient as client } from "./client";
export function run(env) { return client(env)({ url: env.platforms.search.endpoints.lookup, verb: "post" }); }`,
    "search/index.ts": "export const service = true;",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter([
        (c) =>
          serverHttpRules(c, [
            {
              file: "client.ts",
              export: "createClient",
              call: 2,
              methodProperty: "verb",
              pathProperty: "url",
              pathFrom: "*.platforms.{service}.endpoints.{operation}",
            },
          ]),
      ]),
    ],
    config: { services: [{ root: "search", name: "search" }] },
    resolvers: [createHttpResolver()],
  });
  const target = snapshot.nodes.find((node) => node.properties?.requestAddressKnown === false);
  assert.equal(target?.label, "POST search:lookup");
  assert.equal(target?.serviceId, "service:search");
  assert.ok(
    snapshot.callBoundaries?.some(
      (row) =>
        row.target.endsWith("search:lookup") && row.evidence.includes("runtime configuration"),
    ),
  );
});

test("source contracts read configured paths through aliases, filled placeholders, sub-paths, and base URLs", async (t) => {
  const root = await sourceWorkspace({
    "client.ts":
      "export const createClient = (environment) => (input) => execute(environment, input);",
    "main.ts": `import { createClient as client } from "./client";
export function filled(env, id) { return client(env)({ url: env.platforms.search.endpoints.item.replace(":id", id), verb: "get" }); }
export function nested(env, id) { return client(env)({ url: \`\${env.platforms.search.endpoints.items}/\${id}\`, verb: "get" }); }
export function joined(env, id) { return client(env)({ url: env.platforms.search.endpoints.items + "/" + id, verb: "delete" }); }
export function picked(env) { const { endpoints } = env.platforms.search; return client(env)({ url: endpoints.picked, verb: "get" }); }
export function deep(env) { const { platforms: { search } } = env; return client(env)({ url: search.endpoints.deep, verb: "get" }); }
export function param({ platforms }) { return client({})({ url: platforms.search.endpoints.param, verb: "get" }); }
export function based(env, id) { return client(env)({ url: \`\${env.platforms.search.baseUri}/items/\${id}?full=1\`, verb: "get" }); }
export function prefixed(env) { return client(env)({ url: \`v1/\${env.platforms.search.endpoints.items}\`, verb: "get" }); }
export function wrapped(env, flag) { return client(env)({ url: \`\${env.platforms.search.endpoints.wrapped}\`, ...(flag && { query: { flag } }), verb: "get" }); }
export function guarded(env, flag) { return client(env)({ url: env.platforms.search.endpoints.guarded, ...(flag ? { verb: "post" } : {}) }); }
export function swapped(env, other) { let search = env.platforms.search; search = other; return client(env)({ url: search.endpoints.swapped, verb: "get" }); }`,
    "search/index.ts": "export const service = true;",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter([
        (c) =>
          serverHttpRules(c, [
            {
              file: "client.ts",
              export: "createClient",
              call: 2,
              methodProperty: "verb",
              pathProperty: "url",
              pathFrom: [
                "*.platforms.{service}.endpoints.{operation}",
                "*.platforms.{service}.baseUri",
              ],
            },
          ]),
      ]),
    ],
    config: { services: [{ root: "search", name: "search" }] },
    resolvers: [createHttpResolver()],
  });
  const targets = new Map(
    snapshot.edges
      .filter((edge) => edge.kind === "http")
      .map((edge) => [
        snapshot.nodes.find((node) => node.id === edge.from)!.label,
        snapshot.nodes.find((node) => node.id === edge.to)!.label,
      ]),
  );
  assert.deepEqual(Object.fromEntries(targets), {
    filled: "GET search:item",
    nested: "GET search:items",
    joined: "DELETE search:items",
    picked: "GET search:picked",
    deep: "GET search:deep",
    param: "GET search:param",
    based: "GET search:/items/{param}",
    wrapped: "GET search:wrapped",
    guarded: "UNKNOWN search:guarded",
    prefixed: "GET {dynamic}",
    swapped: "GET {dynamic}",
  });
});

test("React Redux and router registrations supply callback props and a mapper's dispatch", async (t) => {
  const root = await sourceWorkspace({
    "component.tsx": `import { connect } from "react-redux";
import { withRouter } from "react-router-dom";
import { compose } from "redux";
function reset() {}
function map(dispatch) { return { reset: () => dispatch(reset()) }; }
class Screen {
  render() { this.props.reset(); this.props.history.push("/home"); this.props.onDone?.(); }
}
export const Wrapped = compose(connect(null, map), withRouter)(Screen);
export function View() { return <Wrapped />; }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  for (const label of ["redux::Dispatch", "@types/history::History.push"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "onDone omitted" && node.properties?.valueAbsent === true,
    ),
  );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "react-hoc-prop" &&
        snapshot.nodes.some((node) => node.id === edge.to && node.label === "reset"),
    ),
  );
  assert.ok(
    !snapshot.unresolved.some((row) =>
      ["dispatch", "this.props.reset", "this.props.history.push"].includes(row.expression),
    ),
  );
});
