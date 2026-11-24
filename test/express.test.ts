import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { expressRules } from "../addons/express/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("Express expands chained routes, nested use arguments, and class-owned mounts", async (t) => {
  const root = await sourceWorkspace({
    "app.ts": `
      import express, { Router as createRouter } from "express";
      const paths = Object.freeze({ group: ["/one", "/two"] as const, root: "/items" });
      const direct = { paths: ["/x", "/y"] } as const;
      const child = express.Router({ mergeParams: true });
      const leaf = createRouter();
      const route = child.route(paths.root);
      route.get(load).post(save);
      child.get(direct.paths, load);
      child.use(guard, [leaf]);
      leaf.get("/nested", load);
      class App {
        private readonly app;
        constructor() {
          this.app = express();
          this.app.get("setting");
          const routers = [child, [leaf]] as const;
          this.app.use(paths.group, gate, ...routers, late);
          this.app.use(late);
        }
      }
      const partial = createRouter();
      partial.get(["/known", dynamic], load);
      const dyn = createRouter();
      dyn.get("/hidden", save);
      express().use(dynamic, dyn);
      function load() {} function save() {} function guard() {} function gate() {} function late() {}
      declare const dynamic: string;
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  const api = snapshot.nodes.filter((node) => node.kind === "api");
  assert.deepEqual([...new Set(api.map((node) => node.label))].sort(), [
    "GET /known",
    "GET /one/items",
    "GET /one/nested",
    "GET /one/x",
    "GET /one/y",
    "GET /two/items",
    "GET /two/nested",
    "GET /two/x",
    "GET /two/y",
    "GET /{dynamic}/hidden",
    "POST /one/items",
    "POST /two/items",
  ]);
  assert.equal(
    api.find((node) => node.endpoint?.path === "/{dynamic}/hidden")?.properties?.prefixKnown,
    false,
  );
  const post = api.find((node) => node.label === "POST /one/items")!;
  const names = new Map(snapshot.nodes.map((node) => [node.id, node.label]));
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.from === post.id && edge.kind === "call")
      .map((edge) => names.get(edge.to))
      .sort(),
    ["gate", "save"],
  );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        api.some((node) => node.id === edge.from && node.label === "GET /one/nested") &&
        names.get(edge.to) === "guard",
    ),
  );
  assert.equal(snapshot.diagnostics.filter((item) => item.code === "DYNAMIC_ROUTE").length, 1);
  assert.equal(
    snapshot.diagnostics.filter((item) => item.code === "DYNAMIC_ROUTER_MOUNT").length,
    1,
  );
});

test("Express leaves replaced class fields and locally defined freeze methods opaque", async (t) => {
  const root = await sourceWorkspace({
    "app.ts": `
      import express from "express";
      class App {
        app = express();
        replace() { this.app = external(); }
        configure() { this.app.get("/replaced", handler); }
      }
      function local() {
        const Object = { freeze: (value) => external() || value };
        const paths = Object.freeze({ item: "/unproven" });
        express().get(paths.item, handler);
      }
      function handler() {} declare function external(): any;
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  assert.deepEqual(
    snapshot.nodes.filter((node) => node.kind === "api"),
    [],
  );
  assert.equal(snapshot.diagnostics.filter((item) => item.code === "DYNAMIC_ROUTE").length, 1);
});

test("Express handler inputs follow controller members and handler factories", async (t) => {
  const root = await sourceWorkspace({
    "app.ts": `import express from "express";
const controller = {
  show: (req, res) => { res.cookie("seen", req.get("host")); },
  redirect: (kind) => (req, res) => { res.redirect(303, "/" + kind); },
};
const guard = {
  require: (enabled) => (req, res, next) => { if (!enabled) return next(); next(); },
};
const router = express.Router();
router.get("/show", controller.show);
router.get("/away", controller.redirect("home"));
router.get("/guarded", guard.require(true), controller.show);
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  for (const label of [
    "express::Request.get",
    "express::Response.cookie",
    "express::Response.redirect",
    "express::NextFunction",
  ])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
  assert.deepEqual(
    snapshot.unresolved.filter((row) => /^(req|res)\.|^next$/.test(row.expression)),
    [],
  );
});

test("Express handler inputs passed to source helpers keep their runtime roles", async (t) => {
  const root = await sourceWorkspace({
    "auth.ts": `const refresh = (req, res, next) => (options) => {
  if (options.optional) return next();
  res.cookie("session", "value");
  return next(new Error("expired"));
};
const plain = (req, res, next) => { req.get("accept"); next(); };
const mixed = (value) => value.get("accept");
export default (options) => (req, res, next) => {
  mixed(req);
  mixed(new Map());
  if (options.app) return refresh(req, res, next)(options);
  return plain(req, res, next);
};
`,
    "main.ts": `import express from "express";
import auth from "./auth";
const app = express();
app.get("/items", auth({ optional: true }), function handle(req, res) { res.json({}); });
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  assert.deepEqual(
    snapshot.unresolved.filter((row) => row.file === "auth.ts").map((row) => row.expression),
    ["value.get"],
  );
  for (const label of ["express::Response.cookie", "express::Request.get", "express::NextFunction"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "express-next-registration-order" &&
        edge.file === "auth.ts" &&
        snapshot.nodes.some((node) => node.id === edge.to && node.label === "handle"),
    ),
  );
});

test("Express registrations expand curried factories, spread arrays, and conditional handlers", async (t) => {
  const root = await sourceWorkspace({
    "middleware.ts": `const check = (field) => (req, res, next) => { req.get(field); next(); };
const finish = (req, res, next) => next();
const choose = (optional) => (field) => optional ? [check(field), finish] : [finish];
export const optional = choose(true);
export const nested = (options) => (field) => [check(field), finish];
export const shared = () => [check("shared"), finish];
export const collected = (fields) => {
  const handlers = [];
  fields.forEach((field) => handlers.push(check(field)));
  return [...handlers, ...shared(), finish];
};
export const members = { pick: (field) => [check(field), finish] };
export const either = (flag) => (flag ? check("a") : finish);
`,
    "main.ts": `import express from "express";
import { optional, nested, collected, members, either } from "./middleware";
const app = express();
app.get("/a", optional("a"), function a(req, res) { res.json({}); });
app.get("/b", nested({})("b"), function b(req, res) { res.json({}); });
app.get("/c", collected(["c"]), function c(req, res) { res.json({}); });
app.get("/d", members.pick("d"), either(true), function d(req, res) { res.json({}); });
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  assert.deepEqual(
    snapshot.unresolved
      .filter((row) => /handler/.test(row.reason))
      .map((row) => `${row.line}:${row.expression}:${row.reason}`),
    [],
  );
  for (const path of ["/a", "/b", "/c", "/d"]) {
    const api = snapshot.nodes.find((node) => node.kind === "api" && node.endpoint?.path === path)!;
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.from === api.id &&
          snapshot.nodes.some((node) => node.id === edge.to && node.label === "finish"),
      ),
      path,
    );
  }
});

test("Express next calls in handlers that factories return reach the following handler", async (t) => {
  const root = await sourceWorkspace({
    "middleware.ts": `export function check(code = 0) { return (req, res, next) => (code ? next() : next(new Error("x"))); }
export const validate = () => [check(0)];
export const both = () => [check(1), (req, res, next) => next()];
export const when = (test) => (req, res, next) => { if (!test(req)) { next(); return; } next(); };
`,
    "main.ts": `import express from "express";
import * as middleware from "./middleware";
const router = express.Router();
router.route("/a").get(middleware.validate(), function a(req, res) { res.json({}); });
router.get("/b", ...middleware.both(), function b(req, res) { res.json({}); });
router.get("/c", middleware.when(() => true), function c(req, res) { res.json({}); });
export default router;
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.line}:${row.expression}`),
    [],
  );
  const order = snapshot.edges
    .filter((edge) => edge.evidence === "express-next-registration-order")
    .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.ok(
    ["a", "b", "c"].every((label) => order.includes(label)),
    order.join(", "),
  );
});

test("Express routes passed on with next('route') link a request to each registration", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import express from "express";
const app = express();
app.get(
  "/items/:id",
  (req, res, next) => (/^\\d+$/.test(req.params.id) ? next() : next("route")),
  function byNumber(req, res) { res.json({}); },
);
app.get("/items/:id", function byName(req, res) { res.json({}); });
app.get("/other/:id", function first(req, res) { res.json({}); });
app.get("/other/:id", function second(req, res) { res.json({}); });
`,
    "client.ts": `export const item = (id: string) => fetch(\`/items/\${id}\`);
export const other = (id: string) => fetch(\`/other/\${id}\`);
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
    resolvers: [httpResolver],
  });
  /** Captured API nodes registered for one path. */
  const routes = (path: string) =>
    snapshot.nodes.filter((node) => node.kind === "api" && node.endpoint?.path === path);
  const item = snapshot.nodes.find((node) => node.label === "item")!;
  assert.deepEqual(
    routes("/items/:id").map((route) =>
      snapshot.edges.some((edge) => edge.from === item.id && edge.to === route.id),
    ),
    [true, true],
  );
  assert.ok(
    snapshot.unresolved.some(
      (row) => row.expression.includes("/other/") && row.reason.startsWith("ambiguous-endpoint:"),
    ),
  );
});

test("HEAD requests reach the GET route unless a HEAD route is registered", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import express from "express";
const app = express();
app.get("/status", function status(req, res) { res.end(); });
app.head("/probe", function probeHead(req, res) { res.end(); });
app.get("/probe", function probeGet(req, res) { res.end(); });
`,
    "client.ts": `export const status = () => fetch("/status", { method: "HEAD" });
export const probe = () => fetch("/probe", { method: "HEAD" });
export const create = () => fetch("/status", { method: "POST" });
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
    resolvers: [httpResolver],
  });
  /** Labels of the routes one function's requests reach. */
  const reached = (label: string) => {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    return snapshot.edges
      .filter((edge) => edge.from === owner.id && edge.kind === "http")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!)
      .filter((node) => node.kind === "api")
      .map((node) => node.label);
  };
  assert.deepEqual(reached("status"), ["GET /status"]);
  assert.deepEqual(reached("probe"), ["HEAD /probe"]);
  assert.deepEqual(reached("create"), []);
});

test("Express redirects hand off to the routes their locations match", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import express from "express";
declare const region: string;
const app = express();
app.get("/:region/:locale", function home(req, res) { res.end(); });
app.post("/sessions", function login(req, res) {
  if (req.query.next) return res.redirect(303, \`/\${region}/\${req.params.locale}\`);
  if (req.query.back) return res.redirect(String(req.query.back));
  res.redirect("https://accounts.example.com/start");
});
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules])],
    resolvers: [httpResolver],
  });
  const login = snapshot.nodes.find((node) => node.label === "login")!;
  const handoffs = snapshot.edges.filter((edge) => edge.from === login.id && edge.relation);
  assert.deepEqual(
    handoffs.map((edge) => [
      snapshot.nodes.find((node) => node.id === edge.to)!.label,
      edge.relation,
      edge.line,
    ]),
    [["GET /:region/:locale", "handoff", 6]],
  );
  // Redirects that leave for another site or an unknown location are not analysis gaps.
  assert.deepEqual(
    snapshot.unresolved.filter((item) => item.from === login.id),
    [],
  );
  assert.ok(!snapshot.nodes.some((node) => node.kind === "boundary"));
});

test("Express next calls in shared middleware hand off to each route's own handlers", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import express from "express";
const app = express();
const audit = (req, res, next) => { req.get("accept"); next(); };
app.get("/orders", audit, function listOrders(req, res) { res.json(load("orders")); });
app.get("/users", audit, function listUsers(req, res) { res.json(load("users")); });
function load(name: string) { return fetch("https://data.example/" + name); }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
  });
  /** Captured node with this label. */
  const node = (label: string) => snapshot.nodes.find((item) => item.label === label)!;
  const next = snapshot.edges.filter((edge) => edge.evidence === "express-next-registration-order");
  assert.deepEqual(
    next.map((edge) => [edge.relation, snapshot.nodes.find((item) => item.id === edge.to)!.label]),
    [
      ["handoff", "listOrders"],
      ["handoff", "listUsers"],
    ],
  );
  const reached = trace(snapshot, node("GET /orders").id, "down").nodes;
  assert.ok(reached.has(node("audit").id));
  assert.ok(reached.has(node("listOrders").id));
  assert.ok(!reached.has(node("listUsers").id));
  const callers = trace(snapshot, node("listUsers").id, "up").nodes;
  assert.ok(!callers.has(node("GET /orders").id));
});

test("Express handlers chosen by a conditional and chained Response calls keep their roles", async (t) => {
  const root = await sourceWorkspace({
    "middleware.ts": `export default (strict: boolean) =>
  strict
    ? (req, res, next) => { res.setHeader("x-mode", "strict"); next(); }
    : (req, res, next) => { next(); };
export const deny = (req, res, next) => (req.get("x-key") ? next() : res.status(403).json({}));
`,
    "main.ts": `import express from "express";
import mode, { deny } from "./middleware";
const app = express();
app.get("/items", mode(true), deny, function list(req, res) { res.status(200).type("json").send("[]"); });
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([expressRules])] });
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.line}:${row.expression}`),
    [],
  );
  /** Labels of the handlers a next() call in this file and line hands off to. */
  const following = (file: string, line: number) =>
    snapshot.edges
      .filter(
        (edge) =>
          edge.evidence === "express-next-registration-order" &&
          edge.file === file &&
          edge.line === line,
      )
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.deepEqual(following("middleware.ts", 3), ["deny"]);
  assert.deepEqual(following("middleware.ts", 4), ["deny"]);
  assert.deepEqual(following("middleware.ts", 5), ["list"]);
  for (const label of [
    "express::Response.json",
    "express::Response.type",
    "express::Response.send",
  ])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
});
