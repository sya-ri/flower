import { test } from "node:test";
import assert from "node:assert/strict";
import { httpResolver } from "../addons/http/src/index.ts";
import type { BoundaryRequest } from "../src/analysis-types.ts";
import type { GraphNode } from "../src/model.ts";
import { fixture } from "./helpers.ts";

test("relative HTTP URLs prefer caller-owned routes while explicit scopes and ambiguity remain intact", () => {
  const snapshot = fixture();
  snapshot.services.push({
    ...snapshot.services[0],
    id: "upstream",
    name: "upstream",
    addresses: { http: ["https://upstream.example"] },
  });
  const local: GraphNode = {
    ...snapshot.nodes[0],
    id: "local",
    kind: "api",
    endpoint: { protocol: "http", method: "GET", path: "/shared" },
  };
  const remote: GraphNode = { ...local, id: "remote", serviceId: "upstream" };
  snapshot.nodes.push(local, remote);
  const request: BoundaryRequest = {
    from: snapshot.nodes[0].id,
    file: "client.ts",
    line: 1,
    protocol: "http",
    method: "GET",
    address: "/shared",
    serviceId: snapshot.services[0].id,
    evidence: "test",
  };
  assert.deepEqual(httpResolver.resolve(request, snapshot).targets, ["local"]);
  assert.deepEqual(
    httpResolver.resolve({ ...request, targetServiceId: "upstream" }, snapshot).targets,
    ["remote"],
  );
  assert.deepEqual(
    httpResolver.resolve({ ...request, candidateTargetIds: ["remote"] }, snapshot).targets,
    ["remote"],
  );
  assert.deepEqual(
    httpResolver.resolve({ ...request, candidateTargetIds: [] }, snapshot).targets,
    [],
  );
  assert.deepEqual(
    httpResolver.resolve({ ...request, address: "https://upstream.example/shared" }, snapshot)
      .targets,
    ["remote"],
  );
  assert.equal(
    httpResolver.resolve({ ...request, address: "https://unmapped.example/shared" }, snapshot)
      .reason,
    "unmapped-origin",
  );
  snapshot.nodes.push({ ...local, id: "duplicate" });
  const ambiguous = httpResolver.resolve(request, snapshot);
  assert.deepEqual(ambiguous.targets, []);
  assert.equal(ambiguous.reason, "ambiguous-endpoint:local,duplicate");
});
