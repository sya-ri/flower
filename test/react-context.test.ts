import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules, jsxExtensions } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("context callback reads retain a captured provider and nullable default", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{createContext,useContext,useCallback}from'react';const Context=createContext(null);function persist(){}function Child(){const save=useContext(Context);save?.();return null}export function Screen(){const save=useCallback(()=>persist(),[]);return <Context.Provider value={save}><Child/></Context.Provider>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const child = snapshot.nodes.find((node) => node.label === "Child")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "persist" && trace(snapshot, child.id, "down").nodes.has(node.id),
    ),
  );
  assert.equal(snapshot.unresolved.length, 0);
});

test("ambiguous context providers and opaque overrides remain unresolved", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{createContext,useContext}from'react';const Context=createContext(null);const Opaque=createContext(null);function saveA(){}function saveB(){}function Child(){const save=useContext(Context);save?.();const other=useContext(Opaque);other?.();return null}export function A(options){return <><Context value={saveA}><Child/></Context><Opaque {...options}/></>}export function B(){return <Context value={saveB}><Child/></Context>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const expression of ["save", "other"])
    assert.ok(snapshot.unresolved.some((item) => item.expression === expression));
});
