import {
  handoffEdge,
  type DisplayEdge,
  type GraphEdge,
  type GraphNode,
  type Snapshot,
  type SourceLocation,
  type UnresolvedReference,
} from "./model.ts";

/**
 * A failed route lookup identifies a missing definition only when application ownership is proven.
 */
export function isMissingApiDefinition(
  reference: Pick<UnresolvedReference, "reason" | "applicationEvidence">,
): boolean {
  return reference.reason === "endpoint-not-found" && !!reference.applicationEvidence;
}

/**
 * A report row ties one classification to a call site and its proof.
 */
interface CallSiteEvidence extends SourceLocation {
  /**
   * Definition owning the occurrence.
   */
  from: string;

  /**
   * Callee or destination label shown in the report.
   */
  target: string;

  /**
   * Recorded source or declaration evidence.
   */
  evidence: string;
}

/**
 * Count classifications independently so an unclassified call cannot disappear into a known boundary.
 */
export function boundaryGroups(snapshot: Snapshot, scope?: ReadonlySet<string>) {
  const groups = {
    "missing-api-definition": [],
    "application-unresolved": [],
    unclassified: [],
    "standard-api": [],
    "external-library": [],
    "runtime-destination": [],
  } as Record<
    | "missing-api-definition"
    | "application-unresolved"
    | "unclassified"
    | "standard-api"
    | "external-library"
    | "runtime-destination",
    CallSiteEvidence[]
  >;
  for (const boundary of snapshot.callBoundaries ?? []) {
    if (!scope || scope.has(boundary.from)) groups[boundary.kind].push(boundary);
  }
  for (const reference of snapshot.unresolved) {
    if (scope && !unresolvedInScope(reference, scope)) continue;
    const key = isMissingApiDefinition(reference)
      ? "missing-api-definition"
      : reference.applicationEvidence
        ? "application-unresolved"
        : "unclassified";
    groups[key].push({
      ...reference,
      target: reference.expression,
      evidence: [
        reference.applicationEvidence,
        reference.reason,
        reference.affectedRoutes && reference.affectedRoutes.length > 1
          ? `Affected routes: ${reference.affectedRoutes.length}`
          : undefined,
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  const libraries = new Map(
    snapshot.nodes
      .filter(
        (node) =>
          node.kind === "external" &&
          typeof node.properties?.libraryModule === "string" &&
          node.properties.implementationCaptured === false,
      )
      .map((node) => [node.id, node]),
  );
  for (const edge of snapshot.edges) {
    if (scope && !scope.has(edge.from)) continue;
    const target = libraries.get(edge.to);
    if (!target) continue;
    const key = target.properties?.standardLibrary ? "standard-api" : "external-library";
    const provider = target.properties?.declarationPackage ?? target.properties?.libraryModule;
    const version = target.properties?.declarationVersion;
    groups[key].push({
      ...edge,
      target: target.label,
      evidence: `${edge.evidence ?? "library reference"} · ${provider}${version ? `@${version}` : ""}`,
    });
  }
  return groups;
}

/**
 * Include shared registrations when any of their affected routes is in scope.
 */
export function unresolvedInScope(
  reference: UnresolvedReference,
  scope: ReadonlySet<string>,
): boolean {
  return scope.has(reference.from) || !!reference.affectedRoutes?.some((route) => scope.has(route));
}

/**
 * Older snapshots recorded the endpoint protocol as the relationship kind.
 */
export function edgeProtocol(edge: GraphEdge, target: GraphNode): string | undefined {
  return edge.protocol ?? (edge.kind === target.endpoint?.protocol ? edge.kind : undefined);
}

/**
 * Build adjacency once per traversal, including cycles and shared dependencies.
 * Handoffs are left out, so traversals never reach what runs after a source instead of for it.
 */
export function adjacency(snapshot: Pick<Snapshot, "edges">, side: "up" | "down") {
  const result = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges) {
    if (handoffEdge(edge)) continue;
    const key = side === "up" ? edge.to : edge.from;
    const items = result.get(key) ?? [];
    items.push(edge);
    result.set(key, items);
  }
  return result;
}

/**
 * Traverse directions independently so an API never acquires sibling APIs.
 */
export function trace(
  snapshot: Snapshot,
  id: string | string[],
  direction: "up" | "down" | "both",
) {
  const seeds = typeof id === "string" ? [id] : id;
  const known = new Set(snapshot.nodes.map((node) => node.id));
  for (const seed of seeds) if (!known.has(seed)) throw new Error(`Unknown node: ${seed}`);
  const nodes = new Set(seeds);
  const edges = new Set<string>();
  for (const side of direction === "both" ? (["up", "down"] as const) : [direction]) {
    const links = adjacency(snapshot, side);
    const visited = new Set<string>();
    const pending = [...seeds];
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const edge of links.get(current) ?? []) {
        const next = side === "up" ? edge.from : edge.to;
        nodes.add(next);
        edges.add(edge.id);
        pending.push(next);
      }
    }
  }
  return { nodes, edges };
}

/**
 * Collapse method chains without enumerating exponentially many paths.
 * A handoff from a hidden definition is drawn from the visible node whose dependencies reach it.
 */
export function project(snapshot: Snapshot, showFunctions: boolean) {
  const nodes = snapshot.nodes.filter(
    (node) => showFunctions || (node.kind !== "function" && node.properties?.display !== "detail"),
  );
  if (showFunctions)
    return {
      nodes,
      edges: snapshot.edges.map((edge) => ({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        edgeIds: [edge.id],
        inferred: edge.confidence !== "resolved",
        ...(handoffEdge(edge) ? { handoff: true } : {}),
      })),
    };
  const visible = new Set(nodes.map((node) => node.id));
  const outgoing = adjacency(snapshot, "down");
  const incoming = adjacency(snapshot, "up");
  const handoffs = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges)
    if (handoffEdge(edge)) handoffs.set(edge.from, [...(handoffs.get(edge.from) ?? []), edge]);
  const edges: DisplayEdge[] = [];
  for (const node of nodes) {
    const reachable = new Set([node.id]);
    const targets = new Set<string>();
    const pending = [node.id];
    while (pending.length) {
      const current = pending.pop()!;
      for (const edge of outgoing.get(current) ?? []) {
        if (visible.has(edge.to)) targets.add(edge.to);
        else if (!reachable.has(edge.to)) {
          reachable.add(edge.to);
          pending.push(edge.to);
        }
      }
    }
    /**
     * Dependency edges from the node through hidden definitions to the given sources.
     */
    const route = (sources: string[]) => {
      const path = new Map<string, GraphEdge>();
      const visited = new Set<string>();
      const reverse = sources.filter((source) => source !== node.id);
      while (reverse.length) {
        const current = reverse.pop()!;
        if (visited.has(current)) continue;
        visited.add(current);
        for (const edge of incoming.get(current) ?? []) {
          if (!reachable.has(edge.from)) continue;
          path.set(edge.id, edge);
          if (edge.from !== node.id) reverse.push(edge.from);
        }
      }
      return [...path.values()];
    };
    for (const target of targets) {
      const path = route([target]);
      edges.push({
        id: `view:${node.id}>${target}`,
        from: node.id,
        to: target,
        edgeIds: path.map((edge) => edge.id),
        inferred: path.some((edge) => edge.confidence !== "resolved"),
      });
    }
    const handedOff = new Map<string, GraphEdge[]>();
    for (const source of reachable)
      for (const edge of handoffs.get(source) ?? [])
        if (visible.has(edge.to) && edge.to !== node.id)
          handedOff.set(edge.to, [...(handedOff.get(edge.to) ?? []), edge]);
    for (const [target, handoff] of handedOff) {
      const path = [...route(handoff.map((edge) => edge.from)), ...handoff];
      edges.push({
        id: `view:${node.id}>>${target}`,
        from: node.id,
        to: target,
        edgeIds: path.map((edge) => edge.id),
        inferred: path.some((edge) => edge.confidence !== "resolved"),
        handoff: true,
      });
    }
  }
  return { nodes, edges };
}

/**
 * Detail panels list direct neighbors; hover traces include transitive ones.
 */
export function neighbors(snapshot: Snapshot, id: string, side: "up" | "down") {
  const ids = new Set(
    (adjacency(snapshot, side).get(id) ?? []).map((edge) => (side === "up" ? edge.from : edge.to)),
  );
  return snapshot.nodes.filter((node) => ids.has(node.id));
}

/**
 * Find definitions by their displayed names and return only the fields needed to select an ID.
 */
export function searchNodes(
  snapshot: Snapshot,
  query: string,
  {
    path,
    limit = 20,
    offset = 0,
  }: {
    /** Workspace-relative file or directory prefix for matching definitions. */
    path?: string;
    /** Maximum number of matches in the response. */
    limit?: number;
    /** Number of ordered matches to skip. */
    offset?: number;
  } = {},
) {
  const text = query.trim().toLowerCase();
  if (!text) throw new Error("Search text must be nonempty");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Search limit must be an integer between 1 and 100");
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Search offset must be a nonnegative integer");
  const normalized = path?.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const prefix = normalized === "." ? undefined : normalized;
  const ordered = snapshot.nodes
    .filter(
      (node) =>
        (!prefix || node.file === prefix || node.file.startsWith(prefix + "/")) &&
        node.label.toLowerCase().includes(text),
    )
    .sort(
      (a, b) =>
        Number(b.label.toLowerCase() === text) - Number(a.label.toLowerCase() === text) ||
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        (a.column ?? 0) - (b.column ?? 0) ||
        a.id.localeCompare(b.id),
    );
  const matches = ordered
    .slice(offset, offset + limit)
    .map(({ id, label, kind, file, line, column, projectId, serviceId }) => ({
      id,
      label,
      kind,
      file,
      line,
      column,
      projectId,
      serviceId,
    }));
  return {
    format: "flower-node-search" as const,
    version: 1 as const,
    selection: { query, path: prefix, offset, limit },
    revision: snapshot.provenance?.revision,
    total: ordered.length,
    nextOffset: offset + matches.length < ordered.length ? offset + matches.length : undefined,
    matches,
  };
}

/**
 * Return source evidence useful for refactoring without prescribing architecture.
 */
export function inspect(snapshot: Snapshot) {
  const incoming = adjacency(snapshot, "up");
  const outgoing = adjacency(snapshot, "down");
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const coupling = new Map<
    string,
    {
      /**
       * Source node identity for a relationship or boundary request.
       */
      from: string;

      /**
       * Destination node identity for this relationship.
       */
      to: string;

      /**
       * Number of source occurrences connecting the two deployment units.
       */
      calls: number;

      /**
       * Original edge identities supporting this service-to-service dependency.
       */
      evidence: string[];
    }
  >();
  const codeDependencies = new Map<
    string,
    {
      /**
       * Source project owning the reference occurrence.
       */
      from: string;
      /**
       * Source project providing the referenced definition.
       */
      to: string;
      /**
       * Source occurrences, independent of deployed protocol traffic.
       */
      references: number;
      /**
       * Original edge identities supporting this source dependency.
       */
      evidence: string[];
    }
  >();
  for (const edge of snapshot.edges) {
    if (handoffEdge(edge)) continue;
    const caller = byId.get(edge.from)!,
      target = byId.get(edge.to)!;
    const protocol = edgeProtocol(edge, target);
    // A store is a resource, and an external node stands for a system outside the sources, so neither is source code
    // that one project imports from another, even when the node records the project of the first caller seen.
    if (
      !protocol &&
      target.kind !== "store" &&
      target.kind !== "external" &&
      caller.projectId !== target.projectId
    ) {
      const key = `${caller.projectId}>${target.projectId}`;
      const entry = codeDependencies.get(key) ?? {
        from: caller.projectId,
        to: target.projectId,
        references: 0,
        evidence: [],
      };
      entry.references++;
      entry.evidence.push(edge.id);
      codeDependencies.set(key, entry);
    }
    const from = caller.serviceId;
    const to = target.serviceId;
    if (from === to) continue;
    if (!protocol) continue;
    const key = `${from}>${to}`;
    const entry = coupling.get(key) ?? { from, to, calls: 0, evidence: [] };
    entry.calls++;
    entry.evidence.push(edge.id);
    coupling.set(key, entry);
  }
  return {
    coverage: snapshot.coverage,
    diagnostics: snapshot.diagnostics,
    unresolved: snapshot.unresolved.length,
    callClassification: Object.fromEntries(
      Object.entries(boundaryGroups(snapshot)).map(([key, items]) => [key, items.length]),
    ),
    unresolvedByReason: unresolvedSummary(snapshot),
    symbols: snapshot.nodes
      .filter((node) => node.metrics)
      .map((node) => ({
        id: node.id,
        file: node.file,
        line: node.line,
        runtime: node.runtime,
        ...node.metrics,
        fanIn: new Set((incoming.get(node.id) ?? []).map((edge) => edge.from)).size,
        fanOut: new Set((outgoing.get(node.id) ?? []).map((edge) => edge.to)).size,
      })),
    dataProcessing: snapshot.nodes
      .filter((node) => (node.metrics?.dataTransforms ?? 0) > 0)
      .map((node) => {
        const path = trace(snapshot, node.id, "down");
        return {
          id: node.id,
          file: node.file,
          line: node.line,
          layer: node.layer,
          dataTransforms: node.metrics!.dataTransforms,
          apis: [...path.nodes].filter((id) => byId.get(id)?.kind === "api"),
          edges: [...path.edges],
        };
      }),
    serviceDependencies: [...coupling.values()].sort((a, b) => b.calls - a.calls),
    codeDependencies: [...codeDependencies.values()].sort((a, b) => b.references - a.references),
  };
}

/**
 * Rank unresolved reasons with three source occurrences each, keeping full records in the snapshot.
 */
export function unresolvedSummary(snapshot: Pick<Snapshot, "unresolved">) {
  const groups = new Map<string, Snapshot["unresolved"]>();
  for (const reference of snapshot.unresolved) {
    const entries = groups.get(reference.reason) ?? [];
    entries.push(reference);
    groups.set(reference.reason, entries);
  }
  return [...groups]
    .map(([reason, entries]) => ({
      reason,
      count: entries.length,
      files: new Set(entries.map((entry) => entry.file)).size,
      examples: entries.slice(0, 3),
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}
