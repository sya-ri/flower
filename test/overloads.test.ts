import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("overloaded imports and methods reach captured implementations while declarations stay unresolved", async (t) => {
  const root = await sourceWorkspace({
    "repository.ts": `export function lookup(key:string):string;export function lookup(key:number):number;export function lookup(key:string|number){return store(key)}function store(key:string|number){return key}export class Repository{read(key:string):string;read(key:number):number;read(key:string|number){return store(key)}}export declare function unavailable(key:string):unknown;`,
    "main.ts": `import {lookup as find,Repository,unavailable} from './repository.ts';const repository=new Repository();export function start(){find('one');repository.read(2);unavailable('three')}export async function later(){const {lookup}=await import('./repository.ts');return lookup('four')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const start = snapshot.nodes.find((node) => node.label === "start")!;
  const path = trace(snapshot, start.id, "down");
  for (const label of ["lookup", "read", "store"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(
    !snapshot.unresolved.some((item) => ["find", "repository.read"].includes(item.expression)),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "unavailable"));
  const later = snapshot.nodes.find((node) => node.label === "later")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "store" && trace(snapshot, later.id, "down").nodes.has(node.id),
    ),
  );
  for (const edge of snapshot.edges.filter((edge) => edge.from === start.id)) {
    assert.equal(edge.file, "main.ts");
    assert.equal(snapshot.nodes.find((node) => node.id === edge.to)!.file, "repository.ts");
    assert.equal(edge.evidence, "typescript-symbol");
  }
});
