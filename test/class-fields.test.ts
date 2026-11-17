import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("class arrow fields and readonly callable aliases expose their source implementations", async (t) => {
  const root = await sourceWorkspace({
    "store.ts": `export function persist(){return 1}export class Store{readonly save=()=>this.#write();#write=()=>persist();readonly alias=this.save;run(){return this.alias()}mutable=persist;unknown(){return this.mutable()}}`,
    "main.ts": `import{Store}from'./store.ts';const store=new Store();export function start(){return store.run()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const start = snapshot.nodes.find((node) => node.label === "start")!;
  const path = trace(snapshot, start.id, "down");
  for (const label of ["run", "save", "#write", "persist"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(
    !snapshot.unresolved.some((item) =>
      ["ThisKeyword.alias", "ThisKeyword.#write"].includes(item.expression),
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "ThisKeyword.mutable"));
});
