import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers.ts";
import { renderReport } from "../src/report.ts";
import { layoutGraph, viewGroups } from "../src/viewer/layout.ts";
import { project } from "../src/graph.ts";

test("HTML embeds inert graph data and code only when supplied explicitly", () => {
  const snapshot = fixture();
  const normal = renderReport(snapshot, { script: "window.ready=true", style: "" });
  assert.ok(!normal.includes('"sources":'));
  const payload = '</script><img src=x onerror="window.injected=true">\u2028';
  snapshot.sources = { "src/Main.java": payload };
  const html = renderReport(snapshot, { script: "window.ready=true", style: "" });
  assert.ok(!html.includes(payload));
  const data = html.match(
    /<script id="flower-data" type="application\/json">([\s\S]*?)<\/script>/,
  )![1];
  assert.equal(JSON.parse(data).sources["src/Main.java"], payload);
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(!/<(?:script|link)[^>]+(?:src|href)=/.test(html));
});

test("generic layout supports native entrypoints, cycles and independent resource lanes", () => {
  const snapshot = fixture();
  const visible = project(snapshot, true);
  const layout = layoutGraph(viewGroups(snapshot, "service"), visible.nodes, visible.edges, 1440);
  assert.equal(layout.positions.size, snapshot.nodes.length);
  assert.ok(layout.positions.get("event")!.x < layout.positions.get("handler")!.x);
  assert.ok(layout.positions.get("handler")!.x < layout.positions.get("store")!.x);
  const coordinates = [...layout.positions.values()].map((point) => `${point.x}:${point.y}`);
  assert.equal(new Set(coordinates).size, coordinates.length);
});
