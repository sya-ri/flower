import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { jsxRules } from "../addons/jsx/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("literal imports stored in state retain component callbacks and opaque updates stay unresolved", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "application", dependencies: { react: "19.0.0" } }),
    "field.tsx": `export default function Field({onSave}){onSave();return null}`,
    "main.tsx": `import{useState}from'react';function saveA(){}function saveB(){}function Deferred(props){const[field,setField]=useState('idle');function open(){setField('loading');import('./field').then(({default:Select})=>setField(current=>current==='loading'?{component:Select}:current))}if(typeof field==='object'){const{component:Select}=field;return <Select {...props}/>};return <button onClick={open}/>}export function screenA(){return <Deferred onSave={saveA}/>}export function screenB(){return <Deferred onSave={saveB}/>}export function unknown(input){const[field,setField]=useState({component:saveA});setField(input);if(typeof field==='object')field.component()}export function escaping(expose){const[field,setField]=useState({component:saveA});expose(setField);if(typeof field==='object')field.component()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], [".ts", ".tsx"])],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "onSave"));
  for (const name of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `screen${name}`)!;
    const reachable = trace(snapshot, screen.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === `save${name}` && reachable.nodes.has(node.id)),
    );
    assert.ok(
      !snapshot.nodes.some(
        (node) => node.label === `save${name === "A" ? "B" : "A"}` && reachable.nodes.has(node.id),
      ),
    );
  }
  for (const label of ["unknown", "escaping"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some(
        (item) => item.from === owner.id && item.expression === "field.component",
      ),
      label,
    );
  }
});
