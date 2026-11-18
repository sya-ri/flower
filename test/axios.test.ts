import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { axiosRules } from "../addons/axios/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { createPythonAdapter } from "../addons/python/src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { analyze, trace } from "../src/index.ts";
import { sourceWorkspace } from "./helpers.ts";
import { pythonRules } from "./python-rules.ts";

test("an imported Axios instance reaches a re-exported FastAPI router and a typed SQLModel write", async (t) => {
  const root = await sourceWorkspace({
    "client/transport.ts": `import axios from "axios";
      export const transport=axios.create({baseURL:""});
      declare function runtimePrefix(): string;
      declare const deployment:boolean;
      const prefix=deployment ? runtimePrefix() : "";
      const urls={items:"items"} as const;
      function base(){return \`\${prefix}/api/\` || "/api/";}
      export function url(key:keyof typeof urls, params:Record<string,string>={}, legacy=false) {
        let value=urls[key];
        for(const name of Object.keys(params)) {value+=\`/\${params[name]}\`;}
        return \`\${legacy ? "/old/" : base()}\${value}\`;
      }`,
    "client/editor.ts": `import {transport,url} from "./transport";
      export function save(id:string){return transport.patch(\`\${url("items")}/\${id}\`,{});}`,
    "service/app.py":
      "from fastapi import FastAPI\nfrom api import items\napp = FastAPI()\napp.include_router(items, prefix='/api')\n",
    "service/api/__init__.py": "from .items import router as items\n",
    "service/api/items.py":
      "from fastapi import APIRouter\nfrom sqlmodel import Session\nfrom .models import Item\nrouter=APIRouter(prefix='/items')\ndef persist(session: Session, item: Item):\n    session.add(item)\n@router.patch('/{id}')\ndef edit(id: str, session: Session, item: Item):\n    def attempt():\n        persist(session, item)\n    attempt()\n",
    "service/api/models.py":
      "from sqlmodel import SQLModel\nclass Item(SQLModel, table=True):\n    id: str\n",
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    config: { projects: [{ root: "client" }, { root: "service" }] },
    adapters: [createTypeScriptAdapter([axiosRules]), createPythonAdapter(pythonRules)],
    resolvers: [httpResolver],
  });
  const save = snapshot.nodes.find((node) => node.label === "save")!;
  const endpoint = snapshot.nodes.find((node) => node.label === "PATCH /api/items/{id}")!;
  const store = snapshot.nodes.find((node) => node.kind === "store" && node.label === "item")!;
  const reached = trace(snapshot, save.id, "down");
  assert.ok(reached.nodes.has(endpoint.id));
  assert.ok(reached.nodes.has(store.id));
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.from === save.id &&
        edge.to === endpoint.id &&
        edge.evidence === "axios-conditional-request",
    ),
  );
  assert.ok(
    snapshot.edges.some(
      (edge) => reached.edges.has(edge.id) && edge.kind === "write" && edge.to === store.id,
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.from === save.id && item.reason === "conditional-axios-destination",
    ),
  );
});

test("Axios options override instance defaults while unrelated clients and mutable destinations stay distinct", async (t) => {
  const root = await sourceWorkspace({
    "client.ts": `import axios from "axios";
      const api=axios.create({baseURL:"/v1"});
      const change=axios.create({baseURL:"/v1"});
      const alias=change;
      declare const setting:string;
      alias.defaults.baseURL=setting;
      export function get(){return api.get("/items?unused=1");}
      export function search(){return api.get(\`/items\${setting ? \`?filter=\${setting}\` : ""}\`);}
      export function choose(){return api.get(\`/\${setting ? "items" : "archive"}\`);}
      export function edit(){return api.request({url:"/items",baseURL:"/v2",method:"PATCH"});}
      export function remove(){return api({url:"/items",method:"DELETE"});}
      export function mutable(){return change.get("/items");}
      export function matchingName(){const api={get(url:string){return url;}};return api.get("/items");}
    `,
    "routes.py":
      "from fastapi import FastAPI\napp=FastAPI()\n@app.get('/v1/items')\ndef read(): pass\n@app.get('/v1/archive')\ndef archive(): pass\n@app.patch('/v2/items')\ndef edit(): pass\n@app.delete('/v1/items')\ndef remove(): pass\n",
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([axiosRules]), createPythonAdapter(pythonRules)],
    resolvers: [httpResolver],
  });
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node.label]));
  const endpointIds = new Set(
    snapshot.nodes.filter((node) => node.kind === "api").map((node) => node.id),
  );
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.evidence === "axios-request" && endpointIds.has(edge.to))
      .map((edge) => [byId.get(edge.from), byId.get(edge.to)])
      .sort(),
    [
      ["edit", "PATCH /v2/items"],
      ["get", "GET /v1/items"],
      ["remove", "DELETE /v1/items"],
      ["search", "GET /v1/items"],
    ],
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => byId.get(item.from) === "mutable" && item.reason === "dynamic-address",
    ),
  );
  assert.ok(!snapshot.unresolved.some((item) => byId.get(item.from) === "matchingName"));
  assert.deepEqual(
    snapshot.edges
      .filter(
        (edge) => byId.get(edge.from) === "choose" && edge.evidence === "axios-finite-destinations",
      )
      .map((edge) => byId.get(edge.to))
      .sort(),
    ["GET /v1/archive", "GET /v1/items"],
  );
});
