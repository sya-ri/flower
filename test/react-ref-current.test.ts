import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createNpmTypesAdapter } from "../addons/npm-types/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("plain ref current values follow the initial value and captured assignments", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { react: "19.0.0" } }),
    "node_modules/react/package.json": JSON.stringify({
      name: "react",
      version: "19.0.0",
      types: "index.d.ts",
    }),
    "node_modules/react/index.d.ts":
      "export declare function useRef<T>(value:T):{current:T};export declare function useCallback<T>(callback:T,deps:unknown[]):T;",
    "main.ts": [
      "import {useRef,useCallback} from 'react';",
      "function save(value:string){return value}",
      "function stop(){}",
      "export function useLatest(){const latest=useRef(save);latest.current=save;return useCallback(()=>latest.current('x'),[])}",
      "export function useStopper(){const stopper=useRef<(()=>void)|null>(null);const start=()=>{stopper.current=stop};const end=()=>{stopper.current?.()};return [start,end]}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["react"], undefined, [jsxRules, reactRules])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
  /**
   * Labels of nodes reached from one line.
   */
  const targets = (line: number) =>
    snapshot.edges
      .filter((edge) => edge.line === line)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.ok(targets(4).includes("save"));
  assert.ok(targets(5).includes("stop"));
});
