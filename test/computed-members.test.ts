import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("computed keys derived from the same inputs select the matching computed member", async (t) => {
  const root = await sourceWorkspace({
    "names.ts": [
      "export const camel=(text:string)=>text.replace(/-([a-z])/g,(_:string,letter:string)=>letter.toUpperCase());",
      "export const upper=(text:string)=>text.charAt(0).toUpperCase()+text.slice(1);",
    ].join("\n"),
    "input.ts": [
      "import {camel,upper} from './names.ts';",
      "function record(value:string){return value}",
      "function reset(){return ''}",
      "export const inputSlice=(key:string)=>{const name=camel(key);const setter=`set${upper(name)}`;const clear=`clear${upper(name)}`;",
      "return ()=>({[name]:'',[setter]:(value:string)=>record(value),[clear]:()=>reset()})};",
    ].join("\n"),
    "list.ts": [
      "import {camel,upper} from './names.ts';",
      "import {inputSlice} from './input.ts';",
      "export const listSlice=(key:string)=>{const setter=`set${upper(camel(key))}`;const create=inputSlice(key);",
      "return ()=>{const base=create() as Record<string,(value?:string)=>string>;const update=base[setter];return {...base,add:()=>update('x')}}};",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.expression}`),
    [],
  );
  const setter = snapshot.nodes.find(
    (node) => node.file === "input.ts" && node.line === 5 && node.label.includes("setter"),
  );
  const add = snapshot.nodes.find((node) => node.label === "add")!;
  const calls = snapshot.edges
    .filter((edge) => edge.from === add.id)
    .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!);
  assert.ok(
    calls.some((node) => node.file === "input.ts" && node.line === 5),
    `add calls ${calls.map((node) => node.label).join(", ")} (${setter?.label})`,
  );
  assert.ok(!calls.some((node) => node.label.includes("clear")));
});

test("string replace callbacks receive their match and capture groups as strings", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "export const camel=<S extends string>(text:S)=>text.replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase());",
      "export const offsets=(text:string)=>text.replace(/-[a-z]/g,(_,offset)=>offset.toFixed());",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  // The second callback's parameter is the match offset, which the rule does not type.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    ["2:offset.toFixed"],
  );
});

test("writes through unknown keys replace a member, not the methods of the value stored there", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": [
      "export function group(items:{k:string}[]){return items.reduce((acc:Record<string,{k:string}[]>,item)=>{if(acc[item.k])acc[item.k].push(item);else acc[item.k]=[item];return acc},{})}",
      "export function replaced(key:string){const handlers:Record<string,{run():void}>={};handlers[key]={run(){}};handlers[key].run()}",
      "export function overwritten(key:string,other:string){const lists:Record<string,Record<string,()=>void>>={};lists[key][other]=()=>{};lists[key].run()}",
      "export function indexed(text:string,index:number){const parts=text.split('/');parts[1]='x';parts[index]='y';const pair:[string[],Record<string,boolean>]=[[],{}];pair[1][text]=true;pair[0].push(text);return parts.join('/')}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  // A stored object's own members, and a write two unknown keys deep, keep their gaps. Writes
  // through numeric keys replace array positions, never the array's methods.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    ["2:handlers[computed].run", "3:lists[computed].run"],
  );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        snapshot.nodes.find((node) => node.id === edge.to)?.label.includes("push") &&
        edge.kind === "call",
    ),
  );
});
