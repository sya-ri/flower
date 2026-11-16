import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, project, trace } from "../src/graph.ts";
import { parseSnapshot } from "../src/model.ts";
import { parseConfig } from "../src/workspace.ts";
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
