import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { tanstackRules } from "../addons/tanstack/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("route callbacks also invoked by application code retain the uncaptured runtime input path", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "@tanstack/react-router": "1.0.0" },
    }),
    "main.ts": `import{createRootRoute,createRouter}from'@tanstack/react-router';function save(){}function alternate(){}function loader({context}){context.save()}const route=createRootRoute()({loader});createRouter({routeTree:route,context:{save}});export function run(){loader({context:{save:alternate}})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([tanstackRules])] });
  assert.ok(
    snapshot.unresolved.some(
      (item) => item.reason === "mixed-router-context-input" && item.expression === "context.save",
    ),
  );
});

test("opaque router updates and incomplete registrations do not inherit another context", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "@tanstack/react-router": "1.0.0" },
    }),
    "main.ts": `import{createRootRoute,createRouter}from'@tanstack/react-router';function save(){}const updated=createRootRoute()({});const router=createRouter({routeTree:updated,context:{save}});export function update(input){router.update({context:input})}export function page(){const context=updated.useRouteContext();context.save()}const incomplete=createRootRoute()({});createRouter({routeTree:incomplete,context:{save}});export function register(input){createRouter({routeTree:incomplete,context:input})}export function missing(){const context=incomplete.useRouteContext();context.save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([tanstackRules])] });
  for (const label of ["page", "missing"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some(
        (item) => item.from === owner.id && item.expression === "context.save",
      ),
      label,
    );
  }
});

test("root route contexts follow their own router tree and retain gaps for context overrides", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({
      name: "application",
      dependencies: { "@tanstack/react-router": "1.0.0" },
    }),
    "main.ts": `import{createRootRouteWithContext,createRootRoute,createRouter}from'@tanstack/react-router';function saveA(){}function saveB(){}export function loadA({context}){context.save()}export function loadB({context}){context.save()}const a=createRootRouteWithContext()({loader:loadA});const b=createRootRoute()({loader:loadB});const tree=a._addFileChildren({})._addFileTypes();createRouter({routeTree:tree,context:{save:saveA}});createRouter({routeTree:b,context:{save:saveB}});export function pageA(){const{save}=a.useRouteContext();save()}const overridden=createRootRoute()({beforeLoad:()=>({save:unknown}),loader:({context})=>context.save()});createRouter({routeTree:overridden,context:{save:saveA}});export function ordinary(context){context.save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([tanstackRules])] });
  for (const [label, name, other] of [
    ["loadA", "saveA", "saveB"],
    ["loadB", "saveB", "saveA"],
    ["pageA", "saveA", "saveB"],
  ]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.deepEqual(
      snapshot.unresolved.filter((item) => item.from === owner.id).map((item) => item.expression),
      [],
      label,
    );
    const reachable = trace(snapshot, owner.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === name && reachable.nodes.has(node.id)),
      label,
    );
    assert.ok(
      !snapshot.nodes.some((node) => node.label === other && reachable.nodes.has(node.id)),
      label,
    );
  }
  const ordinary = snapshot.nodes.find((node) => node.label === "ordinary")!;
  assert.ok(snapshot.unresolved.some((item) => item.from === ordinary.id));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "context.save").length, 2);
});
