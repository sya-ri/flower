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
