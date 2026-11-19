import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("recursive URL aliases and unknown callers retain gaps without poisoning known request bindings", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { hono: "4.0.0" } }),
    "main.ts": `import{Hono}from'hono';new Hono().get('/known',()=>new Response());function send(url){return fetch(url)}export function known(){return send('/known')}export function unknown(url){return send(url)}export function cyclic(){const url=url+'/x';return fetch(url)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, fetchRules])],
    resolvers: [httpResolver],
  });
  const known = snapshot.nodes.find((node) => node.label === "known")!;
  const reachable = trace(snapshot, known.id, "down");
  assert.ok(!snapshot.unresolved.some((item) => reachable.nodes.has(item.from)));
  assert.equal(snapshot.unresolved.length, 2);
  assert.ok(snapshot.unresolved.every((item) => item.reason === "dynamic-address"));
});

test("shared request helpers retain caller URLs and methods without joining unrelated endpoints", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { hono: "4.0.0" } }),
    "main.ts": `import{Hono}from'hono';new Hono().post('/a',()=>new Response()).get('/b',()=>new Response());function send(url,init={}){return fetch(url,{...init})}function forward(url,options){return send(url,options)}export function screenA(){return forward('/a',{method:'POST'})}export function screenB(){return forward('/b')}export function unknown(input){return fetch(input)}function based(base,path){return fetch(base+path)}export function relative(){return based('https://api.example','/b')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, fetchRules])],
    resolvers: [httpResolver],
    config: {
      services: [{ root: ".", name: "api", addresses: { http: ["https://api.example"] } }],
    },
  });
  for (const [label, path, other] of [
    ["screenA", "POST /a", "GET /b"],
    ["screenB", "GET /b", "POST /a"],
    ["relative", "GET /b", "POST /a"],
  ]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    const reachable = trace(snapshot, owner.id, "down");
    assert.ok(
      snapshot.nodes.some(
        (node) => node.kind === "api" && node.label === path && reachable.nodes.has(node.id),
      ),
      label,
    );
    assert.ok(
      !snapshot.nodes.some(
        (node) => node.kind === "api" && node.label === other && reachable.nodes.has(node.id),
      ),
      label,
    );
  }
  assert.equal(snapshot.unresolved.length, 1);
  const unknown = snapshot.nodes.find((node) => node.label === "unknown")!;
  assert.equal(snapshot.unresolved[0].from, unknown.id);
});

test("request objects forwarded whole keep caller URLs unless a forwarder replaces their path", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { hono: "4.0.0" } }),
    "api.ts": `import{Hono}from'hono';new Hono().post('/items',()=>new Response()).put('/items',()=>new Response()).get('/items',()=>new Response());`,
    "main.ts": `type Req={endpoint:string;body?:object;q?:string};
function addQuery(url:string,q:string){let copy=url;copy+=(copy.indexOf('?')===-1?'?':'&')+q;return copy}
function addPath(url:string,q:string){let copy=url;copy+='/'+q;return copy}
function withBody(method:string,{endpoint,body}:Req){return fetch(endpoint,{method,body:JSON.stringify(body)})}
function post(data:Req){if(data.q){data.endpoint=addQuery(data.endpoint,data.q)}return withBody('POST',data)}
function put(data:Req){data.endpoint=data.endpoint+'?'+data.q;return withBody('PUT',data)}
function get({endpoint,q}:Req){endpoint=endpoint||'/';if(q){endpoint=addQuery(endpoint,q)}return fetch(endpoint)}
function request({method,...rest}:Req&{method:string}){switch(method){case 'POST':return post(rest);case 'PUT':return put(rest);default:return get(rest)}}
export function create(){return request({method:'POST',endpoint:'/items',q:'a'})}
export function update(){return request({method:'PUT',endpoint:'/items',q:'a'})}
export function load(){return request({method:'GET',endpoint:'/items',q:'a'})}
function moved(data:Req){data.endpoint='/other';return withBody('POST',data)}
function nested({endpoint,q}:Req){endpoint=addPath(endpoint,q!);return fetch(endpoint,{method:'POST'})}
export function relocate(){return moved({endpoint:'/items'})}
export function descend(){return nested({endpoint:'/items',q:'a'})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([honoRules, fetchRules])],
    resolvers: [httpResolver],
  });
  for (const [label, path] of [
    ["create", "POST /items"],
    ["update", "PUT /items"],
    ["load", "GET /items"],
    ["relocate", undefined],
    ["descend", undefined],
  ] as [string, string | undefined][]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    const reachable = trace(snapshot, owner.id, "down");
    const routes = snapshot.nodes
      .filter((node) => node.kind === "api" && reachable.nodes.has(node.id))
      .map((node) => node.label);
    assert.deepEqual(routes, path ? [path] : [], label);
  }
  assert.equal(snapshot.unresolved.length, 2);
  assert.ok(snapshot.unresolved.every((item) => item.reason === "dynamic-address"));
});
