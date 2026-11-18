import type { GraphEdge, Snapshot } from "./model.ts";
import { adjacency, unresolvedInScope } from "./graph.ts";

/**
 * Bounded source evidence for one investigation, independent of visualization and architecture recommendations.
 */
export interface InvestigationOptions {
  /**
   * Exact graph identities keep ambiguous labels from silently selecting the wrong symbol.
   */
  seeds: string[];

  /**
   * Optionally restrict traversal to directed paths between the seeds and this destination.
   */
  target?: string;

  /**
   * Traverse each direction independently so callers do not pull in sibling dependencies.
   */
  direction?: "up" | "down" | "both";

  /**
   * Maximum number of source relationships followed from a seed.
   */
  depth?: number;

  /**
   * Hard node budget, including seeds, with explicit truncation metadata.
   */
  maxNodes?: number;

  /**
   * Hard relationship budget; paths remain source-backed even when the output is truncated.
   */
  maxEdges?: number;

  /**
   * Include bounded excerpts only from source bodies already captured with explicit details.
   */
  details?: boolean;
}

/**
 * Reject invalid or excessive budgets instead of accidentally generating a whole-project response.
 */
function budget(value: number | undefined, fallback: number, limit: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 0 || result > limit)
    throw new Error(`Investigation budget must be between 0 and ${limit}`);
  return result;
}

/**
 * Select source paths with deterministic bounds; inference and uncaptured implementations remain explicit.
 */
export function investigate(snapshot: Snapshot, options: InvestigationOptions) {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const seeds = [...new Set(options.seeds)].sort();
  if (!seeds.length) throw new Error("Investigation requires at least one seed");
  for (const id of [...seeds, ...(options.target ? [options.target] : [])])
    if (!byId.has(id)) throw new Error(`Unknown node: ${id}`);
  const depth = budget(options.depth, 4, 100);
  const maxNodes = budget(options.maxNodes, 80, 1000);
  const maxEdges = budget(options.maxEdges, 160, 4000);
  if (seeds.length > maxNodes) throw new Error("Node budget is smaller than the seed count");
  const direction = options.direction ?? "down";
  if (!["up", "down", "both"].includes(direction))
    throw new Error("Invalid investigation direction");
  if (options.target && direction === "both")
    throw new Error("A target requires one traversal direction");
  const chosen = new Set(seeds),
    selected = new Map<string, GraphEdge>();
  const parents = new Map<string, GraphEdge>();
  const reasons = new Set<string>();
  for (const side of direction === "both" ? (["up", "down"] as const) : [direction]) {
    const links = adjacency(snapshot, side);
    let corridor: Set<string> | undefined;
    if (options.target) {
      const reverse = adjacency(snapshot, side === "up" ? "down" : "up");
      corridor = new Set([options.target]);
      const pending = [options.target];
      for (let index = 0; index < pending.length; index++)
        for (const edge of reverse.get(pending[index]) ?? []) {
          const next = side === "up" ? edge.to : edge.from;
          if (!corridor.has(next)) {
            corridor.add(next);
            pending.push(next);
          }
        }
    }
    const visited = new Set(seeds);
    const pending = seeds.map((id) => ({ id, distance: 0 }));
    for (let index = 0; index < pending.length; index++) {
      const { id, distance } = pending[index];
      for (const edge of [...(links.get(id) ?? [])].sort((a, b) => a.id.localeCompare(b.id))) {
        const next = side === "up" ? edge.from : edge.to;
        if (corridor && !corridor.has(next)) continue;
        if (distance === depth) {
          if (!selected.has(edge.id)) reasons.add("depth");
          continue;
        }
        if (!selected.has(edge.id) && selected.size >= maxEdges) {
          reasons.add("edges");
          continue;
        }
        if (!chosen.has(next) && chosen.size >= maxNodes) {
          reasons.add("nodes");
          continue;
        }
        chosen.add(next);
        selected.set(edge.id, edge);
        if (!visited.has(next)) {
          visited.add(next);
          pending.push({ id: next, distance: distance + 1 });
          if (!parents.has(next)) parents.set(next, edge);
        }
      }
    }
  }
  const nodes = snapshot.nodes
    .filter((node) => chosen.has(node.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const edges = [...selected.values()].sort((a, b) => a.id.localeCompare(b.id));
  const files = new Set([...nodes, ...edges].map((item) => item.file));
  const unresolved = snapshot.unresolved.filter((item) => unresolvedInScope(item, chosen));
  const diagnostics = snapshot.diagnostics.filter((item) => !item.file || files.has(item.file));
  const endpoints = nodes.filter(
    (node) => node.id === options.target || ["store", "external", "boundary"].includes(node.kind),
  );
  const paths = endpoints.slice(0, 12).map((node) => {
    const path: string[] = [],
      seen = new Set<string>();
    let current = node.id;
    while (parents.has(current) && !seen.has(current)) {
      seen.add(current);
      const edge = parents.get(current)!;
      path.push(edge.id);
      current = direction === "up" ? edge.to : edge.from;
    }
    return { target: node.id, edgeIds: path.reverse() };
  });
  const captured = snapshot.provenance;
  return {
    format: "flower-investigation" as const,
    version: 1 as const,
    selection: { seeds, target: options.target, direction, depth, maxNodes, maxEdges },
    truncation: {
      truncated:
        reasons.size > 0 ||
        unresolved.length > 25 ||
        diagnostics.length > 20 ||
        endpoints.length > 12,
      reasons: [...reasons].sort(),
      unresolvedOmitted: Math.max(0, unresolved.length - 25),
      diagnosticsOmitted: Math.max(0, diagnostics.length - 20),
      pathsOmitted: Math.max(0, endpoints.length - 12),
    },
    targetReached: options.target ? chosen.has(options.target) : undefined,
    provenance: captured
      ? {
          generator: captured.generator,
          capturedAt: captured.capturedAt,
          revision: captured.revision,
          dirty: captured.dirty,
          configurationSha256: captured.configurationSha256,
          analyzers: captured.analyzers,
          inputs: captured.inputs.filter((input) => files.has(input.file)),
          inputCount: captured.inputs.length,
          freshness: "not-checked",
        }
      : undefined,
    projects: snapshot.projects.filter((project) =>
      nodes.some((node) => node.projectId === project.id),
    ),
    services: snapshot.services.filter((service) =>
      nodes.some((node) => node.serviceId === service.id),
    ),
    nodes,
    edges,
    paths,
    unresolved: unresolved.slice(0, 25),
    diagnostics: diagnostics.slice(0, 20),
    uncertainty: {
      inferredEdgeIds: edges
        .filter((edge) => edge.confidence !== "resolved")
        .map((edge) => edge.id),
      unknownExecutionNodeIds: nodes
        .filter((node) => !node.executionContexts?.length && node.kind !== "store")
        .map((node) => node.id),
      uncapturedImplementationNodeIds: nodes
        .filter(
          (node) => node.properties?.implementationCaptured === false || node.kind === "boundary",
        )
        .map((node) => node.id),
    },
    ...(options.details
      ? {
          excerpts: nodes
            .filter((node) => snapshot.sources?.[node.file] !== undefined)
            .map((node) => ({
              nodeId: node.id,
              file: node.file,
              line: node.line,
              text: snapshot
                .sources![node.file].split(/\r?\n/)
                .slice(node.line - 1, Math.min(node.endLine ?? node.line + 19, node.line + 19))
                .join("\n")
                .slice(0, 1200),
            })),
          sourceBodiesAvailable: !!snapshot.sources,
        }
      : {}),
  };
}
