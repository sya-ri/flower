import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("fallback operators, computed members, and array iteration reach source callables", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "function coreItem(){return {}}",
      "function custom(){return {}}",
      "export function create(make?:()=>object){const build=make??coreItem;return build()}",
      "export function both(){return [create(),create(custom)]}",
      "const slice=(key:string)=>{const setter=`set${key}`;return {[setter]:(value:string)=>value}};",
      "export function rename(){const base=slice('Title');return base.setTitle('x')}",
      "function first(){return true}",
      "function second(){return false}",
      "const checks=[first,second];",
      "export function all(){return [...checks,first].every((check)=>check())}",
      "export function kept(){return checks.filter(Boolean).map((check)=>check())}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
  /**
   * Labels of source functions called from one function.
   */
  const callees = (name: string) =>
    snapshot.edges
      .filter((edge) => edge.from === snapshot.nodes.find((node) => node.label === name)?.id)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.ok(callees("create").includes("coreItem"));
  /**
   * Labels of source functions called on one line.
   */
  const calledOn = (line: number) =>
    snapshot.edges
      .filter((edge) => edge.line === line && edge.kind === "call")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  // `base.setTitle` reaches the setter declared under the computed key.
  assert.ok(calledOn(6).length > 0);
  for (const line of [10, 11])
    assert.ok(
      ["first", "second"].every((name) => calledOn(line).includes(name)),
      `${line}: ${calledOn(line).join(", ")}`,
    );
});

test("rest props and literal-typed keys keep forwarding source callbacks", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "function uploadImage(){return 'image'}",
      "function uploadVideo(){return 'video'}",
      "const byKind={image:{upload:uploadImage},video:{upload:uploadVideo}} as const;",
      "function pick(kind:'image'|'video'){return byKind[kind].upload()}",
      "function inner(options:{onDone:()=>void;label:string}){options.onDone()}",
      "function outer({label,...rest}:{label:string;onDone:()=>void}){return inner({...rest,label})}",
      "function done(){}",
      "export function run(){pick('image');outer({label:'a',onDone:done})}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
  /**
   * Labels of nodes reached from one line.
   */
  const targets = (line: number) =>
    snapshot.edges
      .filter((edge) => edge.line === line)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.ok(["uploadImage", "uploadVideo"].every((name) => targets(4).includes(name)));
  assert.ok(targets(5).includes("done"));
});

test("array parameters supplied as literals iterate their callers' elements", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "function first(){return true}",
      "function second(){return false}",
      "function all(checks:(()=>boolean)[]){return checks.every((check)=>check())}",
      "function grow(checks:(()=>boolean)[]){checks.push(first);return checks.some((check)=>check())}",
      "export function run(){return [all([first]),all([second]),grow([second])]}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  // The pushed array may hold callbacks the literals do not show, so its iteration stays unknown.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    ["4:check"],
  );
});

test("arguments read under a presence guard do not supply their absence", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "function done(){}",
      "function submit(actions:{save:()=>void}){actions.save()}",
      "function unguarded(actions?:{save:()=>void}){actions!.save()}",
      "export function update(config:{create?:{save:()=>void}}){if(config.create)submit(config.create);config.create&&submit(config.create);unguarded(config.create)}",
      "export function both(){update({create:{save:done}});update({})}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  // The unguarded caller still forwards the omitted value.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    ["3:actions.save"],
  );
});
