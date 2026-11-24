import {
  handoffEdge,
  type GraphEdge,
  type GraphNode,
  type InvocationCondition,
  type Snapshot,
  type SourceLocation,
} from "./model.ts";
import { adjacency, edgeProtocol } from "./graph.ts";
import { mentions } from "./conditions.ts";

/**
 * Narrow the evidence before choosing a node for detailed investigation.
 */
export interface ExploreOptions {
  /**
   * Workspace-relative file or directory prefix for callers.
   */
  path?: string;

  /**
   * Filter by a captured lexical branch label, such as loop, then, or catch.
   */
  branch?: string;

  /**
   * Filter by a guard whose tested expression mentions this text, such as a flag key or a
   * predicate name.
   */
  condition?: string;

  /**
   * Filter by a captured invocation result-handling label, such as returned or awaited.
   */
  completion?: string;

  /**
   * Shorthand for selecting the loop branch.
   */
  inLoop?: boolean;

  /**
   * Shorthand for selecting awaited result handling.
   */
  awaited?: boolean;

  /**
   * Skip this many groups in the ordered result.
   */
  offset?: number;

  /**
   * Return at most this many groups.
   */
  limit?: number;
}

/**
 * Source order makes it easy to locate calls within the same lexical region.
 */
function compareLocation(a: SourceLocation, b: SourceLocation): number {
  return a.file.localeCompare(b.file) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0);
}

/**
 * Keep independent source occurrences distinct, including multiple expressions on one line.
 */
function occurrence(location: SourceLocation): string {
  return JSON.stringify([location.file, location.line, location.column ?? 1]);
}

/**
 * Count alternative destinations and effects at the same expression as one call site.
 */
function callSite(edge: GraphEdge): string {
  return JSON.stringify([occurrence(edge), edge.endLine, edge.endColumn]);
}

/**
 * A containing definition supplies nearby timing evidence, even when a nested callback owns the call.
 * Source containment does not establish that a deadline governs the nested work.
 */
function containsDefinition(outer: GraphNode, inner: GraphNode): boolean {
  if (outer.file !== inner.file || outer.endLine === undefined || inner.endLine === undefined)
    return false;
  const startsBefore = compareLocation(outer, inner) <= 0;
  const endsAfter =
    outer.endLine > inner.endLine ||
    (outer.endLine === inner.endLine &&
      outer.endColumn !== undefined &&
      inner.endColumn !== undefined &&
      outer.endColumn >= inner.endColumn);
  const sameSpan =
    compareLocation(outer, inner) === 0 &&
    outer.endLine === inner.endLine &&
    outer.endColumn === inner.endColumn;
  return startsBefore && endsAfter && !sameSpan;
}

/**
 * Recognize add-on supplied boundary evidence and follow only explicit source calls between owners.
 * A reverse breadth-first walk stores one shortest witness per caller, so shared helpers and cycles
 * do not multiply the number of paths.
 */
function boundaryPaths(snapshot: Snapshot, nodes: ReadonlyMap<string, GraphNode>) {
  const edges = snapshot.edges
    .filter((edge) => !handoffEdge(edge))
    .sort((a, b) => compareLocation(a, b) || a.id.localeCompare(b.id));
  const boundaries = new Set<string>();
  const shortest = new Map<string, GraphEdge[]>();
  const queue: string[] = [];
  for (const edge of edges) {
    const target = nodes.get(edge.to)!;
    if (target.kind !== "store" && !edgeProtocol(edge, target)) continue;
    boundaries.add(edge.id);
    if (shortest.has(edge.from)) continue;
    shortest.set(edge.from, [edge]);
    queue.push(edge.from);
  }
  const incoming = adjacency({ edges }, "up");
  for (const caller of queue) {
    const path = shortest.get(caller)!;
    if (path.length >= 3) continue;
    for (const edge of incoming.get(caller) ?? []) {
      if (!edge.executes || boundaries.has(edge.id) || shortest.has(edge.from)) continue;
      shortest.set(edge.from, [edge, ...path]);
      queue.push(edge.from);
    }
  }
  return { edges, boundaries, shortest };
}

/**
 * Keep timing facts with their definition and optional supplying call, without assigning them to a request.
 */
function timingFact(node: GraphNode) {
  const properties = node.properties!;
  const suppliedAt =
    typeof properties.suppliedFile === "string" && typeof properties.suppliedLine === "number"
      ? {
          file: properties.suppliedFile,
          line: properties.suppliedLine,
          column:
            typeof properties.suppliedColumn === "number" ? properties.suppliedColumn : undefined,
        }
      : undefined;
  return {
    id: node.id,
    kind: typeof properties.timingKind === "string" ? properties.timingKind : node.label,
    file: node.file,
    line: node.line,
    column: node.column,
    durationMs: typeof properties.durationMs === "number" ? properties.durationMs : undefined,
    ownerId: typeof properties.callOwnerId === "string" ? properties.callOwnerId : undefined,
    suppliedAt,
  };
}

/**
 * Relate a timer to a location without implying that it limits a specific operation.
 */
type RelatedTiming = ReturnType<typeof timingFact> & {
  /**
   * Identify a shared caller, a containing definition, or a caller-supplied value.
   */
  relation: "caller" | "enclosing" | "supplied";
};

/**
 * Find compact review leads ranked by the number of distinct source call sites.
 */
export function explore(snapshot: Snapshot, options: ExploreOptions = {}) {
  const { path, inLoop, awaited, limit = 20, offset = 0 } = options;
  const branch = options.branch ?? (inLoop ? "loop" : undefined);
  const completion = options.completion ?? (awaited ? "awaited" : undefined);
  if (branch !== undefined && (!branch.trim() || (inLoop && branch !== "loop")))
    throw new Error("Explore branch must be nonempty and agree with inLoop");
  if (completion !== undefined && (!completion.trim() || (awaited && completion !== "awaited")))
    throw new Error("Explore completion must be nonempty and agree with awaited");
  const { condition } = options;
  if (condition !== undefined && !condition.trim())
    throw new Error("Explore condition must be nonempty");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Explore limit must be an integer between 1 and 100");
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Explore offset must be a nonnegative integer");
  const normalizedPath = path?.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (
    path !== undefined &&
    (!normalizedPath ||
      normalizedPath.startsWith("/") ||
      /^[A-Za-z]:/.test(normalizedPath) ||
      normalizedPath.split("/").includes(".."))
  )
    throw new Error("Explore path must be a workspace-relative file or directory");
  const prefix = normalizedPath === "." ? undefined : normalizedPath;

  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const { edges, boundaries, shortest } = boundaryPaths(snapshot, nodes);
  const timingsByOwner = new Map<string, ReturnType<typeof timingFact>[]>();
  const timingsByCall = new Map<string, ReturnType<typeof timingFact>[]>();
  const timedOwnersByFile = new Map<string, Set<string>>();
  for (const node of snapshot.nodes) {
    if (node.properties?.valueType !== "timing") continue;
    const fact = timingFact(node);
    if (fact.suppliedAt) {
      const key = occurrence(fact.suppliedAt);
      const facts = timingsByCall.get(key) ?? [];
      facts.push(fact);
      timingsByCall.set(key, facts);
    } else if (fact.ownerId) {
      const facts = timingsByOwner.get(fact.ownerId) ?? [];
      facts.push(fact);
      timingsByOwner.set(fact.ownerId, facts);
      const owner = nodes.get(fact.ownerId);
      if (!owner) continue;
      const owners = timedOwnersByFile.get(owner.file) ?? new Set<string>();
      owners.add(owner.id);
      timedOwnersByFile.set(owner.file, owners);
    }
  }

  const groups = new Map<
    string,
    {
      /**
       * Actual owner of the selected call sites, suitable as an investigation seed.
       */
      caller: GraphNode;
      /**
       * Innermost matching branch, or the innermost loop when no branch is selected.
       */
      region?: InvocationCondition;
      /**
       * Each path starts at this owner and ends at one captured communication or storage occurrence.
       */
      paths: GraphEdge[][];
    }
  >();
  for (const edge of edges) {
    const continuation = edge.executes ? shortest.get(edge.to) : undefined;
    const path = boundaries.has(edge.id)
      ? [edge]
      : continuation && !continuation.some((step) => step.from === edge.from)
        ? [edge, ...continuation]
        : undefined;
    if (!path) continue;
    if (prefix && edge.file !== prefix && !edge.file.startsWith(prefix + "/")) continue;
    if (completion !== undefined && edge.invocation?.completion !== completion) continue;
    const region = edge.invocation?.conditions.findLast(
      (item) =>
        (branch !== undefined
          ? item.branch === branch
          : condition !== undefined || item.branch === "loop") &&
        (condition === undefined || mentions(item, condition)),
    );
    if ((branch !== undefined || condition !== undefined) && !region) continue;
    const key = JSON.stringify([edge.from, region && occurrence(region)]);
    const group = groups.get(key) ?? { caller: nodes.get(edge.from)!, region, paths: [] };
    group.paths.push(path);
    groups.set(key, group);
  }

  const ranked = [...groups.values()]
    .map((group) => {
      const sites = new Set<string>();
      const sitesByCompletion = new Map<string, Set<string>>();
      for (const [edge] of group.paths) {
        const site = callSite(edge);
        sites.add(site);
        const completion = edge.invocation?.completion;
        if (completion === undefined) continue;
        const matching = sitesByCompletion.get(completion) ?? new Set<string>();
        matching.add(site);
        sitesByCompletion.set(completion, matching);
      }
      const completions = Object.fromEntries(
        [...sitesByCompletion].map(([kind, matching]) => [kind, matching.size]),
      );
      return { ...group, completions, callSites: sites.size };
    })
    .sort(
      (a, b) =>
        b.callSites - a.callSites ||
        compareLocation(a.region ?? a.caller, b.region ?? b.caller) ||
        a.caller.id.localeCompare(b.caller.id),
    );

  const leads = ranked
    .slice(offset, offset + limit)
    .map(({ caller, region, paths, completions, callSites }) => {
      const selected = paths.slice(0, 8);
      const timings = new Map<string, RelatedTiming>();
      for (const fact of timingsByOwner.get(caller.id) ?? [])
        timings.set(fact.id, { ...fact, relation: "caller" });
      for (const ownerId of timedOwnersByFile.get(caller.file) ?? []) {
        if (ownerId === caller.id || !containsDefinition(nodes.get(ownerId)!, caller)) continue;
        for (const fact of timingsByOwner.get(ownerId) ?? [])
          timings.set(fact.id, { ...fact, relation: "enclosing" });
      }
      for (const path of selected) {
        for (const edge of path) {
          for (const fact of timingsByCall.get(occurrence(edge)) ?? [])
            timings.set(fact.id, { ...fact, relation: "supplied" });
        }
      }
      return {
        seed: caller.id,
        label: caller.label,
        file: caller.file,
        line: caller.line,
        column: caller.column,
        region,
        loop: region?.branch === "loop" ? region : undefined,
        completions,
        awaitedCalls: completions.awaited ?? 0,
        callSites,
        calls: selected.map((path) => {
          const target = nodes.get(path.at(-1)!.to)!;
          return { target: { id: target.id, label: target.label, kind: target.kind }, path };
        }),
        omittedPaths: paths.length - selected.length,
        timings: [...timings.values()]
          .sort((a, b) => compareLocation(a, b) || a.id.localeCompare(b.id))
          .slice(0, 8),
        omittedTimings: Math.max(0, timings.size - 8),
      };
    });
  return {
    format: "flower-exploration" as const,
    version: 1 as const,
    selection: {
      path: prefix,
      branch,
      condition,
      completion,
      inLoop: branch === "loop",
      awaited: completion === "awaited",
      offset,
      limit,
    },
    revision: snapshot.provenance?.revision,
    total: ranked.length,
    ...(condition !== undefined && !ranked.length
      ? {
          note: "explore lists only calls whose paths reach a captured communication or storage boundary; inspect --condition lists every guarded call",
        }
      : {}),
    nextOffset: offset + leads.length < ranked.length ? offset + leads.length : undefined,
    leads,
  };
}
