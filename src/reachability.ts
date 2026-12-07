import { edgeProtocol } from "./graph.ts";
import type { FieldSelection, FieldStep, GraphNode, Snapshot } from "./model.ts";

/**
 * Compact identity of a node in a report.
 */
function summary(node: GraphNode) {
  return { id: node.id, label: node.label, kind: node.kind, file: node.file, line: node.line };
}

/**
 * The fields selected below a path of fields, or undefined when the selections do not select it.
 * A step matches a selected field of its name whose type condition, if any, names the step's type
 * or a supertype of it.
 */
function selectedBelow(
  selections: FieldSelection[],
  path: FieldStep[],
): FieldSelection[] | undefined {
  let current = selections;
  for (const step of path) {
    const matched = current.filter(
      (item) => item.field === step.name && (item.on === undefined || step.types.includes(item.on)),
    );
    if (!matched.length) return undefined;
    current = matched.flatMap((item) => item.selections ?? []);
  }
  return current;
}

/**
 * The nodes that run from the given starting nodes, and the field edges followed on the way.
 * Execution moves on through handoffs too, so a screen another screen opens also runs. A request
 * that names the fields it selects follows the field edges of what resolves it only along those
 * fields.
 */
export function reach(snapshot: Snapshot, from: GraphNode[]) {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, Snapshot["edges"]>();
  for (const edge of snapshot.edges)
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  // Execution moves on through handoffs too, so a screen another screen opens also runs. A node is
  // visited once for each selection it is reached under, and once without one, which follows every
  // edge and so covers the visits under any selection.
  const reached = new Set<string>();
  const visited = new Set<string>();
  const followed = new Set<string>();
  const pending: [string, FieldSelection[] | undefined][] = from.map((node) => [
    node.id,
    undefined,
  ]);
  while (pending.length) {
    const [current, selection] = pending.pop()!;
    const key = selection ? `${current}\u0000${JSON.stringify(selection)}` : current;
    if (visited.has(key) || (selection && visited.has(current))) continue;
    visited.add(key);
    reached.add(current);
    for (const edge of outgoing.get(current) ?? []) {
      if (edge.fieldPaths && selection) {
        for (const path of edge.fieldPaths) {
          const below = selectedBelow(selection, path);
          if (!below) continue;
          followed.add(edge.id);
          pending.push([edge.to, below]);
        }
        continue;
      }
      if (edge.fieldPaths) followed.add(edge.id);
      // A request carries its own selection; one without a selection selects every field.
      pending.push([
        edge.to,
        edge.selection ?? (edgeProtocol(edge, nodes.get(edge.to)!) ? undefined : selection),
      ]);
    }
  }
  return { reached, followed };
}

/**
 * Find what runs from the entry points: screens, module initialization, and routes that configured
 * outside callers request. A route counts as called only when code reached from an entry point
 * requests it, so requests made by functions nothing calls do not count. Functions nothing links
 * to are listed as candidates for unused code.
 *
 * A request that names the fields it selects, such as a GraphQL operation, follows the field edges
 * of what resolves it only along those fields, so a field no reached request selects does not run
 * for it. Field resolvers that do not run, though what resolves a value they serve does, are listed
 * as unselected.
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
  const { reached, followed } = reach(snapshot, [...entries, ...external]);
  // A field resolver is unselected when it does not run, though what resolves a value it serves does.
  const fieldEdges = new Map<string, Snapshot["edges"]>();
  for (const edge of snapshot.edges)
    if (edge.fieldPaths) fieldEdges.set(edge.to, [...(fieldEdges.get(edge.to) ?? []), edge]);
  const unselected = [...fieldEdges]
    .filter(
      ([target, edges]) =>
        !reached.has(target) &&
        edges.some((edge) => reached.has(edge.from)) &&
        !edges.some((edge) => followed.has(edge.id)),
    )
    .map(([target, edges]) => ({
      ...summary(nodes.get(target)!),
      paths: [
        ...new Set(
          edges
            .filter((edge) => reached.has(edge.from))
            .flatMap((edge) =>
              edge.fieldPaths!.map(
                (path) =>
                  `${nodes.get(edge.from)!.label} → ${path.map((step) => step.name).join(".")}`,
              ),
            ),
        ),
      ],
    }))
    .sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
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
  // What the compiler writes, what a library calls through a type it declares, stand-ins for
  // values rather than declarations, members kept for tests to inspect, and private constructors
  // that only keep a class from being instantiated are not candidates.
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
      !node.properties?.runsWithConstruction &&
      !node.properties?.visibleForTesting &&
      !node.properties?.preventsInstances,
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
    fields: { unselected },
  };
}
