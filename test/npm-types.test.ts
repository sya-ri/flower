import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { moduleSpecifiers, npmDeclarations } from "../addons/npm-types/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("selected installed types resolve dependency methods without executing implementations or altering source coverage", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      type: "module",
      dependencies: { "example-sdk": "1.0.0" },
    }),
    "main.ts": `import{create}from'example-sdk/client';const client=create();export function run(){return client.read()}export function opaque(value){return value.read()}`,
    "node_modules/example-sdk/package.json": JSON.stringify({
      name: "example-sdk",
      version: "1.0.0",
      type: "module",
      exports: {
        ".": { types: "./types/index.d.mts" },
        "./client": { types: "./types/client.d.mts", default: "./index.js" },
      },
    }),
    "node_modules/example-sdk/types/package.json": JSON.stringify({ type: "module" }),
    "node_modules/example-sdk/types/index.d.mts": `export type Version='one'`,
    "node_modules/example-sdk/types/client.d.mts": `import type{Client}from'example-core';export function create():Client`,
    "node_modules/example-sdk/index.js": `throw new Error('TARGET_CODE_EXECUTED')`,
    "node_modules/example-core/package.json": JSON.stringify({
      name: "example-core",
      version: "2.0.0",
      exports: { ".": { types: "./index.d.cts" } },
    }),
    "node_modules/example-core/index.d.cts": `export interface Client{read():number}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const selection = npmDeclarations(
    root,
    ["example-sdk", "missing-sdk"],
    ["."],
    ["example-sdk/client"],
  );
  assert.deepEqual(selection.declarations.map((provider) => provider.name).sort(), [
    "example-core",
    "example-sdk",
  ]);
  assert.ok(
    selection.diagnostics.some(
      (item) => item.code === "DEPENDENCY_TYPES_MISSING" && item.message.includes("missing-sdk"),
    ),
  );
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter()],
    config: {
      addons: [
        {
          id: "npm-types",
          command: [
            process.execPath,
            resolve("addons/npm-types/dist/cli.js"),
            "--package",
            "example-sdk",
            "--package",
            "missing-sdk",
          ],
          extensions: [".ts"],
        },
      ],
    },
    allowAddons: true,
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === run.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "value.read"));
  assert.equal(snapshot.coverage.files, 1);
  assert.ok(snapshot.nodes.every((node) => node.file === "main.ts"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryExport === "Client.read" &&
        node.properties.declarationVersion === "2.0.0" &&
        node.properties.implementationCaptured === false,
    ),
  );
  assert.ok(snapshot.diagnostics.some((item) => item.code === "DEPENDENCY_TYPES_MISSING"));
  assert.ok(!JSON.stringify(snapshot).includes("TARGET_CODE_EXECUTED"));
});

test("namespace re-exports and type-only imports select every declaration they reach", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "example-kit": "1.0.0" },
    }),
    "node_modules/example-kit/package.json": JSON.stringify({
      name: "example-kit",
      version: "1.0.0",
      exports: { ".": { types: "./types/index.d.ts" } },
    }),
    "node_modules/example-kit/types/index.d.ts": `export * as Kit from './exports.js';export type Shape=import('./shape.js').Shape`,
    "node_modules/example-kit/types/exports.d.ts": `export * from './functions/check.js'`,
    "node_modules/example-kit/types/functions/check.d.ts": `export declare function check(value:unknown):value is string`,
    "node_modules/example-kit/types/shape.d.ts": `export interface Shape{name:string}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const [provider] = npmDeclarations(root, ["example-kit"]).declarations;
  assert.deepEqual([...provider.files].sort(), [
    "types/exports.d.ts",
    "types/functions/check.d.ts",
    "types/index.d.ts",
    "types/shape.d.ts",
  ]);
  assert.deepEqual(moduleSpecifiers("index.d.ts", `export * as Kit from './a.js'`), ["./a.js"]);
});
