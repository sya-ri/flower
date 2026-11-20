import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, project, trace } from "../src/graph.ts";
import { parseSnapshot } from "../src/model.ts";
import { parseConfig } from "../src/workspace.ts";
import { viewGroups } from "../src/viewer/layout.ts";
import { projectView } from "../src/viewer/projection.ts";
import { fixture } from "./helpers.ts";

test("core traverses event handlers, cycles and storage without web assumptions", () => {
  const snapshot = fixture();
  assert.deepEqual([...trace(snapshot, "event", "down").nodes].sort(), [
    "event",
    "handler",
    "shared",
    "store",
  ]);
  assert.ok(!trace(snapshot, "handler", "both").nodes.has("other-unrelated"));
  const view = project(snapshot, false);
  assert.equal(view.nodes.length, 3);
  assert.ok(
    view.edges.find((edge) => edge.from === "event" && edge.to === "store")!.edgeIds.includes("e3"),
  );
  assert.equal(project(snapshot, true).edges.length, 5);
});

test("upstream traversal does not jump into a caller's sibling dependency", () => {
  const snapshot = fixture();
  snapshot.nodes.push({ ...snapshot.nodes[3], id: "sibling" });
  snapshot.edges.push({ ...snapshot.edges[0], id: "extra", from: "event", to: "sibling" });
  assert.ok(!trace(snapshot, "store", "both").nodes.has("sibling"));
  assert.throws(() => trace(snapshot, "missing", "down"), /Unknown node/);
});

test("dependency traversals stop at handoffs, which the views draw apart from dependencies", () => {
  const snapshot = fixture();
  snapshot.nodes.push({ ...snapshot.nodes[0], id: "next", label: "next" });
  snapshot.nodes.push({ ...snapshot.nodes[1], id: "next-handler", label: "next-handler" });
  snapshot.edges.push(
    { ...snapshot.edges[0], id: "h", from: "handler", to: "next", relation: "handoff" },
    { ...snapshot.edges[0], id: "n", from: "next", to: "next-handler" },
  );
  assert.equal(parseSnapshot(snapshot).edges.length, 7);
  assert.deepEqual([...trace(snapshot, "event", "down").nodes].sort(), [
    "event",
    "handler",
    "shared",
    "store",
  ]);
  assert.deepEqual([...trace(snapshot, "next-handler", "up").nodes].sort(), [
    "next",
    "next-handler",
  ]);
  assert.equal(inspect(snapshot).symbols.length, 0);
  const handoffs = project(snapshot, false).edges.filter((edge) => edge.handoff);
  assert.deepEqual(
    handoffs.map((edge) => [edge.from, edge.to, edge.edgeIds.sort()]),
    [
      ["event", "next", ["e0", "e1", "e2", "h"]],
      ["other", "next", ["e1", "e2", "e4", "h"]],
    ],
  );
  assert.deepEqual(
    project(snapshot, true)
      .edges.filter((edge) => edge.handoff)
      .map((edge) => edge.id),
    ["h"],
  );
  /**
   * Viewer edges with or without handoffs.
   */
  const view = (showHandoffs: boolean) =>
    projectView(snapshot, viewGroups(snapshot, "service"), {
      overview: false,
      expanded: null,
      showFunctions: false,
      hideDisconnected: false,
      showLibraries: true,
      showHandoffs,
    }).edges.map((edge) => `${edge.from}>${edge.to}${edge.handoff ? " handoff" : ""}`);
  assert.ok(!view(false).some((edge) => edge.endsWith("handoff")));
  assert.ok(view(true).includes("event>next handoff"));
  const invalid = fixture();
  invalid.edges[0].relation = "later" as "handoff";
  assert.throws(() => parseSnapshot(invalid), /Invalid edges/);
});

test("snapshot validation rejects dangling references and invalid source locations", () => {
  assert.equal(parseSnapshot(fixture()).schemaVersion, 1);
  const dangling = fixture();
  dangling.edges[0].to = "missing";
  assert.throws(() => parseSnapshot(dangling), /Invalid edges/);
  const outside = fixture();
  outside.nodes[0].file = "../secret.java";
  assert.throws(() => parseSnapshot(outside), /Invalid nodes/);
  const duplicate = fixture();
  duplicate.edges.push({ ...duplicate.edges[0] });
  assert.throws(() => parseSnapshot(duplicate), /Duplicate edge/);
});

test("configuration permits native runtimes and refuses escaping or duplicate scopes", () => {
  assert.equal(
    parseConfig({ projects: [{ root: "app", runtime: "ios", layer: "client" }] }).projects![0]
      .runtime,
    "ios",
  );
  assert.throws(() => parseConfig({ services: [{ root: "../other", name: "bad" }] }), /inside/);
  assert.throws(
    () => parseConfig({ addons: [{ id: "bad", command: "run me", extensions: [".java"] }] }),
    /add-on/,
  );
  assert.throws(
    () =>
      parseConfig({
        services: [
          { root: ".", name: "a" },
          { root: ".", name: "b" },
        ],
      }),
    /Duplicate/,
  );
});

test("inspection reports client processing evidence without a refactoring verdict", () => {
  const snapshot = fixture();
  snapshot.nodes[1].layer = "client";
  snapshot.nodes[1].metrics = { lines: 10, branches: 2, dataTransforms: 3 };
  snapshot.nodes[1].layer = "presentation";
  assert.equal(inspect(snapshot).dataProcessing[0].dataTransforms, 3);
  assert.equal(inspect(snapshot).dataProcessing[0].layer, "presentation");
});

test("inspection ranks unresolved reasons and retains separate occurrence samples", () => {
  const snapshot = fixture();
  snapshot.unresolved = Array.from({ length: 4 }, (_, index) => ({
    from: snapshot.nodes[0].id,
    file: index % 2 ? "other.ts" : "main.ts",
    line: 1,
    column: index + 1,
    expression: "callback",
    reason: "dynamic-call",
  }));
  snapshot.unresolved.push({
    from: snapshot.nodes[0].id,
    file: "main.ts",
    line: 2,
    expression: "request",
    reason: "unmapped-origin",
  });
  const groups = inspect(snapshot).unresolvedByReason;
  assert.equal(groups[0].reason, "dynamic-call");
  assert.equal(groups[0].count, 4);
  assert.equal(groups[0].files, 2);
  assert.deepEqual(
    groups[0].examples.map((item) => item.column),
    [1, 2, 3],
  );
  assert.equal(groups[1].count, 1);
  assert.equal(snapshot.unresolved.length, 5);
});
