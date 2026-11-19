import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { analyze, checkFreshness, parseSnapshot } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace, fixture } from "./helpers.ts";

test("freshness distinguishes source and configuration changes without capturing bodies or local paths", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": "export function read(){return 'uncaptured-source-body'}",
    "tsconfig.json": '{"compilerOptions":{"strict":true}}',
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const config = { exclude: ["ignored/**"] };
  const snapshot = await analyze(root, { config, adapters: [createTypeScriptAdapter()] });
  assert.ok(
    snapshot.provenance?.inputs.some(
      (input) => input.file === "tsconfig.json" && input.role === "configuration",
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(snapshot.provenance),
    new RegExp(root.replaceAll("\\", "\\\\")),
  );
  assert.ok(!JSON.stringify(snapshot).includes("uncaptured-source-body"));
  assert.equal((await checkFreshness(snapshot, root, config)).status, "unchanged");
  assert.equal((await checkFreshness(snapshot, root, { exclude: [] })).status, "changed");
  await writeFile(join(root, "tsconfig.json"), '{"compilerOptions":{"strict":false}}');
  await writeFile(join(root, "extra.ts"), "export const added=1");
  await writeFile(join(root, "package.json"), "{}");
  await rm(join(root, "main.ts"));
  const result = await checkFreshness(snapshot, root, config);
  assert.equal(result.status, "changed");
  assert.deepEqual(result.changed, ["tsconfig.json"]);
  assert.deepEqual(result.removed, ["main.ts"]);
  assert.deepEqual(result.added, ["extra.ts", "package.json"]);
  assert.equal((await checkFreshness(fixture(), root)).status, "unavailable");
  const malformed = structuredClone(snapshot);
  malformed.provenance!.inputs[0].file = "../outside";
  assert.throws(() => parseSnapshot(malformed), /provenance/);
});

test("a source edit during analysis invalidates the capture instead of publishing stale evidence", async (t) => {
  const root = await sourceWorkspace({ "main.ts": "export const original=1" });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const adapter = createTypeScriptAdapter();
  await assert.rejects(
    () =>
      analyze(root, {
        adapters: [
          {
            ...adapter,
            /**
             * Simulate an editor saving the source while a parser is still working with its captured text.
             */
            async analyze(context) {
              const result = await adapter.analyze(context);
              await writeFile(join(root, "main.ts"), "export const changed=2");
              return result;
            },
          },
        ],
      }),
    /Inputs changed during analysis/,
  );
});

test("fragments larger than the engine's argument limit merge into the snapshot", async (t) => {
  const root = await sourceWorkspace({ "main.ts": "export const value=1" });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const adapter = createTypeScriptAdapter();
  const count = 300_000;
  const snapshot = await analyze(root, {
    adapters: [
      {
        ...adapter,
        /**
         * Report as many diagnostics as a large workspace reports edges.
         */
        async analyze(context) {
          const result = await adapter.analyze(context);
          for (let index = 0; index < count; index++)
            result.diagnostics.push({ code: "LARGE", message: String(index) });
          return result;
        },
      },
    ],
  });
  assert.equal(snapshot.diagnostics.filter((item) => item.code === "LARGE").length, count);
});
