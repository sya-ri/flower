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

test("context values memoized with useMemo keep the members their factory returns", async (t) => {
  const root = await sourceWorkspace({
    "context.ts": `import{createContext}from'react';export const Context=createContext({index:0,setIndex:(index:number)=>{}});`,
    "app.tsx": `import{useCallback,useMemo,useState}from'react';import{Context}from'./context.ts';import{Page}from'./page.tsx';function persist(index:number){}export function App(){const[index,setIndexState]=useState(0);const setIndex=useCallback((next:number)=>persist(next),[]);const value=useMemo(()=>({index,setIndex}),[index,setIndex]);return <Context.Provider value={value}><Page/></Context.Provider>}`,
    "page.tsx": `import{useContext}from'react';import{Context}from'./context.ts';export function Page(){const{setIndex}=useContext(Context);setIndex(1);return null}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "setIndex"));
  const page = snapshot.nodes.find((node) => node.label === "Page")!;
  const reachable = trace(snapshot, page.id, "down");
  assert.ok(
    snapshot.nodes.some((node) => node.label === "persist" && reachable.nodes.has(node.id)),
  );
});

test("typed memoized callbacks in a context value keep their source implementation", async (t) => {
  const types = await sourceWorkspace({
    "index.d.ts": `declare module 'react'{interface Context<T>{Provider:(props:{value:T;children?:unknown})=>unknown}export function createContext<T>(value:T):Context<T>;export function useContext<T>(context:Context<T>):T;export function useMemo<T>(factory:()=>T,deps:readonly unknown[]):T;export function useCallback<T extends Function>(callback:T,deps:readonly unknown[]):T}`,
  });
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { react: "18.0.0" } }),
    "context.ts": `import{createContext}from'react';export interface Value{setIndex:(index:number)=>void}export const Context=createContext<Value>(null as unknown as Value);`,
    "app.tsx": `import{useCallback,useMemo}from'react';import{Context}from'./context.ts';import{Page}from'./page.tsx';function persist(index:number){}export function App(){const setIndex=useCallback((next:number)=>persist(next),[]);const value=useMemo(()=>({setIndex}),[setIndex]);return <Context.Provider value={value}><Page/></Context.Provider>}`,
    "page.tsx": `import{useContext}from'react';import{Context}from'./context.ts';export function Page(){const{setIndex}=useContext(Context);setIndex(1);return null}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(types, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [jsxRules, reactRules],
        jsxExtensions,
        [],
        [{ name: "react", root: types, files: ["index.d.ts"] }],
      ),
    ],
  });
  assert.ok(!snapshot.nodes.some((node) => node.label.endsWith("returned callable")));
  const page = snapshot.nodes.find((node) => node.label === "Page")!;
  const reachable = trace(snapshot, page.id, "down");
  assert.ok(
    snapshot.nodes.some((node) => node.label === "persist" && reachable.nodes.has(node.id)),
  );
});
