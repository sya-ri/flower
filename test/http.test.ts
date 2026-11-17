import { test } from "node:test";
import assert from "node:assert/strict";
import { httpResolver } from "../addons/http/src/index.ts";
import type { BoundaryRequest } from "../src/analysis-types.ts";
import type { GraphNode } from "../src/model.ts";
import { fixture } from "./helpers.ts";

test("declared resource origins resolve to storage without reclassifying them as application workers", () => {
  const snapshot = fixture();
  const store: GraphNode = {
    ...snapshot.nodes[0],
    id: "assets",
    kind: "store",
    properties: { httpOrigin: "https://assets.example", objectExistenceKnown: false },
  };
  snapshot.nodes.push(store);
  const request: BoundaryRequest = {
    from: snapshot.nodes[0].id,
    protocol: "http",
    method: "GET",
    address: "https://assets.example/image.webp",
    serviceId: snapshot.services[0].id,
    file: "main.ts",
    line: 1,
    evidence: "test",
  };
  assert.deepEqual(httpResolver.resolve(request, snapshot).targets, ["assets"]);
  assert.deepEqual(
    httpResolver.resolve({ ...request, candidateTargetIds: [] }, snapshot).targets,
    [],
  );
  assert.equal(
    httpResolver.resolve({ ...request, address: "https://unknown.example/image.webp" }, snapshot)
      .reason,
    "unmapped-origin",
  );
});

test("configured service dispatchers identify the receiver without claiming an exact endpoint", () => {
  const snapshot = fixture();
  snapshot.services[0].addresses = { http: ["https://app.example"] };
  const dispatcher: GraphNode = {
    ...snapshot.nodes[0],
    id: "dispatch",
    kind: "api",
    endpoint: { protocol: "http", method: "ANY", path: "*" },
    properties: { httpDispatchBoundary: true, endpointSelectionKnown: false },
  };
  const route: GraphNode = {
    ...dispatcher,
    id: "route",
    endpoint: { protocol: "http", method: "GET", path: "/known" },
    properties: {},
  };
  snapshot.nodes.push(dispatcher, route);
  const request: BoundaryRequest = {
    from: snapshot.nodes[0].id,
    protocol: "http",
    method: "GET",
    address: "https://app.example/known",
    serviceId: snapshot.services[0].id,
    file: "main.ts",
    line: 1,
    evidence: "test",
  };
  assert.deepEqual(httpResolver.resolve(request, snapshot).targets, ["route"]);
  assert.deepEqual(
    httpResolver.resolve({ ...request, address: "https://app.example/{param}" }, snapshot).targets,
    ["dispatch"],
  );
  assert.deepEqual(httpResolver.resolve({ ...request, address: "/{param}" }, snapshot).targets, [
    "dispatch",
  ]);
  assert.deepEqual(
    httpResolver.resolve({ ...request, address: "{dynamic}" }, snapshot).targets,
    [],
  );
  assert.deepEqual(
    httpResolver.resolve(
      { ...request, address: "https://app.example/{param}", candidateTargetIds: ["route"] },
      snapshot,
    ).targets,
    [],
  );
  assert.equal(
    httpResolver.resolve({ ...request, address: "https://other.example/path" }, snapshot).reason,
    "unmapped-origin",
  );
});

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
