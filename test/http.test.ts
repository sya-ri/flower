import { test } from "node:test";
import assert from "node:assert/strict";
import { createHttpResolver, httpResolver } from "../addons/http/src/index.ts";
import type { BoundaryRequest } from "../src/analysis-types.ts";
import type { GraphNode } from "../src/model.ts";
import { boundaryGroups, inspect } from "../src/graph.ts";
import { linkRequests } from "../src/link.ts";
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
  assert.ok(ambiguous.applicationEvidence);
});

test("rewritten HTTP requests reach a literal route before a parameter in the same segment", () => {
  const snapshot = fixture();
  /** A GET route registered in the fixture service. */
  const route = (id: string, path: string): GraphNode => ({
    ...snapshot.nodes[0],
    id,
    kind: "api",
    endpoint: { protocol: "http", method: "GET", path },
  });
  snapshot.nodes.push(
    route("detail", "/:tenant/items/:id"),
    route("archived", "/:tenant/items/archived"),
    route("tenant-archived", "/acme/items/:id"),
  );
  const resolver = createHttpResolver(
    [],
    [],
    [{ from: "/api/{rest*}", to: "/{rest*}", service: "plugin" }],
  );
  const request: BoundaryRequest = {
    from: snapshot.nodes[0].id,
    file: "client.ts",
    line: 1,
    protocol: "http",
    method: "GET",
    address: "/api/{param}/items/archived",
    serviceId: snapshot.services[0].id,
    evidence: "test",
  };
  const archived = resolver.resolve(request, snapshot);
  assert.deepEqual(archived.targets, ["archived"]);
  assert.match(archived.evidence!, /more specific/);
  assert.deepEqual(
    resolver.resolve({ ...request, address: "/api/{param}/items/42" }, snapshot).targets,
    ["detail"],
  );
  // Neither of two routes literal in different segments covers the other.
  assert.match(
    resolver.resolve({ ...request, address: "/api/acme/items/archived" }, snapshot).reason!,
    /^ambiguous-endpoint:/,
  );
});

test("HTTP alias registrations with one captured handler select the literal route", () => {
  const snapshot = fixture();
  const route: GraphNode = {
    ...snapshot.nodes[0],
    kind: "api",
    id: "root-route",
    endpoint: { protocol: "http", method: "POST", path: "/entries" },
    properties: { httpHandlerId: snapshot.nodes[0].id },
  };
  snapshot.nodes.push(route, {
    ...route,
    id: "slash-route",
    endpoint: { ...route.endpoint!, path: "/entries/" },
  });
  const request: BoundaryRequest = {
    from: snapshot.nodes[0].id,
    protocol: "http",
    method: "POST",
    address: "/entries/",
    serviceId: route.serviceId,
    file: "main.ts",
    line: 1,
    evidence: "test",
  };
  assert.deepEqual(httpResolver.resolve(request, snapshot).targets, ["slash-route"]);
  snapshot.nodes.at(-1)!.properties = { httpHandlerId: "some-other-handler" };
  assert.ok(httpResolver.resolve(request, snapshot).applicationEvidence);
  const scoped = createHttpResolver([], ["/entries"]);
  assert.ok(
    scoped.resolve({ ...request, address: "/entries/missing" }, snapshot).applicationEvidence,
  );
  assert.equal(
    scoped.resolve({ ...request, address: "/entries-new" }, snapshot).applicationEvidence,
    undefined,
  );
});

test("missing API definitions require a known application and a comparable method and path", () => {
  const snapshot = fixture();
  const base = snapshot.nodes[0];
  snapshot.services[0].addresses = { http: ["https://app.example/gateway"] };
  snapshot.nodes.push({
    ...base,
    id: "parameterized",
    kind: "api",
    endpoint: { protocol: "http", method: "GET", path: "/items/{id}" },
  });
  const request: BoundaryRequest = {
    from: base.id,
    file: "main.ts",
    line: 1,
    protocol: "http",
    method: "GET",
    address: "/api/jobs/{param}/status",
    serviceId: base.serviceId,
    evidence: "test",
  };
  linkRequests(
    snapshot,
    [
      request,
      { ...request, line: 2, address: "https://app.example/gateway/missing" },
      { ...request, line: 3, address: "https://elsewhere.example/api/missing" },
      { ...request, line: 4, address: "/api/{dynamic}" },
      { ...request, line: 5, method: "UNKNOWN" },
      { ...request, line: 6, address: "/items/42", targetServiceId: base.serviceId },
      { ...request, line: 7, address: "/outside" },
      { ...request, line: 8, targetServiceId: "unknown" },
    ],
    [createHttpResolver([], ["/api"])],
  );

  const groups = boundaryGroups(snapshot);
  assert.deepEqual(
    groups["missing-api-definition"].map((item) => item.line),
    [1, 2],
  );
  assert.match(
    groups["missing-api-definition"][0].evidence,
    /owns the \/api route prefix.*GET \/api\/jobs\/\{param\}\/status/,
  );
  assert.match(
    groups["missing-api-definition"][1].evidence,
    /configured application service address.*GET \/gateway\/missing or \/missing/,
  );
  assert.deepEqual(
    groups["application-unresolved"].map((item) => item.line),
    [6],
  );
  assert.deepEqual(
    groups.unclassified.map((item) => item.line),
    [3, 4, 5, 7, 8],
  );
  assert.equal(inspect(snapshot).callClassification["missing-api-definition"], 2);
  assert.equal(snapshot.unresolved.length, 8);
  const ready = snapshot.nodes.filter((node) => node.properties?.missingApiDefinition);
  assert.deepEqual(
    ready.map((node) => node.line),
    [2],
  );
  assert.equal(ready[0].kind, "boundary");
});
