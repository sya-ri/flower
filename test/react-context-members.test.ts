import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createNpmTypesAdapter } from "../addons/npm-types/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

/**
 * Minimal React declarations for context and state hooks.
 */
const declarations =
  "export type ReactNode=any;export interface Context<T>{}export declare function createContext<T>(value:T):Context<T>;export declare function useContext<T>(context:Context<T>):T;export declare function useState<S>(initial:S):[S,(value:S)=>void];";

test("context value members resolve through providers once a guard excludes the default", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { react: "19.0.0" } }),
    "node_modules/react/package.json": JSON.stringify({
      name: "react",
      version: "19.0.0",
      types: "index.d.ts",
    }),
    "node_modules/react/index.d.ts": declarations,
    "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", strict: true } }),
    "context.tsx": [
      "import {createContext,useContext,useState,type ReactNode} from 'react';",
      "type Value={value:unknown;setValue:(value:unknown)=>void};",
      "const Shared=createContext<Value|null>(null);",
      "export const Provider=({children}:{children:ReactNode})=>{const [value,setValue]=useState<unknown>(null);return <Shared value={{setValue,value}}>{children}</Shared>};",
      "const useShared=()=>{const context=useContext(Shared);if(!context)throw new Error('outside');return context};",
      "export const useSet=()=>useShared().setValue as (value:string)=>void;",
      "export const useUnguarded=()=>useContext(Shared)?.setValue;",
    ].join("\n"),
    "use.tsx": [
      "import {useSet,useUnguarded} from './context.tsx';",
      "export function Save(){const set=useSet();return <button onClick={()=>set('saved')}/>}",
      "export function Risky(){const set=useUnguarded();return <button onClick={()=>set!('saved')}/>}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["react"], undefined, [jsxRules, reactRules])],
  });
  const gaps = snapshot.unresolved.map((item) => `${item.file}:${item.line}`);
  assert.ok(!gaps.includes("use.tsx:2"), gaps.join(", "));
  // Without a guard, the default `null` keeps the call unresolved.
  assert.ok(gaps.includes("use.tsx:3"), gaps.join(", "));
});
