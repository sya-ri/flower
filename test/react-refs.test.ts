import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules, jsxExtensions } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("imperative handles preserve forwardRef caller context and current aliases", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useRef,useImperativeHandle,forwardRef}from'react';function readA(){}function readB(){}const Child=forwardRef((props,ref)=>{useImperativeHandle(ref,()=>({read(){props.onRead()}}));return null});export function ScreenA(){const ref=useRef(null);const handle=ref.current;handle?.read();return <Child ref={ref} onRead={readA}/>}export function ScreenB(){const ref=useRef(null);ref.current?.read();return <Child ref={ref} onRead={readB}/>} `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.equal(snapshot.unresolved.length, 0);
  for (const name of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `Screen${name}`)!;
    const path = trace(snapshot, screen.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === `read${name}` && path.nodes.has(node.id)),
    );
    assert.ok(
      !snapshot.nodes.some(
        (node) => node.label === `read${name === "A" ? "B" : "A"}` && path.nodes.has(node.id),
      ),
    );
  }
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-imperative-handle"));
});

test("callback refs and source ref assignments retain their handle methods", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useRef,useImperativeHandle}from'react';function persist(){}function Child({ref}){useImperativeHandle(ref,()=>({save:()=>persist()}));return null}export function Screen(){const inner=useRef({save:()=>persist()});const current=useRef(null);const callback=value=>{current.current=value;value?.save()};current.current?.save();inner.current.save();return <Child ref={callback}/>} `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.equal(snapshot.unresolved.length, 0);
  assert.ok(
    snapshot.edges.filter((edge) => edge.evidence === "react-imperative-handle").length >= 3,
  );
});

test("conditional current aliases require a complete set of handle producers", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useRef}from'react';function saveA(){}function saveB(){}export function Screen(flag,opaque){const a=useRef({save:saveA});const b=useRef({save:saveB});const current=flag?a.current:b.current;current.save();const unknown=flag?a.current:opaque;unknown.save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "current.save"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "unknown.save"));
});

test("opaque current overrides and calling a ref object remain unresolved", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useRef,useImperativeHandle}from'react';function Child({ref}){useImperativeHandle(ref,()=>({save(){}}));return null}export function Screen(opaque){const ref=useRef(null);ref.current=opaque;ref.current.save();ref();return <Child ref={ref}/>} `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const expression of ["ref.current.save", "ref"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
});
