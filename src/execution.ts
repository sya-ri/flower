import type { ExecutionContext, GraphNode, Snapshot } from "./model.ts";
import type { AnalysisFragment } from "./analysis-types.ts";

/**
 * Apply overlay witnesses to known definitions, rejecting dangling annotations at the protocol boundary.
 */
export function applyNodeContexts(
  nodes: GraphNode[],
  updates: AnalysisFragment["nodeContexts"] = [],
): void {
  if (!Array.isArray(updates)) throw new Error("Invalid node context annotations");
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const update of updates) {
    if (
      !update ||
      typeof update !== "object" ||
      !byId.has(update.nodeId) ||
      !Array.isArray(update.contexts)
    )
      throw new Error("Invalid node context annotation");
    for (const context of update.contexts) addExecutionContext(byId.get(update.nodeId)!, context);
  }
}

/**
 * Keep independent root evidence while avoiding repeated annotations from the same registration.
 */
export function addExecutionContext(node: GraphNode, context: ExecutionContext): void {
  node.executionContexts ??= [];
  if (!node.executionContexts.some((item) => JSON.stringify(item) === JSON.stringify(context)))
    node.executionContexts.push(context);
}

/**
 * Follow only explicit source invocations. Protocol boundaries and registrations never carry a caller's environment.
 * One inferred witness per environment bounds cycles and leaves the full source path in the graph.
 */
export function propagateExecutionContexts(snapshot: Snapshot): void {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, Snapshot["edges"]>();
  for (const edge of snapshot.edges) {
    if (!edge.executes || edge.protocol) continue;
    const edges = outgoing.get(edge.from) ?? [];
    edges.push(edge);
    outgoing.set(edge.from, edges);
  }
  const queue = snapshot.nodes.flatMap((node) =>
    (node.executionContexts ?? []).map((context) => ({ node, name: context.name })),
  );
  const visited = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];
    const key = JSON.stringify([current.node.id, current.name]);
    if (visited.has(key)) continue;
    visited.add(key);
    for (const edge of outgoing.get(current.node.id) ?? []) {
      if (edge.executionContexts && !edge.executionContexts.includes(current.name)) continue;
      const target = nodes.get(edge.to)!;
      if (!(target.executionContexts ?? []).some((context) => context.name === current.name))
        addExecutionContext(target, {
          name: current.name,
          confidence: "inferred",
          evidence: `source-invocation:${edge.id}`,
          file: edge.file,
          line: edge.line,
          column: edge.column,
        });
      queue.push({ node: target, name: current.name });
    }
  }
}
