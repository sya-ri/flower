import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("deep typed pipelines retain library targets and call references across a source package", async (t) => {
  const steps = ".pipe(wrap)".repeat(16);
  const root = await sourceWorkspace({
    "package.json":
      '{"type":"module","dependencies":{"pipeline-sdk":"1.0.0","workspace-pipeline":"workspace:*"}}',
    "node_modules/pipeline-sdk/package.json":
      '{"name":"pipeline-sdk","type":"module","types":"index.d.ts"}',
    "node_modules/pipeline-sdk/index.d.ts": `
      export interface Flow { pipe(stage: (value: Flow) => Flow): Flow; (): number; }
      export declare function seed(load: () => number): Flow;
      export declare function stage(value: Flow): Flow;
    `,
    "shared/package.json": '{"name":"workspace-pipeline","type":"module","types":"dist/main.d.ts"}',
    "shared/tsconfig.json":
      '{"compilerOptions":{"declaration":true,"outDir":"dist"},"include":["src/main.ts"]}',
    "shared/src/main.ts": `import { stage, type Flow } from "pipeline-sdk"; export function wrap(value: Flow) { return stage(value); }`,
    "app.ts": `import { seed } from "pipeline-sdk"; import { wrap } from "workspace-pipeline";
      export function run() { const pipeline = seed(() => 1)${steps}; return pipeline(); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const declarations = [
    { name: "pipeline-sdk", root: join(root, "node_modules/pipeline-sdk"), files: ["index.d.ts"] },
  ];
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([], undefined, [], declarations)],
  });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const wrap = snapshot.nodes.find((node) => node.label === "wrap")!;
  const result = trace(snapshot, run.id, "down");
  assert.equal(snapshot.coverage.analyzed, 2);
  assert.ok(result.nodes.has(wrap.id));
  assert.equal(
    snapshot.edges.filter((edge) => edge.from === run.id && edge.to === wrap.id).length,
    16,
  );
  assert.ok(
    snapshot.nodes.some((node) => result.nodes.has(node.id) && node.properties?.returnedFunction),
  );
  assert.deepEqual(snapshot.unresolved, []);
});

/**
 * Synthetic task SDK whose producers and instance methods are selected declarations.
 */
async function taskWorkspace(files: Record<string, string>) {
  const root = await sourceWorkspace({
    "package.json": '{"type":"module","dependencies":{"task-sdk":"1.0.0"}}',
    "node_modules/task-sdk/package.json":
      '{"name":"task-sdk","type":"module","types":"index.d.ts"}',
    "node_modules/task-sdk/index.d.ts": `
      export interface Task { pipe(stage: (value: Task) => Task): Task; }
      export declare function of(value: number): Task;
      export declare function step(value: Task): Task;
    `,
    ...files,
  });
  const declarations = [
    { name: "task-sdk", root: join(root, "node_modules/task-sdk"), files: ["index.d.ts"] },
  ];
  return { root, adapters: [createTypeScriptAdapter([], undefined, [], declarations)] };
}

test("library methods accept alternatives from different producers of one package", async (t) => {
  const { root, adapters } = await taskWorkspace({
    "app.ts": `import { of, step, type Task } from "task-sdk";
      const pick = (flag: boolean) => (pair: { live: Task; stub: Task }): Task => (flag ? pair.stub : pair.live);
      export function run(flag: boolean) { return pick(flag)({ live: of(1).pipe(step), stub: of(2) }).pipe(step); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.deepEqual(snapshot.unresolved, []);
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.from === run.id &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label === "task-sdk::Task.pipe",
    ),
  );
});

test("call returns bind formal inputs to the arguments of that call", async (t) => {
  const { root, adapters } = await taskWorkspace({
    "app.ts": `import { of, step, type Task } from "task-sdk";
      type Pair = { live: Task; stub: Task };
      const choose = (flag: boolean, pair: Pair): Task => (flag ? pair.stub : pair.live);
      export function known() { return choose(true, { live: of(1), stub: of(2) }).pipe(step); }
      export function opaque(pair: Pair) { return choose(true, pair).pipe(step); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters });
  const known = snapshot.nodes.find((node) => node.label === "known")!;
  const opaque = snapshot.nodes.find((node) => node.label === "opaque")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === known.id));
  assert.ok(snapshot.unresolved.some((item) => item.from === opaque.id));
});

test("shared dispatchers stay resolvable through many forwarding modules", async (t) => {
  const modules = Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [
      `m${index}.ts`,
      `import { of, step } from "task-sdk"; import { pick } from "./dispatch.ts";
      ${index ? `import { load as previous } from "./m${index - 1}.ts";` : ""}
      export const load = (flag: boolean) => (id: number) =>
        pick(flag)({ live: ${index ? "previous(flag)(id)" : "of(id)"}.pipe(step), stub: of(${index}) }).pipe(step).pipe(step);`,
    ]),
  );
  const { root, adapters } = await taskWorkspace({
    "dispatch.ts": `import type { Task } from "task-sdk";
      export const pick = (flag: boolean) => (pair: { live: Task; stub: Task }): Task => (flag ? pair.stub : pair.live);`,
    ...modules,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters });
  assert.equal(snapshot.coverage.analyzed, 9);
  assert.deepEqual(snapshot.unresolved, []);
});
