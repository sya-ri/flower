import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { nextRules, appRoutePath } from "../addons/nextjs/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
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

test("App Router pages become screens that render their own layouts, templates, and boundaries", async (t) => {
  const root = await sourceWorkspace({
    "src/app/layout.tsx":
      "export default function Root({children}:{children:unknown}){return children}",
    "src/app/(admin)/layout.tsx":
      "const Admin=({children}:{children:unknown})=>children;export default Admin;",
    "src/app/(admin)/items/template.tsx":
      "export default function Frame({children}:{children:unknown}){return children}",
    "src/app/(admin)/items/loading.tsx": "export default function Loading(){return null}",
    "src/app/error.tsx": "export default function Failure(){return null}",
    "src/app/(admin)/items/[id]/page.tsx":
      "import {load} from '../../../../client';export default async function Item({params}:{params:{id:string}}){return load(params.id)}",
    "src/app/page.tsx": "export default function Home(){return null}",
    "src/app/_parts/page.tsx": "export default function Hidden(){return null}",
    "src/client.ts": "export function load(id:string){return fetch(`/api/items/${id}`)}",
    "src/app/api/items/[id]/route.ts": "export async function GET(){return new Response(null)}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, nextRules], [".ts", ".tsx"])],
    resolvers: [httpResolver],
  });
  const screens = snapshot.nodes.filter((node) => node.kind === "screen");
  assert.deepEqual(screens.map((node) => node.label).sort(), ["/", "/items/{id}"]);
  /**
   * Labels of the components a screen renders.
   */
  const rendered = (path: string) => {
    const screen = screens.find((node) => node.label === path)!;
    return snapshot.edges
      .filter((edge) => edge.from === screen.id)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label)
      .sort();
  };
  assert.deepEqual(rendered("/"), ["Failure", "Home", "Root"]);
  // Boundaries render in place of the pages below their segment.
  assert.deepEqual(rendered("/items/{id}"), [
    "Admin",
    "Failure",
    "Frame",
    "Item",
    "Loading",
    "Root",
  ]);
  // The screen reaches the endpoint its page requests.
  const reached = new Set([screens.find((node) => node.label === "/items/{id}")!.id]);
  for (const id of reached)
    for (const edge of snapshot.edges) if (edge.from === id) reached.add(edge.to);
  assert.ok(
    snapshot.nodes.some((node) => reached.has(node.id) && node.label === "GET /api/items/{id}"),
  );
});

test("route handlers a factory builds reach the callbacks each route passes it", async (t) => {
  const root = await sourceWorkspace({
    "src/lib/options.ts": [
      "import type { NextRequest } from 'next/server';",
      "type Source<T>={search:(q:string,limit:number|undefined)=>Promise<T[]>;getByIds:(ids:readonly string[])=>Promise<T[]>}",
      "export const optionsHandler=",
      "  <T>({getByIds,search}:Source<T>)=>",
      "  async (request:NextRequest):Promise<Response>=>{",
      "    const params=request.nextUrl.searchParams;",
      "    const result=params.has('ids')?await getByIds(params.getAll('ids')):await search(params.get('q')??'',undefined);",
      "    return Response.json({items:result});",
      "  };",
    ].join("\n"),
    "src/app/api/options/items/route.ts": [
      "import {getItems,searchItems} from '../../../../client';",
      "import {optionsHandler} from '../../../../lib/options';",
      "",
      "export const GET = optionsHandler({",
      "  getByIds: getItems,",
      "  search: searchItems,",
      "});",
    ].join("\n"),
    "src/app/api/options/plans/route.ts": [
      "import {getPlans,searchPlans} from '../../../../client';",
      "import {optionsHandler} from '../../../../lib/options';",
      "",
      "export const GET = optionsHandler({",
      "  getByIds: getPlans,",
      "  search: searchPlans,",
      "});",
    ].join("\n"),
    "src/client.ts": [
      "export async function getItems(ids:readonly string[]){await fetch(`https://api.example.com/items?ids=${ids.join(',')}`);return []}",
      "export async function searchItems(q:string){await fetch(`https://api.example.com/items?q=${q}`);return []}",
      "export async function getPlans(ids:readonly string[]){await fetch(`https://api.example.com/plans?ids=${ids.join(',')}`);return []}",
      "export async function searchPlans(q:string){await fetch(`https://api.example.com/plans?q=${q}`);return []}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, fetchRules, nextRules], [".ts", ".tsx"])],
  });
  /**
   * Labels of the source functions an endpoint reaches.
   */
  const reached = (label: string) => {
    const seen = new Set([snapshot.nodes.find((node) => node.label === label)!.id]);
    for (const id of seen)
      for (const edge of snapshot.edges) if (edge.from === id) seen.add(edge.to);
    return snapshot.nodes
      .filter(
        (node) =>
          seen.has(node.id) &&
          ["getItems", "searchItems", "getPlans", "searchPlans"].includes(node.label),
      )
      .map((node) => node.label)
      .sort();
  };
  assert.deepEqual(reached("GET /api/options/items"), ["getItems", "searchItems"]);
  assert.deepEqual(reached("GET /api/options/plans"), ["getPlans", "searchPlans"]);
});

test("request interception modules are entry points the framework runs", async (t) => {
  const root = await sourceWorkspace({
    "src/proxy.ts":
      "import {refresh} from './auth';export async function proxy(){return refresh()}export const config={matcher:['/']};",
    "src/auth.ts":
      "export function refresh(){return fetch('https://api.example.com/token/refresh',{method:'POST'})}",
    "middleware.ts": "export default function guard(){return null}",
    "src/lib/proxy.ts": "export function proxy(){return null}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([fetchRules, nextRules], [".ts", ".tsx"])],
  });
  const entries = snapshot.nodes.filter(
    (node) => node.properties?.entrypoint === "nextjs-request-interception",
  );
  assert.deepEqual(entries.map((node) => node.label).sort(), [
    "middleware.ts (request interception)",
    "src/proxy.ts (request interception)",
  ]);
  /**
   * Labels of the source functions an entry runs.
   */
  const runs = (file: string) => {
    const entry = entries.find((node) => node.file === file)!;
    return snapshot.edges
      .filter((edge) => edge.from === entry.id)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  };
  assert.deepEqual(runs("src/proxy.ts"), ["proxy"]);
  assert.deepEqual(runs("middleware.ts"), ["guard"]);
});

test("page loads that no screen renders reach the route handlers answering them", async (t) => {
  const root = await sourceWorkspace({
    "tsconfig.json": '{"compilerOptions":{"lib":["dom","es2022"]}}',
    "src/app/api/reports/csv/route.ts": "export async function GET(){return new Response(null)}",
    "src/download.ts": [
      "export function download(query: string) {",
      "  window.location.assign(`/api/reports/csv?${query}`);",
      "}",
      "export function leave() {",
      '  location.href = "/elsewhere";',
      "}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, nextRules])],
    resolvers: [httpResolver],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.protocol === "http")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)} ${edge.relation}`),
    ["download -> GET /api/reports/csv handoff"],
  );
  // Leaving for a page the analyzed system does not serve is not a gap.
  assert.deepEqual(snapshot.unresolved, []);
});

test("links, router pushes, and redirects reach the page screens their paths match, from the elements supplying them", async (t) => {
  const root = await sourceWorkspace({
    "src/app/page.tsx": [
      'import { redirect } from "next/navigation";',
      'export default function Home() { redirect("/items"); }',
    ].join("\n"),
    "src/app/items/page.tsx": [
      'import Link from "next/link";',
      'import { NameLink } from "../../name-link.tsx";',
      "export default function Items() {",
      "  return (",
      "    <>",
      '      <Link href="/items/new">new</Link>',
      '      <Link href={{ pathname: "/settings", query: { tab: "a" } }}>settings</Link>',
      '      <Link href="https://example.com">site</Link>',
      '      <Link href="/api/export">export</Link>',
      '      <NameLink href="/items/1" />',
      "    </>",
      "  );",
      "}",
    ].join("\n"),
    "src/name-link.tsx": [
      'import Link from "next/link";',
      "export function NameLink({ href }: { href: string }) { return <Link href={href}>name</Link>; }",
    ].join("\n"),
    "src/app/items/new/page.tsx": [
      'import { useRouter, usePathname } from "next/navigation";',
      "export default function NewItem() {",
      "  const router = useRouter();",
      "  const pathname = usePathname();",
      "  const save = (id: string) => router.push(`/items/${encodeURIComponent(id)}`);",
      "  const reset = () => router.replace(pathname);",
      '  return <button onClick={() => { save("1"); reset(); }} />;',
      "}",
    ].join("\n"),
    "src/app/items/[id]/page.tsx": [
      'import { permanentRedirect, useRouter } from "next/navigation";',
      "export default function Item(props: { next: string; gone: boolean }) {",
      "  const router = useRouter();",
      '  if (props.gone) permanentRedirect("/items");',
      "  return <button onClick={() => router.push(props.next)} />;",
      "}",
    ].join("\n"),
    "src/app/settings/page.tsx": [
      'import { Nav } from "../../nav.tsx";',
      "export default function Settings() { return <Nav wide />; }",
    ].join("\n"),
    "src/nav.tsx": [
      'import Link from "next/link";',
      'const ENTRIES = [{ href: "/items", label: "items" }, { href: "/settings", label: "settings" }];',
      "function Entry({ href, label }: { href: string; label: string }) {",
      "  return <Link href={href}>{label}</Link>;",
      "}",
      "export function Nav({ wide }: { wide: boolean }) {",
      "  return (",
      "    <>",
      "      {ENTRIES.map((entry) => <Entry key={entry.href} {...entry} />)}",
      '      <Link href={wide ? "/items/new" : "/"}>new</Link>',
      "    </>",
      "  );",
      "}",
    ].join("\n"),
    "src/app/api/export/route.ts": "export async function GET(){return new Response(null)}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, nextRules], [".ts", ".tsx"])],
    resolvers: [httpResolver],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.kind === "navigation")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)} ${edge.relation}`)
      .sort(),
    [
      "ENTRIES.map callback -> /items handoff",
      "ENTRIES.map callback -> /settings handoff",
      "Home -> /items handoff",
      "Item -> /items handoff",
      "Items -> /items/new handoff",
      "Items -> /items/{id} handoff",
      "Items -> /settings handoff",
      "Nav -> / handoff",
      "Nav -> /items/new handoff",
      "save -> /items/{id} handoff",
    ],
  );
  // A page load that no page renders reaches the route handler answering it.
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.protocol === "http")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)} ${edge.relation}`),
    ["Items -> GET /api/export handoff"],
  );
  // A location a prop supplies navigates from the element supplying it. The current page's path
  // opens no other screen, and an external site is not a gap.
  assert.deepEqual(
    snapshot.unresolved
      .filter((item) => item.reason.endsWith("-navigation") || item.reason.startsWith("navigation"))
      .map((item) => `${item.reason} ${item.expression}`),
    ["dynamic-navigation props.next"],
  );
});

test("instrumentation hooks are entry points the framework calls", async (t) => {
  const root = await sourceWorkspace({
    "src/instrumentation.ts": [
      "export async function register() { return null; }",
      "export const onRequestError = () => null;",
      "export function helper() { return null; }",
    ].join("\n"),
    "instrumentation-client.ts": "export function onRouterTransitionStart() { return null; }",
    "src/lib/instrumentation.ts": "export function register() { return null; }",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([nextRules], [".ts"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.evidence === "nextjs-instrumentation")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)}`)
      .sort(),
    [
      "instrumentation-client.ts (onRouterTransitionStart) -> onRouterTransitionStart",
      "src/instrumentation.ts (onRequestError) -> onRequestError",
      "src/instrumentation.ts (register) -> register",
    ],
  );
});
