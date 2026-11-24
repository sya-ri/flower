import { handoffEdge, type GraphNode, type InvocationCondition, type Snapshot } from "./model.ts";
import { adjacency, edgeProtocol } from "./graph.ts";

/**
 * Select guarded calls by the text their guards test, such as a flag key or a predicate name.
 */
export interface ConditionOptions {
  /**
   * Text the guard's expression or one of its references contains.
   */
  condition: string;

  /**
   * Workspace-relative file or directory prefix for the guarded calls.
   */
  path?: string;

  /**
   * Skip this many guards in the ordered result.
   */
  offset?: number;

  /**
   * Return at most this many guards.
   */
  limit?: number;
}

/**
 * Most destinations listed per kind; the counts include the rest.
 */
const listed = 20;

/**
 * A guard mentions the text in its tested expression, in a value it reads, or in a value that
 * value was computed from.
 */
export function mentions(guard: InvocationCondition, text: string): boolean {
  return (
    !!guard.expression?.includes(text) ||
    !!guard.references?.some((reference) => reference.includes(text)) ||
    !!guard.sources?.some((source) => source.includes(text))
  );
}

/**
 * Compact identity of a node in a report.
 */
function summary(node: GraphNode) {
  return { id: node.id, label: node.label, kind: node.kind, file: node.file, line: node.line };
}

/**
 * List the calls, navigations, and requests each matching guard's branch makes, whatever they
 * reach, with the entry points, screens, boundary operations, and stores their dependencies reach.
 */
export function conditions(snapshot: Snapshot, options: ConditionOptions) {
  const { condition, limit = 20, offset = 0 } = options;
  if (!condition.trim()) throw new Error("Condition text must be nonempty");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Condition limit must be an integer between 1 and 100");
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Condition offset must be a nonnegative integer");
  const prefix = options.path?.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const groups = new Map<
    string,
    {
      /** Guard and branch the calls run under. */
      guard: InvocationCondition;
      /** Guarded edges in source order. */
      edges: Snapshot["edges"];
    }
  >();
  for (const edge of snapshot.edges) {
    if (prefix && edge.file !== prefix && !edge.file.startsWith(prefix + "/")) continue;
    for (const guard of edge.invocation?.conditions ?? []) {
      if (!mentions(guard, condition)) continue;
      const key = JSON.stringify([guard.file, guard.line, guard.column, guard.branch]);
      const group = groups.get(key) ?? { guard, edges: [] };
      group.edges.push(edge);
      groups.set(key, group);
    }
  }
  const down = adjacency(snapshot, "down");
  const ordered = [...groups.values()].sort(
    (a, b) =>
      a.guard.file.localeCompare(b.guard.file) ||
      a.guard.line - b.guard.line ||
      (a.guard.column ?? 0) - (b.guard.column ?? 0) ||
      a.guard.branch.localeCompare(b.guard.branch),
  );
  const guards = ordered.slice(offset, offset + limit).map(({ guard, edges }) => {
    const reached = {
      apis: new Map<string, GraphNode>(),
      screens: new Map<string, GraphNode>(),
      operations: new Map<string, GraphNode>(),
      stores: new Map<string, GraphNode>(),
    };
    /**
     * File a reached node under the kind of destination it is.
     */
    const record = (node: GraphNode, protocol?: string) => {
      if (node.kind === "api") reached.apis.set(node.id, node);
      else if (node.kind === "screen") reached.screens.set(node.id, node);
      else if (node.kind === "store") reached.stores.set(node.id, node);
      else if (protocol && (node.kind === "boundary" || node.kind === "external"))
        reached.operations.set(node.id, node);
    };
    const visited = new Set<string>();
    const pending: string[] = [];
    for (const edge of edges) {
      const target = nodes.get(edge.to)!;
      record(target, edgeProtocol(edge, target));
      // A navigation hands execution over to its screen without depending on it.
      if (!handoffEdge(edge)) pending.push(edge.to);
    }
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const edge of down.get(current) ?? []) {
        const target = nodes.get(edge.to)!;
        record(target, edgeProtocol(edge, target));
        pending.push(edge.to);
      }
    }
    /**
     * A bounded, ordered list of one kind of destination.
     */
    const list = (items: Map<string, GraphNode>) =>
      [...items.values()]
        .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
        .slice(0, listed)
        .map(summary);
    const services = new Set(
      [...reached.apis.values(), ...reached.operations.values(), ...reached.stores.values()].map(
        (node) => node.serviceId,
      ),
    );
    return {
      ...guard,
      calls: edges
        .sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0))
        .map((edge) => ({
          id: edge.id,
          file: edge.file,
          line: edge.line,
          column: edge.column,
          kind: edge.kind,
          ...(edge.relation ? { relation: edge.relation } : {}),
          from: summary(nodes.get(edge.from)!),
          target: summary(nodes.get(edge.to)!),
        })),
      reaches: {
        counts: {
          apis: reached.apis.size,
          screens: reached.screens.size,
          operations: reached.operations.size,
          stores: reached.stores.size,
        },
        apis: list(reached.apis),
        screens: list(reached.screens),
        operations: list(reached.operations),
        stores: list(reached.stores),
        services: [...services].sort(),
      },
    };
  });
  return {
    format: "flower-conditions" as const,
    version: 1 as const,
    selection: { condition, path: prefix, offset, limit },
    revision: snapshot.provenance?.revision,
    total: ordered.length,
    nextOffset: offset + guards.length < ordered.length ? offset + guards.length : undefined,
    guards,
  };
}
