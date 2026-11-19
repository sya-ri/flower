import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createNpmTypesAdapter } from "../addons/npm-types/src/index.ts";
import { zustandRules } from "../addons/zustand/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

/**
 * Minimal declarations shaped like zustand's state creator contract.
 */
const declarations = [
  "export type StoreApi<T>={setState(partial:Partial<T>):void;getState():T;subscribe(listener:(state:T)=>void):()=>void};",
  "export type StateCreator<T>=(set:(partial:Partial<T>)=>void,get:()=>T,api:StoreApi<T>)=>T;",
  "export declare function createStore<T>(creator:StateCreator<T>):StoreApi<T>;",
  "export declare function create<T>():(creator:StateCreator<T>)=>StoreApi<T>;",
].join("");

test("state creator inputs from zustand become library boundaries", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { zustand: "5.0.0" } }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": declarations,
    "direct.ts":
      "import {createStore} from 'zustand';export const direct=createStore<{n:number;read:()=>number;reset:()=>void}>((set,get,api)=>({n:1,read:()=>get().n,reset:()=>api.setState({n:0})}));",
    "rest.ts":
      "import {create} from 'zustand';export const rest=create<{n:number;read:()=>number}>()((...args)=>{const [,get]=args;return {n:1,read:()=>get().n+args[1]().n}});",
    "slices.ts": [
      "import {createStore,type StateCreator} from 'zustand';",
      "type State={n:number;bump:()=>void;check:()=>boolean};",
      "const slice=(n:number):StateCreator<State>=>(set,get)=>({n,bump:()=>set({n:get().n+1}),check:()=>validate(get)});",
      "function validate(read:()=>State){return read().n>0}",
      "const restSlice=():StateCreator<State>=>(...args)=>{const [set,get]=args;return {n:0,bump:()=>set({n:get().n+1}),check:()=>true}};",
      "export const slices=createStore<State>((...args)=>({...slice(1)(...args),...restSlice()(...args)}));",
      "export const shared=createStore<State>((...args)=>({...slice(2)(...args)}));",
    ].join("\n"),
    "unrelated.ts": "export function other(get:()=>number){return get()}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand"], undefined, [zustandRules])],
  });
  const gaps = snapshot.unresolved.map((item) => `${item.file}:${item.expression}`);
  for (const file of ["direct.ts", "rest.ts", "slices.ts"])
    assert.ok(
      !gaps.some((gap) => gap.startsWith(`${file}:`)),
      `${file} retains ${gaps.join(", ")}`,
    );
  assert.ok(gaps.includes("unrelated.ts:get"));
  const boundaries = snapshot.edges.filter((edge) => edge.evidence === "runtime-callback-input");
  assert.ok(boundaries.some((edge) => edge.file === "slices.ts"));
  assert.ok(
    snapshot.nodes.some(
      (node) => node.properties?.libraryExport === "StateCreator callback.setState",
    ),
  );
});

test("selected store members resolve to the actions their state creator returns", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { zustand: "5.0.0" } }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": `${declarations}export declare function useStore<S,U>(api:StoreApi<S>,selector:(state:S)=>U):U;`,
    "node_modules/zustand/react/shallow.d.ts":
      "export declare function useShallow<S,U>(selector:(state:S)=>U):(state:S)=>U;",
    "hooks.ts": [
      "import {createStore,useStore,type StateCreator} from 'zustand';",
      "import {useShallow} from 'zustand/react/shallow';",
      "type State={count:number;increment:()=>void;reset:()=>void;double:()=>void};",
      "const counter:StateCreator<State>=(set,get)=>({count:0,increment:()=>set({count:get().count+1}),reset:()=>set({count:0}),double:()=>{get().increment();get().increment()}});",
      "export const store=createStore<State>((...args)=>({...counter(...args)}));",
      "function useCounter<T>(selector:(state:State)=>T){return useStore(store,selector)}",
      "export function useIncrement(){const {increment}=useCounter(useShallow((s)=>({increment:s.increment})));return ()=>increment()}",
      "export function useReset(){const reset=useCounter((s)=>s.reset);return ()=>reset()}",
      "export function resetNow(){store.getState().reset()}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand"], undefined, [zustandRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.line}:${item.expression}`),
    [],
  );
  const increment = snapshot.nodes.find((node) => node.label === "increment")!;
  const reset = snapshot.nodes.find((node) => node.label === "reset")!;
  assert.ok(increment && reset);
  assert.ok(snapshot.edges.filter((edge) => edge.to === increment.id).length >= 2);
  assert.ok(snapshot.edges.filter((edge) => edge.to === reset.id).length >= 2);
});

test("stores supplied through mutable providers resolve selected members by state type", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "app",
      dependencies: { zustand: "5.0.0", react: "19.0.0" },
    }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": `${declarations}export declare function useStore<S,U>(api:StoreApi<S>,selector:(state:S)=>U):U;`,
    "node_modules/zustand/react/shallow.d.ts":
      "export declare function useShallow<S,U>(selector:(state:S)=>U):(state:S)=>U;",
    "node_modules/react/package.json": JSON.stringify({
      name: "react",
      version: "19.0.0",
      types: "index.d.ts",
    }),
    "node_modules/react/index.d.ts":
      "export interface Context<T>{}export declare function createContext<T>(value:T):Context<T>;export declare function useContext<T>(context:Context<T>):T;export declare function useRef<T>(value:T):{current:T};",
    "store.ts": [
      "import {createStore} from 'zustand';",
      "export type State={n:number}&{sync:()=>void};",
      "export const createFormStore=(n:number)=>createStore<State>((set)=>({n,sync:()=>set({n:0})}));",
      "export type Api=ReturnType<typeof createFormStore>;",
    ].join("\n"),
    "hook.ts": [
      "import {useContext,createContext,useRef} from 'react';",
      "import {useStore} from 'zustand';",
      "import {useShallow} from 'zustand/react/shallow';",
      "import {createFormStore,type State,type Api} from './store.ts';",
      "export const Ctx=createContext<Api|null>(null);",
      "export function useProvided(){const ref=useRef<Api|null>(null);if(!ref.current)ref.current=createFormStore(1);return ref.current}",
      "export const useForm=<T,>(selector:(state:State)=>T):T=>{const store=useContext(Ctx);if(!store)throw new Error('missing');return useStore(store,selector)};",
      "export function useFooter(){const {sync}=useForm(useShallow((s)=>({sync:s.sync})));return ()=>sync()}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand", "react"], undefined, [zustandRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.line}:${item.expression}`),
    [],
  );
  const sync = snapshot.nodes.find((node) => node.label === "sync")!;
  assert.ok(snapshot.edges.some((edge) => edge.to === sync.id && edge.file === "hook.ts"));
});

test("computed slice keys evaluate through the slice factory's call arguments", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { zustand: "5.0.0" } }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": `${declarations}export declare function useStore<S,U>(api:StoreApi<S>,selector:(state:S)=>U):U;`,
    "names.ts": [
      "export const camel=(text:string)=>text.replace(/-([a-z])/g,(_:string,letter:string)=>letter.toUpperCase());",
      "export const upper=(text:string)=>text.charAt(0).toUpperCase()+text.slice(1);",
    ].join("\n"),
    "slice.ts": [
      "import type {StateCreator} from 'zustand';",
      "import {camel,upper} from './names.ts';",
      "export const createField=(key:string)=>{const name=camel(key);const setter=`set${upper(name)}`;",
      "return (initial:string):StateCreator<any>=>(set)=>({[name]:initial,[setter]:(value:string)=>set({[name]:value})})};",
    ].join("\n"),
    "store.ts": [
      "import {createStore,useStore} from 'zustand';",
      "import {createField} from './slice.ts';",
      "type State={pageTitle:string;setPageTitle:(value:string)=>void;menuName:string;setMenuName:(value:string)=>void};",
      "const createTitle=createField('page-title');",
      "export const store=createStore<State>((...args)=>({...createTitle('a')(...args),...createField('menu-name')('b')(...args)}));",
      "export function rename(){const setTitle=useStore(store,(state)=>state.setPageTitle);const setMenu=useStore(store,(state)=>state.setMenuName);setTitle('c');setMenu('d')}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand"], undefined, [zustandRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.line}:${item.expression}`),
    [],
  );
  assert.equal(
    snapshot.edges.filter((edge) => edge.file === "store.ts" && edge.to.includes("slice.ts"))
      .length >= 2,
    true,
  );
});

test("a slice shared by several stores reads each store's state through its forwarded getter", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { zustand: "5.0.0" } }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": declarations,
    "shared.ts": [
      "import type {StateCreator} from 'zustand';",
      "export const form=<T,>(config:{valid:(read:()=>T)=>boolean}):StateCreator<any>=>(set,get)=>({isValid:()=>config.valid(get as ()=>T)});",
      "export const all=(checks:Array<()=>boolean>)=>checks.every((check)=>check());",
    ].join("\n"),
    "stores.ts": [
      "import {createStore} from 'zustand';",
      "import {form,all} from './shared.ts';",
      "type A={isValid:()=>boolean;titleOk:()=>boolean};",
      "type B={isValid:()=>boolean;nameOk:()=>boolean};",
      "export const a=createStore<A>((...args)=>({...form<A>({valid:(read)=>{const state=read();return all([state.titleOk])}})(...args),titleOk:()=>true}));",
      "export const b=createStore<B>((...args)=>({...form<B>({valid:(read)=>{const state=read();return all([state.nameOk])}})(...args),nameOk:()=>false}));",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand"], undefined, [zustandRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.line}:${item.expression}`),
    [],
  );
  const check = snapshot.edges
    .filter((edge) => edge.file === "shared.ts" && edge.line === 3 && edge.kind === "call")
    .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.ok(
    ["titleOk", "nameOk"].every((name) => check.includes(name)),
    check.join(", "),
  );
});

test("selectors built by factories read computed state keys with the factory's arguments", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { zustand: "5.0.0" } }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": `${declarations}export declare function useStore<S,U>(api:StoreApi<S>,selector:(state:S)=>U):U;`,
    "store.ts": [
      "import {createStore,useStore,type StateCreator} from 'zustand';",
      "const field=(key:string):StateCreator<any>=>(set)=>({[`set${key}`]:(value:string)=>set({[key]:value})});",
      "const selectField=(key:string)=>(state:Record<string,(value:string)=>void>)=>({onChange:state[`set${key}`]});",
      "const selectImage=selectField('Image');",
      "export const store=createStore<any>((...args)=>({...field('Image')(...args)}));",
      "function useField(){const {onChange}=useStore(store,selectImage);return onChange}",
      "export function save(){useField()('a')}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand"], undefined, [zustandRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
});

test("generic selectors find stores that React providers supply", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "app",
      dependencies: { zustand: "5.0.0", react: "19.0.0" },
    }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": `${declarations}export declare function useStore<S,U>(api:StoreApi<S>,selector:(state:S)=>U):U;`,
    "node_modules/react/package.json": JSON.stringify({
      name: "react",
      version: "19.0.0",
      types: "index.d.ts",
    }),
    "node_modules/react/index.d.ts":
      "export type ReactNode=any;export interface Context<T>{}export declare function createContext<T>(value:T):Context<T>;export declare function useContext<T>(context:Context<T>):T;export declare function useRef<T>(value:T):{current:T};",
    "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", strict: true } }),
    "store.tsx": [
      "import {createStore,useStore} from 'zustand';",
      "import {createContext,useContext,useRef,type ReactNode} from 'react';",
      "type State={image:string;setImage:(value:string)=>void};",
      "const createFormStore=()=>createStore<State>((set)=>({image:'',setImage:(image)=>set({image})}));",
      "type Api=ReturnType<typeof createFormStore>;",
      "const Context=createContext<Api|null>(null);",
      "export const Provider=({children}:{children:ReactNode})=>{const ref=useRef<Api|null>(null);if(!ref.current)ref.current=createFormStore();return <Context value={ref.current}>{children}</Context>};",
      "const useForm=<T,>(selector:(state:State)=>T)=>{const store=useContext(Context);if(!store)throw new Error('outside');return useStore(store,selector)};",
      "const selectSetter=<K extends string>(key:K)=>(state:{setImage:(value:string)=>void}&Record<K,string>)=>({set:state.setImage,current:state[key]});",
      "export function useImage(){const {set}=useForm(selectSetter('image'));return ()=>set('a')}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createNpmTypesAdapter(["zustand", "react"], undefined, [jsxRules, reactRules, zustandRules]),
    ],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
});

test("selectors register per caller even when another caller of a shared hook is untraceable", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { zustand: "5.0.0" } }),
    "node_modules/zustand/package.json": JSON.stringify({
      name: "zustand",
      version: "5.0.0",
      types: "index.d.ts",
    }),
    "node_modules/zustand/index.d.ts": `${declarations}export declare function useStore<S,U>(api:StoreApi<S>,selector:(state:S)=>U):U;`,
    "hooks.ts": [
      "import {createStore,useStore} from 'zustand';",
      "type State={n:number;reset:()=>void};",
      "export const store=createStore<State>((set)=>({n:0,reset:()=>set({n:0})}));",
      "function useCounter<T>(selector:(state:{reset:()=>void})=>T){return useStore(store,selector)}",
      "export function useReset(){const reset=useCounter((state)=>state.reset);return ()=>reset()}",
      "export function useOpaque(selector:(state:State)=>number){return useCounter(selector)}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["zustand"], undefined, [zustandRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
});
