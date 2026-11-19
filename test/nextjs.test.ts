import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { nextRules, appRoutePath } from "../addons/nextjs/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("App Router route handlers become endpoints, with specific routes before catch-alls", async (t) => {
  const root = await sourceWorkspace({
    "src/app/api/files/route.ts": "export async function GET(){return new Response(null)}",
    "src/app/(admin)/api/items/[id]/route.ts":
      "const save=async()=>new Response(null);export const POST=save;export const dynamic='force-dynamic';",
    "src/app/api/[...slug]/route.ts":
      "async function proxy(){return new Response(null)}export {proxy as GET};",
    "src/app/api/_lib/route.ts": "export function GET(){return new Response(null)}",
    "src/client.ts": [
      "export function files(){return fetch('/api/files?page=1')}",
      "export function save(id:string){return fetch(`/api/items/${id}`,{method:'POST'})}",
      "export function other(){return fetch('/api/reports/2026')}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, nextRules])],
    resolvers: [httpResolver],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.expression}:${item.reason}`),
    [],
  );
  const endpoints = snapshot.nodes
    .filter((node) => node.kind === "api")
    .map((node) => node.label)
    .sort();
  assert.deepEqual(endpoints, ["GET /api/files", "GET /api/{slug+}", "POST /api/items/{id}"]);
  /**
   * The endpoint label a client request links to.
   */
  const linked = (name: string) => {
    const from = snapshot.nodes.find(
      (node) => node.label === name && node.file === "src/client.ts",
    )!;
    return snapshot.edges
      .filter((edge) => edge.from === from.id && edge.protocol === "http")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  };
  assert.deepEqual(linked("files"), ["GET /api/files"]);
  assert.deepEqual(linked("save"), ["POST /api/items/{id}"]);
  assert.deepEqual(linked("other"), ["GET /api/{slug+}"]);
  const handler = snapshot.nodes.find((node) => node.label === "proxy")!;
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.to === handler.id && edge.evidence === "nextjs-route-handler",
    ),
  );
  assert.equal(appRoutePath(["shop", "[[...rest]]"]), "/shop/{rest*}");
  assert.equal(appRoutePath(["@modal", "(group)", "photo"]), "/photo");
});

test("error boundary modules receive the runtime's recovery callbacks", async (t) => {
  const root = await sourceWorkspace({
    "app/error.tsx":
      "export default function Failure({ retry, reset }: { retry: () => void; reset: () => void }) { retry(); reset(); return null }",
    "app/global-error.tsx":
      "const Global = (props: { reset: () => void }) => { props.reset(); return null }; export default Global;",
    "app/other.tsx":
      "export default function Other({ retry }: { retry: () => void }) { retry(); return null }",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([nextRules], [".ts", ".tsx"])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.expression}`),
    ["app/other.tsx:retry"],
  );
  assert.equal(
    snapshot.edges.filter((edge) => edge.evidence === "runtime-callback-input").length,
    3,
  );
});

test("components in modules that are neither entries nor imported are unreached", async (t) => {
  const root = await sourceWorkspace({
    "src/app/page.tsx":
      "export default function Page(){return null}export function Inline({onOpen}:{onOpen:()=>void}){onOpen();return null}",
    "src/features/unused.tsx":
      "export function Unused({onPick}:{onPick:()=>void}){return <button onClick={()=>onPick()}/>}",
    "src/features/helper.ts": "export function run(task:()=>void){task()}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([nextRules], [".ts", ".tsx"])],
  });
  // Entry modules and non-component functions stay possible roots.
  assert.deepEqual(snapshot.unresolved.map((item) => `${item.file}:${item.expression}`).sort(), [
    "src/app/page.tsx:onOpen",
    "src/features/helper.ts:task",
  ]);
  assert.deepEqual(
    snapshot.diagnostics
      .filter((item) => item.code === "UNREACHED_CALL")
      .map((item) => `${item.file}:${item.message}`),
    [
      "src/features/unused.tsx:onPick (component Unused is outside the Next.js entry directories and no analyzed module imports it)",
    ],
  );
});
