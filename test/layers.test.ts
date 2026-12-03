import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/analyze.ts";
import { parseConfig } from "../src/workspace.ts";
import { parseSnapshot } from "../src/model.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { jsxAdapter } from "../addons/jsx/src/index.ts";
import { webRules, scriptExtensions } from "./rules.ts";
import { fixture, sourceWorkspace } from "./helpers.ts";
import { layoutGraph, placeUnresolved, routeAround, viewGroups } from "../src/viewer/layout.ts";
import { libraryNode, projectView, summaryLabel } from "../src/viewer/projection.ts";

test("configured depths place project scopes and resources in arbitrary lanes", async (t) => {
  const root = await sourceWorkspace({
    "ui/app.ts": "export function open(){return 1}",
    "service/main.ts":
      "import {Hono} from 'hono';const app=new Hono();app.get('/records',()=>db.prepare('SELECT * FROM records').all());",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    config: parseConfig({
      layers: [
        { id: "presentation", name: "Frontend", depth: 2 },
        { id: "domain", name: "Backend", depth: 1 },
        { id: "persistence", name: "Storage", depth: 0 },
      ],
      projects: [
        { root: "ui", layer: "presentation" },
        { root: "service", layer: "domain" },
      ],
      layerRules: [{ kind: "store", layer: "persistence" }],
    }),
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
  });
  assert.equal(snapshot.nodes.find((node) => node.kind === "store")?.layer, "persistence");
  assert.equal(snapshot.nodes.find((node) => node.kind === "api")?.layer, "domain");
  assert.equal(snapshot.nodes.find((node) => node.label === "open")?.layer, "presentation");
  const groups = viewGroups(snapshot, "service");
  const view = projectView(snapshot, groups, {
    overview: false,
    expanded: null,
    showFunctions: true,
    hideDisconnected: false,
    showLibraries: true,
    showHandoffs: false,
  });
  const layout = layoutGraph(view.groups, view.nodes, view.edges, 1440, snapshot.layers);
  const store = snapshot.nodes.find((node) => node.kind === "store")!;
  const api = snapshot.nodes.find((node) => node.kind === "api")!;
  const ui = snapshot.nodes.find((node) => node.label === "open")!;
  assert.ok(layout.positions.get(store.id)!.x < layout.positions.get(api.id)!.x);
  assert.ok(layout.positions.get(api.id)!.x < layout.positions.get(ui.id)!.x);
  assert.equal(parseSnapshot(snapshot).layers?.length, 3);
  assert.throws(() => parseConfig({ layers: [{ id: "x", name: "X", depth: -1 }] }), /layer/);
  assert.throws(
    () =>
      parseConfig({
        layers: [{ id: "x", name: "X", depth: 0 }],
        projects: [{ root: ".", layer: "missing" }],
      }),
    /undefined layer/,
  );
  assert.throws(
    () =>
      parseConfig({
        layers: [{ id: "x", name: "X", depth: 0 }],
        layerRules: [{ layer: "missing", kind: "store" }],
      }),
    /placement/,
  );
});

test("JSX dialect inputs and component references belong to the optional JSX analyzer", async (t) => {
  const root = await sourceWorkspace({
    "view.tsx": "function Button(){return <button/>};export function Page(){return <Button/>}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const plain = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.equal(plain.nodes.length, 0);
  const jsx = await analyze(root, { adapters: [jsxAdapter] });
  assert.ok(jsx.edges.some((edge) => edge.evidence === "jsx-component-reference"));
});

test("library call boundaries are hidden from the view on request while remote APIs remain", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": "export function run(values: number[]) { return values.map((value) => value + 1); }",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const library = snapshot.nodes.find(libraryNode)!;
  const remote = {
    ...library,
    id: "remote-api",
    label: "sdk::REST API",
    properties: { ...library.properties, httpOrigin: "https://api.example" },
  };
  snapshot.nodes.push(remote);
  snapshot.edges.push({
    ...snapshot.edges.find((edge) => edge.to === library.id)!,
    id: "remote-call",
    to: remote.id,
  });
  /**
   * Node IDs visible with or without library boundaries.
   */
  const shown = (showLibraries: boolean) =>
    projectView(snapshot, viewGroups(snapshot, "service"), {
      overview: false,
      expanded: null,
      showFunctions: true,
      hideDisconnected: false,
      showLibraries,
      showHandoffs: false,
    }).nodes.map((node) => node.id);
  assert.ok(!shown(false).includes(library.id));
  assert.ok(shown(false).includes(remote.id));
  assert.ok(shown(true).includes(library.id));
  assert.ok(snapshot.nodes.some((node) => node.id === library.id));
});

test("an edge passing behind another entry detours through the nearest free channel", () => {
  /**
   * A 100 x 40 entry box centered on a point.
   */
  const box = (x: number, y: number) => ({ x1: x - 50, y1: y - 20, x2: x + 50, y2: y + 20 });
  const a = box(0, 0),
    b = box(300, 0),
    c = box(600, 0),
    below = box(300, 80);
  const route = routeAround({ x: 0, y: 0 }, { x: 600, y: 0 }, a, c, [a, b, c, below]);
  assert.ok(route);
  // On the straight line, distances are perpendicular offsets; the channel above B is closest.
  assert.equal(route.distances.length, 4);
  assert.ok(route.distances.slice(1, 3).every((distance) => distance === -33));
  assert.equal(routeAround({ x: 0, y: 0 }, { x: 300, y: 0 }, a, b, [a, b, c, below]), undefined);
  assert.equal(
    routeAround({ x: 0, y: 200 }, { x: 600, y: 200 }, box(0, 200), box(600, 200), [b, below]),
    undefined,
  );
});

test("unresolved destinations stay in their callers' lane, grouped under the calling owner", () => {
  const snapshot = fixture();
  snapshot.projects.push({ id: "q", name: "remote", root: "remote" });
  snapshot.services.push({
    id: "t",
    projectId: "q",
    name: "remote",
    root: "remote",
    addresses: {},
    bindings: [],
  });
  snapshot.nodes.push({
    ...snapshot.nodes[0],
    id: "gap",
    kind: "boundary",
    layer: "unknown",
    projectId: "q",
    serviceId: "t",
  });
  snapshot.edges.push({ ...snapshot.edges[0], id: "g", from: "handler", to: "gap" });
  const placed = placeUnresolved(snapshot);
  assert.equal(placed.nodes.find((node) => node.id === "gap")?.layer, "local");
  assert.equal(snapshot.nodes.find((node) => node.id === "gap")?.layer, "unknown");
  const groups = viewGroups(placed, "service");
  const owner = groups.findIndex((group) => group.id === "group:s:local");
  assert.deepEqual(
    { ...groups[owner + 1], members: groups[owner + 1].members.map((node) => node.id) },
    {
      id: "group:s:local:unresolved",
      label: "plugin（未解決）",
      root: ".",
      layer: "local",
      resources: false,
      unresolved: true,
      members: ["gap"],
    },
  );
});

test("Collapsed groups count their members, and while tracing count only the members arrows touch", () => {
  assert.equal(summaryLabel("Backend", 120), "Backend (120)");
  assert.equal(summaryLabel("Backend", 120, 3), "Backend (120 → 3)");
});
