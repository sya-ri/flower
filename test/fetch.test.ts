import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { expressRules } from "../addons/express/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { httpResolver, createHttpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";
import ts from "typescript";
import { addHttpInput } from "../addons/fetch/src/request.ts";
import { nodeDeclarations } from "../addons/node/src/index.ts";

test("fetch distinguishes environment-provided Node URLs from opaque URLs and dynamic path segments", async (t) => {
  const root = await sourceWorkspace({
    "main.mts": `import runtime from 'node:process';
const external = runtime.env['HOST'] ?? '';
export function request(key) {
  fetch(\`\${external}/records/\${key}\`);
  fetch(new Request(process.env.API_URL!));
  fetch(new URL('/items', process.env.SERVER));
  fetch(\`https://example.test/\${process.env.PATH_PART}\`);
}
export function shadow(process: { env: Record<string, string> }) { fetch(process.env.HOST); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules], undefined, [], nodeDeclarations)],
    resolvers: [httpResolver],
  });
  const runtime =
    snapshot.callBoundaries?.filter((row) => row.kind === "runtime-destination") ?? [];
  assert.deepEqual(
    runtime.map((row) => row.line),
    [4, 5, 6],
  );
  assert.ok(runtime.every((row) => row.evidence.includes("Node.js environment read")));
  assert.deepEqual(
    snapshot.unresolved.filter((row) => row.expression.startsWith("http:")).map((row) => row.line),
    [7, 9],
  );
});

test("registered HTTP inputs retain SDK and application callers without masking unknown inputs", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function transport(input){return fetch(input)}
export function application(unknown){transport('https://application.example/items');transport(unknown)}
export function replaced(input){input=opaque();return fetch(input)}
export function configured(input){return fetch(input,{method:'POST'})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter([
        (c) => ({
          id: "runtime-fixture",
          /**
           * Fixture registration supplies SDK input evidence independently of ordinary source callers.
           */
          prepare() {
            for (const file of c.files)
              for (const node of file.statements)
                if (ts.isFunctionDeclaration(node) && node.name) {
                  if (["transport", "replaced"].includes(node.name.text))
                    addHttpInput(c, node.parameters[0].name, {
                      address: "https://runtime.example/{param}",
                      inputKind: "url",
                      module: "runtime-sdk",
                      exported: "transport",
                    });
                  if (node.name.text === "configured") {
                    const target = c.addNode("external", "Configured integration", node, {
                      id: "configured-integration",
                      properties: { requestAddressKnown: false, implementationCaptured: false },
                    });
                    addHttpInput(c, node.parameters[0].name, {
                      targetId: target.id,
                      inputKind: "url",
                      module: "analysis-config",
                      exported: "destination",
                    });
                  }
                }
          },
        }),
        fetchRules,
      ]),
    ],
    resolvers: [createHttpResolver(["https://runtime.example", "https://application.example"])],
  });
  const transport = snapshot.nodes.find((node) => node.label === "transport")!;
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.from === transport.id &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label.includes("runtime.example"),
    ),
  );
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 1));
  assert.ok(snapshot.unresolved.some((gap) => gap.reason === "dynamic-address" && gap.line === 3));
  assert.ok(
    snapshot.edges.some((edge) => edge.to === "configured-integration" && edge.kind === "http"),
  );
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.httpAddress === "https://runtime.example/{param}" &&
        node.properties.implementationCaptured === false,
    ),
  );
});

test("fetch follows Request and URL aliases, clones, and ordered method overrides", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import {Hono} from 'hono'; const app=new Hono().post('/items',()=>1).patch('/items',()=>2).delete('/items',()=>3);
const address=new URL('/items','https://api.example');const options={method:'POST'} as const;const request=new Request(address,options);
export function create(){return fetch(request.clone())}
export function update(){return globalThis.fetch(new Request(request,{...options,method:'PATCH'}))}
export function remove(){const send=fetch;return send(request,{...options,method:'DELETE'})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, honoRules])],
    resolvers: [httpResolver],
    config: {
      services: [{ root: ".", name: "api", addresses: { http: ["https://api.example"] } }],
    },
  });
  for (const [name, method] of [
    ["create", "POST"],
    ["update", "PATCH"],
    ["remove", "DELETE"],
  ]) {
    const owner = snapshot.nodes.find((node) => node.label === name)!;
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.from === owner.id &&
          snapshot.nodes.find((node) => node.id === edge.to)?.endpoint?.method === method,
      ),
    );
  }
  assert.ok(!snapshot.unresolved.some((item) => item.reason === "endpoint-not-found"));
});

test("opaque requests and init spreads retain unknown methods and shadowed constructors are not evaluated", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import {Hono} from 'hono';const app=new Hono().get('/items',()=>1).post('/items',()=>2);
export function opaque(request,options){fetch(request);fetch('/items',options);fetch('/items',{method:'POST',...options})}
export function shadow(Request){return fetch(new Request('/items',{method:'POST'}))}
export function qualified(globalThis){return globalThis.fetch('/items')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, honoRules])],
    resolvers: [httpResolver],
  });
  assert.equal(
    snapshot.edges.filter(
      (edge) =>
        edge.kind === "http" && snapshot.nodes.find((node) => node.id === edge.to)?.kind === "api",
    ).length,
    0,
  );
  assert.ok(
    snapshot.nodes.some((node) => node.kind === "boundary" && node.label === "UNKNOWN /items"),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "globalThis.fetch"));
});

test("fetch keeps a method when an options helper returns agreeing rest objects", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import {Hono} from 'hono'; const app=new Hono().post('/items',()=>1).put('/items',()=>2);
type Options={method:string;headers?:Record<string,string>;body?:string};
function filtered(options:Options):Options{const {headers,...rest}=options;if(!headers)return {...rest};return {headers,...rest}}
const send=(method:string,body:string)=>fetch('https://api.example/items',filtered({method,body}));
export function create(){return fetch('https://api.example/items',filtered({method:'POST',body:'x'}))}
export function replace(){return send('PUT','x')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, honoRules])],
    resolvers: [httpResolver],
    config: {
      services: [{ root: ".", name: "api", addresses: { http: ["https://api.example"] } }],
    },
  });
  for (const method of ["POST", "PUT"])
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.kind === "http" &&
          snapshot.nodes.find((node) => node.id === edge.to)?.endpoint?.method === method,
      ),
      method,
    );
  assert.ok(!snapshot.unresolved.some((item) => item.reason === "dynamic-method"));
});

test("a path segment chosen among literals links each choice instead of an ambiguous route", async (t) => {
  const root = await sourceWorkspace({
    "server.ts": `import express from "express";
const app = express();
app.get("/web/items/:id", function web(req, res) { res.json({}); });
app.get("/app/items/:id", function native(req, res) { res.json({}); });
`,
    "client.ts": `const channel = (agent: string) => {
  if (agent.includes("App")) {
    return "app";
  } else {
    return "web";
  }
};
const base = (agent: string) => \`/\${channel(agent)}\`;
export function load(agent: string, id: string) {
  return fetch(\`\${base(agent)}/items/\${id}\`);
}
export function other(kind: string, id: string) {
  return fetch(\`/\${kind}/items/\${id}\`);
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([expressRules, fetchRules])],
    resolvers: [httpResolver],
  });
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  /**
   * Route paths an HTTP call from a function reaches.
   */
  const reached = (from: string) =>
    snapshot.edges
      .filter((edge) => edge.from === from && edge.kind === "http")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.endpoint?.path)
      .sort();
  assert.deepEqual(reached(load.id), ["/app/items/:id", "/web/items/:id"]);
  assert.deepEqual(
    snapshot.unresolved.filter((row) => row.file === "client.ts").map((row) => row.line),
    [13],
  );
});

test("a path typed as a finite union of string literals emits one request per literal", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "type Endpoint='/api/alpha'|'/api/beta';",
      "export function load(endpoint:Endpoint,query:string){return fetch(`${endpoint}?${query}`)}",
      "export function wide(endpoint:string){return fetch(endpoint)}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([fetchRules])] });
  const addresses = snapshot.unresolved
    .filter((item) => item.expression.startsWith("http:"))
    .map((item) => item.expression)
    .sort();
  assert.deepEqual(addresses, [
    "http:GET /api/alpha",
    "http:GET /api/beta",
    "http:UNKNOWN {dynamic}",
  ]);
});
