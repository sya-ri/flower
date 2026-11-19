import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("private native Set iterations retain captured listeners while escaped and shadowed collections remain unknown", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function finish(){}const listeners=new Set<()=>void>([save]);const alias=listeners;function subscribe(listener){alias.add(listener)}export function register(){subscribe(finish)}export function notify(){for(const listener of listeners)listener()}export function values(){for(const listener of listeners.values())listener()}const escaping=new Set([save]);export function expose(input){input(escaping)}export function unknown(){for(const listener of escaping)listener()}export function shadow(Set){const custom=new Set([save]);for(const listener of custom)listener()}const incomplete=new Set<()=>void>();export function add(input){incomplete.add(input)}export function missing(){for(const listener of incomplete)listener()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  for (const label of ["notify", "values"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(!snapshot.unresolved.some((item) => item.from === owner.id), label);
    for (const name of ["save", "finish"])
      assert.ok(
        snapshot.nodes.some(
          (node) => node.label === name && trace(snapshot, owner.id, "down").nodes.has(node.id),
        ),
        name,
      );
  }
  for (const label of ["unknown", "shadow", "missing"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === owner.id),
      label,
    );
  }
});

test("array iteration callbacks receive captured literal elements until the array can be written", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function finish(){}
const extra=[{run:finish}];
const steps=[{run:save},...(Math.random()>0.5?extra:[])] as const;
export function all(){steps.forEach((step)=>step.run())}
export function picked(){return steps.map(({run})=>run())}
export function filtered(){steps.filter((step)=>step.run!==save).forEach((step)=>step.run())}
const open=[save];export function grow(extra){open.push(extra)}
export function changing(){open.forEach((item)=>item())}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const save = snapshot.nodes.find((node) => node.label === "save")!;
  const finish = snapshot.nodes.find((node) => node.label === "finish")!;
  for (const name of ["all", "picked", "filtered"]) {
    const owner = snapshot.nodes.find((node) => node.label === name)!;
    const result = trace(snapshot, owner.id, "down");
    assert.ok(result.nodes.has(save.id) && result.nodes.has(finish.id), name);
  }
  const changing = snapshot.nodes.find((node) => node.label === "changing")!;
  assert.ok(!trace(snapshot, changing.id, "down").nodes.has(save.id));
  assert.ok(snapshot.unresolved.some((row) => row.expression === "item"));
});
