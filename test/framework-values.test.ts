import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("registered Hono Next values survive source wrappers in composed and executable analysis", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { hono: "4.0.0" } }),
    "main.ts": `import{Hono}from'hono';function observe(operation){return operation()}function middleware(){return async(context,next)=>observe(next)}new Hono().use('*',middleware()).get('/records',context=>context.json({}));export function ordinary(next){next()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const executable of [false, true]) {
    const snapshot = await analyze(root, {
      adapters: [createTypeScriptAdapter(executable ? [] : [honoRules])],
      ...(executable
        ? {
            config: {
              addons: [
                {
                  id: "hono",
                  command: [process.execPath, resolve("addons/hono/dist/cli.js")],
                  extensions: [".ts"],
                },
              ],
            },
            allowAddons: true,
          }
        : {}),
    });
    const observe = snapshot.nodes.find((node) => node.label === "observe")!;
    assert.ok(!snapshot.unresolved.some((item) => item.from === observe.id));
    const ordinary = snapshot.nodes.find((node) => node.label === "ordinary")!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === ordinary.id && item.expression === "next"),
    );
    const api = snapshot.nodes.find((node) => node.kind === "api")!;
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.properties?.libraryExport === "Next" &&
          trace(snapshot, api.id, "down").nodes.has(node.id),
      ),
    );
  }
});

test("hook-returned callbacks survive factories, object members, and generic source invocation", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { react: "19.0.0" } }),
    "main.ts": `import{useCallback}from'react';function persist(){}function invoke(operation){operation()}function useActions(){const save=useCallback(()=>persist(),[]);return{save}}export function run(){const{save}=useActions();invoke(save)}export function shadow(useCallback){const operation=useCallback(()=>persist());operation()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "persist" && trace(snapshot, run.id, "down").nodes.has(node.id),
    ),
  );
  const invoke = snapshot.nodes.find((node) => node.label === "invoke")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === invoke.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "operation"));
});
