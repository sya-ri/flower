import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("reflective SDK methods retain their capability while bindings remain references", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `interface PlatformDatabase{read():void;write():void}declare const database:PlatformDatabase;interface Inputs{onSave:()=>void}declare const inputs:Inputs;`,
  });
  const root = await sourceWorkspace({
    "main.ts": `export function run(key){const method=Reflect.get(database,key);if(typeof method!=='function')return;Reflect.apply(method,database,[]);return method.bind(database)}export function literal(){Reflect.apply(Reflect.get(database,'read'),database,[])}export function application(key){Reflect.apply(Reflect.get(inputs,key),inputs,[])}export function shadow(Reflect){Reflect.apply(Reflect.get(database,'read'),database,[])}function save(){}export function modified(input:PlatformDatabase,key){input.read=save;Reflect.apply(Reflect.get(input,key),input,[])}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(provider, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "example-runtime", root: provider, files: ["index.d.ts"], standard: true }],
      ),
    ],
  });
  for (const label of ["run", "literal"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(!snapshot.unresolved.some((item) => item.from === owner.id), label);
  }
  for (const label of ["application", "shadow", "modified"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === owner.id),
      label,
    );
  }
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.memberNameKnown === false &&
        node.properties.implementationCaptured === false,
    ),
  );
  assert.ok(
    snapshot.edges
      .filter((edge) => edge.evidence === "typescript-reflective-sdk-binding")
      .every((edge) => edge.kind === "reference"),
  );
});
