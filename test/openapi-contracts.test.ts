import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, contractCoverage } from "../src/index.ts";
import { sourceWorkspace } from "./helpers.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { openapiFetchRules } from "../addons/openapi-fetch/src/index.ts";
import { openapiAdapter } from "../addons/openapi/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";

/**
 * A small synthetic contract with parameters, a referenced body schema, and nested array items.
 */
const contract = {
  openapi: "3.1.0",
  info: { title: "records", version: "1" },
  paths: {
    "/records": {
      get: {
        operationId: "listRecords",
        parameters: [
          { name: "page", in: "query", schema: { type: "integer" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "name", in: "query", schema: { type: "string" } },
          { name: "sort", in: "query", schema: { type: "string" } },
        ],
      },
      post: {
        operationId: "createRecord",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Input" } } },
        },
      },
    },
    "/records/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      get: { operationId: "getRecord" },
      delete: { operationId: "deleteRecord" },
    },
  },
  components: {
    schemas: {
      Input: {
        type: "object",
        required: ["title"],
        properties: {
          title: { type: "string" },
          note: { type: "string" },
          tags: { type: "array", items: { $ref: "#/components/schemas/Tag" } },
        },
      },
      Tag: { type: "object", properties: { label: { type: "string" }, color: { type: "string" } } },
    },
  },
};

test("openapi-fetch requests link to declared operations and expose unsupplied inputs", async (t) => {
  const root = await sourceWorkspace({
    "client.ts":
      "import createClient from 'openapi-fetch';export const client=createClient({baseUrl:process.env.API_URL});",
    "records.ts": [
      "import {client} from './client.ts';",
      "export function list(filter){return client.GET('/records',{params:{query:{page:1,...filter}}})}",
      "export function search(){return list({name:'a'})}",
      "export function load(id:string){return client.GET('/records/{id}',{params:{path:{id}}})}",
      "function toInput(title,tags){return {title,tags:tags.map((tag)=>({label:tag.label}))}}",
      "export function create(title:string,tags:{label:string;color?:string}[]){return client.POST('/records',{body:toInput(title,tags)})}",
      "export function unknown(query:{sort?:string}){return client.GET('/records',{params:{query}})}",
    ].join("\n"),
    "unrelated.ts": "export function other(cache){return cache.GET('/records')}",
    "contract/openapi.json": JSON.stringify(contract, null, 2),
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([openapiFetchRules]), openapiAdapter],
    resolvers: [httpResolver],
  });
  const requests = snapshot.edges.filter((edge) =>
    edge.evidence.startsWith("openapi-fetch-client"),
  );
  assert.equal(requests.length, 4);
  assert.ok(!snapshot.edges.some((edge) => edge.file === "unrelated.ts" && edge.protocol));
  const byLabel = new Map(
    contractCoverage(snapshot).endpoints.map((endpoint) => [endpoint.label, endpoint]),
  );
  const list = byLabel.get("GET /records")!;
  assert.equal(list.callers, 2);
  // `sort` is an optional member of a declared type, so only that member remains uncertain.
  assert.deepEqual(
    list.unusedInputs.map((input) => input.name),
    ["limit"],
  );
  assert.deepEqual(
    list.uncertainInputs.map((input) => input.name),
    ["sort"],
  );
  const create = byLabel.get("POST /records")!;
  assert.deepEqual(
    create.unusedInputs.map((input) => input.name),
    ["note", "tags.color"],
  );
  assert.deepEqual(byLabel.get("GET /records/{id}")!.unusedInputs, []);
  assert.deepEqual(contractCoverage(snapshot).uncalled.length, 1);
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "DELETE /records/{id}" && node.properties?.sourceRole === "contract",
    ),
  );
});

test("openapi-fetch reports undeclared inputs and fully known unused parameters", async (t) => {
  const root = await sourceWorkspace({
    "api.ts": [
      "import {createClient} from 'openapi-fetch';",
      "const api=createClient({baseUrl:'https://records.example'});",
      "export function list(){return api.GET('/records',{params:{query:{page:1,limit:10,typo:true}}})}",
    ].join("\n"),
    "openapi.json": JSON.stringify(contract),
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([openapiFetchRules]), openapiAdapter],
    resolvers: [httpResolver],
    config: {
      services: [{ name: "records", root: ".", addresses: { http: ["https://records.example"] } }],
    },
  });
  const list = contractCoverage(snapshot).endpoints.find(
    (endpoint) => endpoint.label === "GET /records",
  )!;
  assert.equal(list.callers, 1);
  assert.deepEqual(
    list.unusedInputs.map((input) => input.name),
    ["name", "sort"],
  );
  assert.deepEqual(
    list.undeclaredInputs.map((input) => `${input.location}:${input.name}`),
    ["query:typo"],
  );
});

test("a custom openapi-fetch transport forwards each client request to its runtime receiver", async (t) => {
  const root = await sourceWorkspace({
    "client.ts": [
      "import createClient from 'openapi-fetch';",
      "async function send(request:Request){const response=await fetch(request);return response}",
      "export const client=createClient({baseUrl:process.env.API_URL,fetch:send});",
      "export const plain=createClient({baseUrl:process.env.API_URL,fetch:(request)=>fetch(request)});",
      "export function list(){return client.GET('/records',{params:{query:{page:1}}})}",
    ].join("\n"),
    "openapi.json": JSON.stringify(contract),
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, openapiFetchRules]), openapiAdapter],
    resolvers: [httpResolver],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
  // Each client has its own runtime receiver, reached by the request its transport forwards.
  const receivers = snapshot.nodes.filter(
    (node) =>
      node.properties?.libraryExport === "createClient fetch" &&
      node.properties.requestAddressKnown === false,
  );
  assert.equal(receivers.length, 2);
  for (const receiver of receivers)
    assert.equal(snapshot.edges.filter((edge) => edge.to === receiver.id).length, 1);
  assert.ok(snapshot.edges.some((edge) => edge.evidence.startsWith("openapi-fetch-client")));
});
