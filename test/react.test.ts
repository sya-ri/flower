import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules, jsxExtensions } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("React hooks retain updater, reducer, effect, and memoized callback paths without executing target code", async (t) => {
  const root = await sourceWorkspace({
    "view.ts": `import * as React from 'react';import {useState as state,useReducer,useEffect,useCallback} from 'react';export function View(){const [value,change]=state(0);const [,dispatch]=useReducer(reduce,0);const [,start]=React.useTransition();const save=useCallback(()=>persist(),[]);useEffect(()=>subscribe(),[]);change(previous=>normalize(previous));dispatch('increment');start(()=>save());return value}function reduce(value,action){return normalize(value)}function normalize(value){return value+1}function subscribe(){return listen()}function persist(){return send()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  const view = snapshot.nodes.find((node) => node.label === "View")!;
  const path = trace(snapshot, view.id, "down");
  for (const label of ["reduce", "normalize", "subscribe", "persist"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && path.nodes.has(node.id)),
      label,
    );
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-returned-callback"));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-state-updater"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "send"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "listen"));
  assert.ok(
    !snapshot.unresolved.some((item) =>
      ["change", "dispatch", "save", "start", "React.useTransition"].includes(item.expression),
    ),
  );
  assert.ok(snapshot.diagnostics.some((item) => item.code === "REACT_FRAMEWORK_CALLS"));
});

test("React handling preserves opaque callbacks, custom hooks, mutable returns, and shadowed names", async (t) => {
  const root = await sourceWorkspace({
    "view.ts": `import {useState,useEffect} from 'react';export function View(effect){const [value,setValue]=useState(0);let [,mutable]=useState(0);const [,custom]=useCustom();useEffect(effect,[]);mutable=unknown;mutable(1);custom(2);value();return setValue}export function shadowed(useState){const [,setter]=useState(0);setter(1)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  for (const expression of ["mutable", "custom", "value", "setter"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.reason === "react-callback-target" && item.expression === "effect",
    ),
  );
});

test("React event methods require selected React declaration ownership", async (t) => {
  const root = await sourceWorkspace({
    "node_modules/@types/react/package.json": JSON.stringify({
      name: "@types/react",
      types: "index.d.ts",
    }),
    "node_modules/@types/react/index.d.ts": `export interface BaseSyntheticEvent{preventDefault():void;stopPropagation():void;onSave:()=>void}export interface SyntheticEvent extends BaseSyntheticEvent{}`,
    "main.ts": `import type{SyntheticEvent}from'react';export function submit(event:SyntheticEvent){event.preventDefault();event.stopPropagation();event.onSave()}interface BaseSyntheticEvent{preventDefault():void}export function custom(event:BaseSyntheticEvent){event.preventDefault()}`,
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [reactRules],
        undefined,
        [],
        [
          {
            name: "@types/react",
            root: resolve(root, "node_modules/@types/react"),
            files: ["index.d.ts"],
          },
        ],
      ),
    ],
  });
  assert.equal(snapshot.edges.filter((edge) => edge.evidence === "react-event-method").length, 2);
  assert.ok(
    snapshot.nodes.some(
      (node) => node.properties?.libraryExport === "SyntheticEvent.preventDefault",
    ),
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "event.onSave"));
  assert.equal(
    snapshot.unresolved.filter((item) => item.expression === "event.preventDefault").length,
    1,
  );
});

test("React Aria event operations require their exact declaration contract", async (t) => {
  const root = await sourceWorkspace({
    "node_modules/@react-types/shared/package.json": JSON.stringify({
      name: "@react-types/shared",
      types: "index.d.ts",
    }),
    "node_modules/@react-types/shared/index.d.ts": `export type BaseEvent<T>=T&{continuePropagation():void;onSave:()=>void};export type KeyboardEvent=BaseEvent<{key:string}>;export interface Inputs{continuePropagation():void}`,
    "main.ts": `import type{KeyboardEvent,Inputs}from'@react-types/shared';export function onKey(event:KeyboardEvent){event.continuePropagation();event.onSave()}export function application(event:Inputs){event.continuePropagation()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(
        [reactRules],
        undefined,
        [],
        [
          {
            name: "@react-types/shared",
            root: resolve(root, "node_modules/@react-types/shared"),
            files: ["index.d.ts"],
          },
        ],
      ),
    ],
  });
  assert.equal(
    snapshot.unresolved.filter((item) => item.expression === "event.continuePropagation").length,
    1,
  );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "event.onSave"));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryModule === "@react-types/shared" &&
        node.properties.libraryExport === "BaseEvent.continuePropagation",
    ),
  );
});

test("custom hooks retain captured useCallback return bodies", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import{useCallback}from'react';function persist(){}function useSave(){return useCallback(()=>persist(),[])}export function Screen(){const save=useSave();save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "persist" && trace(snapshot, screen.id, "down").nodes.has(node.id),
    ),
  );
  assert.equal(snapshot.unresolved.length, 0);
});

test("class component renders reach their lifecycle methods", async (t) => {
  const root = await sourceWorkspace({
    "view.tsx": `import React, { Component } from "react";
class Base<P> extends Component<P> {}
function load() { return fetch("https://items.example/list"); }
function Badge() { return null; }
export class Items extends Base<{ wide: boolean }> {
  componentDidMount() { load(); }
  componentDidUpdate() { load(); }
  helper() { return 1; }
  render() { return this.props.wide && <Badge />; }
}
export class Plain { componentDidMount() { load(); } render() { return null; } }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, jsxRules], jsxExtensions)],
  });
  /** Label of a node by identity. */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.evidence === "react-class-lifecycle")
      .map((edge) => `${label(edge.from)} ${edge.kind} ${label(edge.to)}`)
      .sort(),
    ["render callback componentDidMount", "render callback componentDidUpdate"],
  );
  const render = snapshot.nodes.find((node) => node.label === "render" && node.line === 9)!;
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  assert.ok(trace(snapshot, render.id, "down").nodes.has(load.id));
});
