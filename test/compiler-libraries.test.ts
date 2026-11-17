import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("compiler libraries respect each tsconfig without hiding shadowed calls or HTTP boundaries", async (t) => {
  const root = await sourceWorkspace({
    "browser/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023", "DOM"] } }),
    "browser/main.ts": `export async function run(){document.querySelector('main')?.getAttribute('id');AbortSignal.timeout(10);crypto.randomUUID();performance.now();const response=await fetch('/health');return response.json()}export function shadowed(document:{querySelector:()=>unknown}){document.querySelector()}export function callback(onChange:()=>void){onChange()}`,
    "server/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023"] } }),
    "server/main.ts": `export function run(){document.querySelector('main');return JSON.stringify({ok:true})}`,
    "isolated/tsconfig.json": JSON.stringify({ compilerOptions: { noLib: true } }),
    "isolated/main.ts": `export function run(){return JSON.stringify({ok:true})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([fetchRules])] });
  assert.ok(
    snapshot.diagnostics.some(
      (item) => item.code === "STANDARD_LIBRARY_CALLS" && item.file === "browser/main.ts",
    ),
  );
  for (const expression of [
    "document.querySelector",
    "AbortSignal.timeout",
    "crypto.randomUUID",
    "performance.now",
    "response.json",
  ])
    assert.ok(
      !snapshot.unresolved.some(
        (item) =>
          item.file === "browser/main.ts" &&
          snapshot.nodes.find((node) => node.id === item.from)?.label === "run" &&
          item.expression === expression,
      ),
      expression,
    );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "browser/main.ts" && item.expression === "document.querySelector",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "browser/main.ts" && item.expression === "onChange",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "server/main.ts" && item.expression === "document.querySelector",
    ),
  );
  assert.ok(
    !snapshot.unresolved.some(
      (item) => item.file === "server/main.ts" && item.expression === "JSON.stringify",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "isolated/main.ts" && item.expression === "JSON.stringify",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) =>
        item.expression === "http:GET /health" && item.reason === "unsupported-protocol:http",
    ),
  );
});
