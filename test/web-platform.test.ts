import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { webPlatformLibraries, webPlatformDeclarations } from "../addons/web-platform/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("optional platform declarations retain standard boundaries without hiding local dispatch or network calls", async (t) => {
  const root = await sourceWorkspace({
    "tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023"] } }),
    "main.ts": `export async function run(response:Response){AbortSignal.timeout(10);crypto.randomUUID();new TextEncoder().encode('value');response.headers.get('etag');response.body?.cancel();const other=await fetch('/health');return other.json()}export function shadowed(AbortSignal:{timeout:()=>void}){AbortSignal.timeout()}export function unknown(callback:()=>void){callback()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const separate of [false, true]) {
    const snapshot = await analyze(root, {
      adapters: [
        createTypeScriptAdapter([fetchRules], undefined, separate ? [] : webPlatformLibraries),
      ],
      config: separate
        ? {
            addons: [
              {
                id: "web-platform",
                command: [process.execPath, resolve("addons/web-platform/dist/cli.js")],
                extensions: [".ts"],
              },
            ],
          }
        : {},
      allowAddons: true,
    });
    const run = snapshot.nodes.find((node) => node.label === "run")!;
    assert.ok(
      !snapshot.unresolved.some((item) => item.from === run.id && item.reason === "dynamic-call"),
    );
    assert.ok(snapshot.unresolved.some((item) => item.expression === "http:GET /health"));
    assert.ok(snapshot.unresolved.some((item) => item.expression === "AbortSignal.timeout"));
    assert.ok(snapshot.unresolved.some((item) => item.expression === "callback"));
    assert.ok(
      snapshot.edges.some(
        (edge) => edge.from === run.id && edge.evidence === "typescript-platform-library",
      ),
    );
    assert.ok(
      snapshot.nodes.some(
        (node) =>
          node.properties?.standardLibrary === true &&
          node.properties.implementationCaptured === false,
      ),
    );
  }
  assert.throws(() => createTypeScriptAdapter([], undefined, ["../untrusted.d.ts"]), /bundled/);
});

test("DOM iterators preserve element types only in compiler scopes that already select DOM", async (t) => {
  const root = await sourceWorkspace({
    "browser/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023", "DOM"] } }),
    "browser/main.ts": `export function read(root:HTMLElement){for(const image of root.querySelectorAll('img'))image.getAttribute('src')}`,
    "worker/tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2023", "WebWorker"] } }),
    "worker/main.ts": `export function unknown(){document.querySelectorAll('img')}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter([], undefined, webPlatformLibraries, webPlatformDeclarations),
    ],
  });
  assert.ok(
    !snapshot.unresolved.some((item) => item.file === "browser/main.ts"),
    JSON.stringify(snapshot.unresolved),
  );
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.file === "worker/main.ts" && item.expression === "document.querySelectorAll",
    ),
  );
});
