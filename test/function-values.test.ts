import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("immutable function values and synchronous factories reach source bodies while opaque returns stay unresolved", async (t) => {
  const root = await sourceWorkspace({
    "library.ts": `export function read(){return 1}export const lookup=read;export function make(){return read}export function wrapped(){return ()=>read()}`,
    "main.ts": `import {lookup,make,wrapped} from './library.ts';const alias=lookup;const made=make();const wrap=wrapped();export function run(){alias();made();wrap()}let mutable=lookup;export function unknown(){mutable()}async function later(){return lookup}const promised=later();export function invalid(){promised()}function conditional(flag){if(flag)return lookup}const maybe=conditional(true);export function incomplete(){maybe()}function choose(flag){if(flag)return lookup;return ()=>2}const mixed=choose(true);export function ambiguous(){mixed()}const cycleA=cycleB,cycleB=cycleA;export function cyclic(){cycleA()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const path = trace(snapshot, run.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "read" && path.nodes.has(node.id)));
  assert.equal(
    snapshot.edges.filter((edge) => edge.from === run.id && edge.kind === "call").length,
    3,
  );
  for (const expression of ["alias", "made", "wrap"])
    assert.ok(!snapshot.unresolved.some((item) => item.expression === expression), expression);
  for (const expression of ["mutable", "promised", "maybe", "cycleA"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
  const ambiguous = snapshot.nodes.find((node) => node.label === "ambiguous")!;
  const candidates = snapshot.edges.filter(
    (edge) => edge.from === ambiguous.id && edge.evidence === "typescript-source-value",
  );
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every((edge) => edge.confidence === "inferred"));
});

test("literal imports retain module initialization while computed imports and excluded sources stay unknown", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export async function load(){await import('./setup.ts')}export async function unknown(path){await import(path);await import('./excluded.ts')}`,
    "setup.ts": `throw new Error('TARGET_CODE_EXECUTED');function register(){}register();`,
    "excluded.ts": `export const hidden=1;`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    config: { exclude: ["excluded.ts"] },
    adapters: [createTypeScriptAdapter()],
  });
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const path = trace(snapshot, load.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "register" && path.nodes.has(node.id)));
  assert.ok(!snapshot.unresolved.some((item) => item.from === load.id));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "ImportKeyword").length, 2);
});

test("a switch that returns from every clause gives the function its caller applies", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function first() { return 1; }
function second() { return 2; }
function close() { return 3; }
function pick(kind: number) {
  const done = () => close();
  switch (kind) {
    case 1:
      return () => first();
    case 2:
    case 3:
      return () => second();
    default:
      return done;
  }
}
function partial(kind: number) {
  switch (kind) {
    case 1:
      return () => first();
    default:
      if (kind > 2) break;
      return () => second();
  }
}
export function run(kind: number) { pick(kind)(); }
export function escape(kind: number) { partial(kind)(); }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const reached = trace(snapshot, run.id, "down").nodes;
  for (const label of ["first", "second", "close"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label && reached.has(node.id)),
      label,
    );
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "pick()"));
  // A break that leaves the switch lets the function return nothing.
  assert.ok(snapshot.unresolved.some((item) => item.expression === "partial()"));
});

test("a source fallback chosen with || receives the arguments of calls through it", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function tick() { return 1; }
const schedule =
  requestAnimationFrame ||
  function (callback: () => void) {
    callback();
  };
export function run() { schedule(tick); }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "callback"));
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "tick" && trace(snapshot, run.id, "down").nodes.has(node.id),
    ),
  );
});

test("a spread of a fixed-length tuple leaves later parameters to the arguments after it", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(value: string) { return value; }
function field(key: string, initial: string, onFill?: (value: string) => void) {
  if (onFill) onFill(initial);
  return key;
}
type Args = [string, string];
const [...args] = Math.random() > 0.5 ? (["a", "b"] as Args) : (["c", "d"] as Args);
const loose: string[] = ["e", "f"];
export function run() {
  field("x", "y", save);
  field(...args);
  field(...args, save);
}
function other(key: string, onFill?: (value: string) => void) { if (onFill) onFill(key); }
export function unknown() { other(...loose); other("z", save); }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.deepEqual(
    snapshot.unresolved.map((item) => [item.line, item.expression]),
    [[14, "onFill"]],
  );
});
