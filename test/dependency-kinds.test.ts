import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers.ts";
import { inspect } from "../src/graph.ts";

test("inspection separates source references from protocol calls across deployed services", () => {
  const snapshot = fixture();
  snapshot.projects.push(
    { id: "library", name: "components", root: "components" },
    { id: "remote", name: "remote", root: "remote" },
  );
  snapshot.services.push(
    {
      id: "lib",
      projectId: "library",
      name: "components",
      root: "components",
      addresses: {},
      bindings: [],
    },
    {
      id: "remote",
      projectId: "remote",
      name: "remote",
      root: "remote",
      addresses: {},
      bindings: [],
    },
  );
  snapshot.nodes.push(
    { ...snapshot.nodes[1], id: "component", projectId: "library", serviceId: "lib" },
    {
      ...snapshot.nodes[1],
      id: "remote-api",
      kind: "api",
      projectId: "remote",
      serviceId: "remote",
      endpoint: { protocol: "message", method: "publish", path: "events" },
    },
  );
  snapshot.edges.push(
    { ...snapshot.edges[0], id: "component-reference", to: "component", kind: "reference" },
    { ...snapshot.edges[0], id: "remote-call", to: "remote-api", kind: "message" },
    { ...snapshot.edges[0], id: "remote-reference", to: "remote-api", kind: "reference" },
  );
  const result = inspect(snapshot);
  assert.deepEqual(
    result.serviceDependencies.map((row) => ({ from: row.from, to: row.to, calls: row.calls })),
    [{ from: "s", to: "remote", calls: 1 }],
  );
  assert.equal(result.codeDependencies.find((row) => row.to === "remote")?.references, 1);
  assert.equal(result.codeDependencies.find((row) => row.to === "library")?.references, 1);
});

test("an external system that several projects call adds no dependency between them", () => {
  const snapshot = fixture();
  snapshot.projects.push({ id: "other", name: "other", root: "other" });
  snapshot.nodes.push({
    ...snapshot.nodes[1],
    id: "external:storage",
    kind: "external",
    label: "storage",
    // The analyzer records the project of the first caller it saw on the shared node.
    projectId: "other",
  });
  snapshot.edges.push({
    ...snapshot.edges[0],
    id: "storage-call",
    to: "external:storage",
    kind: "put",
  });
  assert.equal(
    inspect(snapshot).codeDependencies.find((row) => row.to === "other"),
    undefined,
  );
});
