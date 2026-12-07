import { edgeProtocol } from "./graph.ts";
import type { GraphNode, Snapshot } from "./model.ts";

/**
 * Compact identity of a node in a report.
 */
function summary(node: GraphNode) {
  return { id: node.id, label: node.label, kind: node.kind, file: node.file, line: node.line };
}

/**
 * Find what runs from the entry points: screens, module initialization, and routes that configured
 * outside callers request. A route counts as called only when code reached from an entry point
 * requests it, so requests made by functions nothing calls do not count. Functions nothing links
 * to are listed as candidates for unused code.
 */
export function reachability(snapshot: Snapshot) {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, Snapshot["edges"]>();
  for (const edge of snapshot.edges)
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  const external = snapshot.nodes.filter(
    (node) => node.kind === "api" && node.properties?.externalCallers !== undefined,
  );
  const entries = snapshot.nodes.filter(
    (node) => node.kind === "screen" || node.kind === "entrypoint",
  );
  // Execution moves on through handoffs too, so a screen another screen opens also runs.
  const reached = new Set<string>();
  const pending = [...entries, ...external].map((node) => node.id);
  while (pending.length) {
    const current = pending.pop()!;
    if (reached.has(current)) continue;
    reached.add(current);
    for (const edge of outgoing.get(current) ?? []) pending.push(edge.to);
  }
  const routes = snapshot.nodes.filter((node) => node.kind === "api" && node.endpoint);
  const requests = new Map<string, Snapshot["edges"]>();
  for (const edge of snapshot.edges) {
    const target = nodes.get(edge.to)!;
    if (target.kind !== "api" || !edgeProtocol(edge, target)) continue;
    requests.set(edge.to, [...(requests.get(edge.to) ?? []), edge]);
  }
  const uncalled = routes
    .filter((route) => !reached.has(route.id))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
    .map((route) => ({
      ...summary(route),
      // Requests from code no entry point reaches, such as an unused client wrapper.
      unreachedRequests: (requests.get(route.id) ?? []).map((edge) => ({
        id: edge.id,
        file: edge.file,
        line: edge.line,
        from: summary(nodes.get(edge.from)!),
      })),
    }));
  // A function nothing else links to: no call, registration, dispatch, or value read reaches it.
  // What the compiler writes, what a library calls through a type it declares, and stand-ins for
  // values rather than declarations are not candidates.
  const linked = new Set(
    snapshot.edges.filter((edge) => edge.from !== edge.to).map((edge) => edge.to),
  );
  const functions = snapshot.nodes.filter(
    (node) =>
      node.kind === "function" &&
      node.runtime !== "library" &&
      !node.properties?.sourceRole &&
      !node.properties?.compilerGenerated &&
      !node.properties?.generatedSource &&
      !node.properties?.libraryOverride &&
      !node.properties?.libraryImplementation &&
      !node.properties?.runsWithConstruction,
  );
  const unreferenced = functions
    .filter((node) => !linked.has(node.id))
    .sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0))
    .map(summary);
  const unreachedRequests = snapshot.edges.filter((edge) => {
    const target = nodes.get(edge.to)!;
    return !reached.has(edge.from) && !!edgeProtocol(edge, target);
  }).length;
  return {
    format: "flower-reachability" as const,
    version: 1 as const,
    revision: snapshot.provenance?.revision,
    entries: {
      screens: entries.filter((node) => node.kind === "screen").length,
      entrypoints: entries.filter((node) => node.kind === "entrypoint").length,
      externalRoutes: external.length,
    },
    reached: reached.size,
    unreached: snapshot.nodes.length - reached.size,
    unreachedRequests,
    routes: {
      total: routes.length,
      called: routes.filter(
        (route) =>
          reached.has(route.id) &&
          (requests.get(route.id) ?? []).some((edge) => reached.has(edge.from)),
      ).length,
      external: external.length,
      uncalled,
    },
    functions: { total: functions.length, unreferenced },
  };
}
