import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { nodeDeclarations } from "../addons/node/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("optional Node declarations retain runtime boundaries and preserve application shadows", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{createServer}from'node:http';export function serve(){return createServer((request,response)=>{request.headers;response.writeHead(200);response.end(Buffer.from('ok').toString())})}export function run(){Buffer.from('one').toString();process.exitCode=0;process.cwd();setTimeout(()=>run(),10)}export function shadowed(Buffer:{from:()=>void},process:{cwd:()=>void}){Buffer.from();process.cwd()}export function unknown(dispatch:()=>void){dispatch()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const separate of [false, true]) {
    const snapshot = await analyze(root, {
      adapters: [createTypeScriptAdapter([], undefined, [], separate ? [] : nodeDeclarations)],
      config: separate
        ? {
            addons: [
              {
                id: "node",
                command: [process.execPath, resolve("addons/node/dist/cli.js")],
                extensions: [".ts"],
              },
            ],
          }
        : {},
      allowAddons: true,
    });
    for (const label of ["serve", "run", "createServer callback"]) {
      const entry = snapshot.nodes.find((node) => node.label === label)!;
      assert.ok(entry, label);
      assert.ok(!snapshot.unresolved.some((item) => item.from === entry.id), label);
    }
    for (const expression of ["Buffer.from", "process.cwd", "dispatch"])
      assert.ok(
        snapshot.unresolved.some((item) => item.expression === expression),
        expression,
      );
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.properties?.libraryModule === "@types/node" &&
          node.properties.implementationCaptured === false,
      ),
    );
    assert.ok(snapshot.edges.some((edge) => edge.evidence === "callback-reference"));
  }
  assert.throws(
    () =>
      createTypeScriptAdapter(
        [],
        undefined,
        [],
        [{ name: "bad", root, files: ["../outside.d.ts"] }],
      ),
    /inside/,
  );
});
