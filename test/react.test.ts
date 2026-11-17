import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("React hooks retain updater, reducer, effect, and memoized callback paths without executing target code", async (t) => {
  const root = await sourceWorkspace({
    "view.ts": `import * as React from 'react';import {useState as state,useReducer,useEffect,useCallback} from 'react';export function View(){const [value,change]=state(0);const [,dispatch]=useReducer(reduce,0);const [,start]=React.useTransition();const save=useCallback(()=>persist(),[]);useEffect(()=>subscribe(),[]);change(previous=>normalize(previous));dispatch('increment');start(()=>save());return value}function reduce(value,action){return normalize(value)}function normalize(value){return value+1}function subscribe(){return listen()}function persist(){return send()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  const view = snapshot.nodes.find((node) => node.label === "View")!;
  const path = trace(snapshot, view.id, "down");
  for (const label of ["reduce", "normalize", "subscribe", "persist"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-returned-callback"));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-state-updater"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "send"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "listen"));
  assert.ok(
    !snapshot.unresolved.some((item) =>
      ["change", "dispatch", "save", "start", "React.useTransition"].includes(item.expression),
    ),
  );
  assert.ok(snapshot.diagnostics.some((item) => item.code === "REACT_FRAMEWORK_CALLS"));
});

test("React handling preserves opaque callbacks, custom hooks, mutable returns, and shadowed names", async (t) => {
  const root = await sourceWorkspace({
    "view.ts": `import {useState,useEffect} from 'react';export function View(effect){const [value,setValue]=useState(0);let [,mutable]=useState(0);const [,custom]=useCustom();useEffect(effect,[]);mutable=unknown;mutable(1);custom(2);value();return setValue}export function shadowed(useState){const [,setter]=useState(0);setter(1)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  for (const expression of ["mutable", "custom", "value", "setter"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.reason === "react-callback-target" && item.expression === "effect",
    ),
  );
});
