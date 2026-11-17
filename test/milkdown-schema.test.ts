import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { milkdownRules } from "../addons/milkdown/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("unmodified preset node views retain SDK renderers while customized and application schemas remain unknown", async (t) => {
  const provider = await sourceWorkspace({
    "index.d.ts": `declare module '@milkdown/kit/utils'{export function $view(type:unknown,view:()=> (node:{type:{spec:{toDOM:(node:unknown)=>unknown}}},view:unknown,getPos:()=>number)=>unknown):unknown}declare module '@milkdown/kit/preset/commonmark'{export const itemSchema:{node:unknown;extendSchema(callback:(previous:unknown)=>unknown):unknown}}`,
  });
  t.after(() => rm(provider, { recursive: true, force: true }));
  for (const customized of [false, true]) {
    const root = await sourceWorkspace({
      "package.json": JSON.stringify({
        name: "application",
        dependencies: { "@milkdown/kit": "7.0.0" },
      }),
      "main.ts": `import{$view}from'@milkdown/kit/utils';import{itemSchema}from'@milkdown/kit/preset/commonmark';${customized ? "itemSchema.extendSchema(()=>()=>({toDOM:()=>null}));" : ""}$view(itemSchema.node,()=> (initial,view,getPos)=>{initial.type.spec.toDOM(initial)});export function ordinary(initial){initial.type.spec.toDOM(initial)}`,
    });
    t.after(() => rm(root, { recursive: true, force: true }));
    const snapshot = await analyze(root, {
      adapters: [
        createTypeScriptAdapter(
          [milkdownRules],
          undefined,
          [],
          [{ name: "@milkdown/contracts", root: provider, files: ["index.d.ts"] }],
        ),
      ],
    });
    assert.equal(
      snapshot.unresolved.filter((item) => item.expression === "initial.type.spec.toDOM").length,
      customized ? 2 : 1,
    );
    if (!customized)
      assert.ok(
        snapshot.nodes.some(
          (node) =>
            node.properties?.libraryExport === "itemSchema.nodeView callback.type.spec.toDOM" &&
            node.properties.implementationCaptured === false,
        ),
      );
  }
});
