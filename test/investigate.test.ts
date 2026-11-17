import { test } from "node:test";
import assert from "node:assert/strict";
import { investigate } from "../src/index.ts";
import { fixture } from "./helpers.ts";

test("bounded investigation preserves call evidence, target corridors, uncertainty, and opt-in excerpts", () => {
  const snapshot = fixture();
  snapshot.sources = { "src/Main.java": "private-source\nsecond\nthird" };
  const bundle = investigate(snapshot, { seeds: ["event"], target: "store" });
  assert.equal(bundle.targetReached, true);
  assert.ok(!bundle.nodes.some((node) => node.id === "other"));
  assert.ok(bundle.edges.every((edge) => edge.file === "src/Main.java"));
  assert.ok(bundle.paths.find((path) => path.target === "store")!.edgeIds.length > 0);
  assert.ok(!JSON.stringify(bundle).includes("private-source"));
  assert.ok(
    investigate(snapshot, { seeds: ["event"], details: true }).excerpts!.some((excerpt) =>
      excerpt.text.includes("private-source"),
    ),
  );
  const limited = investigate(snapshot, { seeds: ["event"], maxNodes: 2, maxEdges: 1 });
  assert.equal(limited.nodes.length, 2);
  assert.equal(limited.edges.length, 1);
  assert.equal(limited.truncation.truncated, true);
  assert.ok(
    investigate(snapshot, { seeds: ["event"], depth: 0 }).truncation.reasons.includes("depth"),
  );
  snapshot.nodes.push({ ...snapshot.nodes[0], id: "sibling", label: "sibling" });
  snapshot.edges.push({ ...snapshot.edges[0], id: "sibling-edge", to: "sibling" });
  const both = investigate(snapshot, { seeds: ["handler"], direction: "both" });
  assert.ok(!both.nodes.some((node) => node.id === "sibling"));
  assert.throws(() => investigate(snapshot, { seeds: ["missing"] }), /Unknown node/);
  assert.throws(() => investigate(snapshot, { seeds: ["event"], maxNodes: -1 }), /budget/);
});
