import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, project, trace } from "../src/graph.ts";
import { parseSnapshot, type GraphNode, type Snapshot } from "../src/model.ts";
import { parseConfig } from "../src/workspace.ts";

/** A native client/event graph exercises the core without HTTP or web routing. */
export function fixture(): Snapshot {
  const node = (id: string, kind: GraphNode["kind"], layer: GraphNode["layer"] = "local"): GraphNode => ({ id, kind, layer, label: id, runtime: "jvm", language: "java", projectId: "p", serviceId: "s", file: "src/Main.java", line: 1 });
  return {
    schemaVersion: 1, project: "native", projects: [{ id: "p", name: "plugin", root: "." }], services: [{ id: "s", projectId: "p", name: "plugin", root: ".", baseUrls: [], bindings: [] }],
    nodes: [node("event", "entrypoint"), node("handler", "function"), node("shared", "function"), node("store", "store", "data"), node("other", "entrypoint")],
    edges: [["event", "handler"], ["handler", "shared"], ["shared", "handler"], ["shared", "store"], ["other", "shared"]].map(([from, to], index) => ({ id: `e${index}`, from, to, file: "src/Main.java", line: index + 1, kind: to === "store" ? "write" : "call", confidence: "resolved", evidence: "test" })),
    coverage: { files: 1, analyzed: 1, languages: { java: 1 } }, diagnostics: [], unresolved: [],
  };
}

test("core traverses event handlers, cycles and storage without web assumptions", () => {
  const snapshot = fixture();
  assert.deepEqual([...trace(snapshot, "event", "down").nodes].sort(), ["event", "handler", "shared", "store"]);
  assert.ok(!trace(snapshot, "handler", "both").nodes.has("other-unrelated"));
  const view = project(snapshot, false);
  assert.equal(view.nodes.length, 3);
  assert.ok(view.edges.find(edge => edge.from === "event" && edge.to === "store")!.edgeIds.includes("e3"));
  assert.equal(project(snapshot, true).edges.length, 5);
});

test("upstream traversal does not jump into a caller's sibling dependency", () => {
  const snapshot = fixture();
  snapshot.nodes.push({ ...snapshot.nodes[3], id: "sibling" });
  snapshot.edges.push({ ...snapshot.edges[0], id: "extra", from: "event", to: "sibling" });
  assert.ok(!trace(snapshot, "store", "both").nodes.has("sibling"));
  assert.throws(() => trace(snapshot, "missing", "down"), /Unknown node/);
});

test("snapshot validation rejects dangling references and invalid source locations", () => {
  assert.equal(parseSnapshot(fixture()).schemaVersion, 1);
  const dangling = fixture();
  dangling.edges[0].to = "missing";
  assert.throws(() => parseSnapshot(dangling), /Invalid edges/);
  const outside = fixture();
  outside.nodes[0].file = "../secret.java";
  assert.throws(() => parseSnapshot(outside), /Invalid nodes/);
});

test("configuration permits native runtimes and refuses escaping or duplicate scopes", () => {
  assert.equal(parseConfig({ projects: [{ root: "app", runtime: "ios", layer: "client" }] }).projects![0].runtime, "ios");
  assert.throws(() => parseConfig({ services: [{ root: "../other", name: "bad" }] }), /inside/);
  assert.throws(() => parseConfig({ addons: [{ id: "bad", command: "run me", extensions: [".java"] }] }), /add-on/);
  assert.throws(() => parseConfig({ services: [{ root: ".", name: "a" }, { root: ".", name: "b" }] }), /Duplicate/);
});

test("inspection reports client processing evidence without a refactoring verdict", () => {
  const snapshot = fixture();
  snapshot.nodes[1].layer = "client";
  snapshot.nodes[1].metrics = { lines: 10, branches: 2, dataTransforms: 3 };
  assert.equal(inspect(snapshot).clientDataProcessing[0].dataTransforms, 3);
});
