import type { DisplayEdge, GraphNode, Snapshot } from "../model.ts";

/**
 * Source groups and deployed groups use the same layout and selection contract.
 */
export interface ViewGroup {
  /**
   * Compound-node identity shared by both grouping modes.
   */
  id: string;

  /**
   * Human-readable name used in navigation, search, and graph details.
   */
  label: string;

  /**
   * Ownership scope relative to the analyzed workspace root.
   */
  root: string;

  /**
   * Source nodes owned by this group; storage and external resources remain outside it.
   */
  members: GraphNode[];
}

/**
 * Storage and external resources sit outside source/deployment containers.
 */
export function viewGroups(snapshot: Snapshot, grouping: "project" | "service"): ViewGroup[] {
  const resources = new Set(["store", "external"]);
  return grouping === "service"
    ? snapshot.services.map((item) => ({
        id: `group-${item.id}`,
        label: item.name,
        root: snapshot.projects.find((project) => project.id === item.projectId)!.root,
        members: snapshot.nodes.filter(
          (node) => node.serviceId === item.id && !resources.has(node.kind),
        ),
      }))
    : snapshot.projects.map((item) => ({
        id: `group-${item.id}`,
        label: item.name,
        root: item.root,
        members: snapshot.nodes.filter(
          (node) => node.projectId === item.id && !resources.has(node.kind),
        ),
      }));
}

/**
 * Keep related services in dependency order, with deterministic fallback for cycles.
 */
function orderGroups(groups: ViewGroup[], edges: DisplayEdge[]): ViewGroup[] {
  const ownership = new Map(
    groups.flatMap((group) => group.members.map((node) => [node.id, group.id] as const)),
  );
  const incoming = new Map(groups.map((group) => [group.id, new Set<string>()]));
  for (const edge of edges) {
    const from = ownership.get(edge.from),
      to = ownership.get(edge.to);
    if (from && to && from !== to) incoming.get(to)!.add(from);
  }
  const pending = [...groups].sort((a, b) => a.label.localeCompare(b.label));
  const ordered: ViewGroup[] = [];
  while (pending.length) {
    const index = pending.findIndex((group) => !incoming.get(group.id)!.size);
    const group = pending.splice(index < 0 ? 0 : index, 1)[0];
    ordered.push(group);
    for (const sources of incoming.values()) sources.delete(group.id);
  }
  return ordered;
}

/**
 * Assign stable lanes and non-overlapping group rows for arbitrary adapter output.
 */
export function layoutGraph(
  groups: ViewGroup[],
  nodes: GraphNode[],
  edges: DisplayEdge[],
  width: number,
) {
  const methods = nodes.some((node) => node.kind === "function");
  const diagramWidth = Math.max(methods ? 1760 : 1360, width);
  const columns = {
    entrance: 146,
    client: 410,
    api: methods ? 820 : 650,
    service: 1120,
    resource: diagramWidth - 120,
  };
  const visible = new Set(nodes.map((node) => node.id));
  const active = groups
    .map((group) => ({ ...group, members: group.members.filter((node) => visible.has(node.id)) }))
    .filter((group) => group.members.length);
  const positions = new Map<
    string,
    {
      /**
       * Horizontal graph-model coordinate before viewport pan and zoom.
       */
      x: number;

      /**
       * Vertical graph-model coordinate before viewport pan and zoom.
       */
      y: number;
    }
  >();
  const categories = new Map<string, "client" | "service" | "mixed">();
  for (const group of active) {
    const entrance = group.members.some(
      (node) =>
        node.kind === "screen" ||
        (node.kind === "entrypoint" && node.properties?.entrypoint !== "module-initialization") ||
        node.layer === "client",
    );
    const api = group.members.some((node) => node.kind === "api");
    categories.set(group.id, entrance && api ? "mixed" : entrance ? "client" : "service");
  }
  let clientY = 110,
    serviceY = 110,
    mixedY = 110;
  for (const group of orderGroups(active, edges).sort(
    (a, b) => Number(categories.get(a.id) === "mixed") - Number(categories.get(b.id) === "mixed"),
  )) {
    const category = categories.get(group.id)!;
    const start =
      category === "mixed"
        ? Math.max(clientY, serviceY, mixedY)
        : category === "client"
          ? clientY
          : serviceY;
    const buckets = new Map<number, GraphNode[]>();
    for (const node of group.members) {
      const x =
        node.kind === "screen" ||
        (node.kind === "entrypoint" &&
          (category === "client" || node.properties?.entrypoint !== "module-initialization"))
          ? columns.entrance
          : node.kind === "api" || node.kind === "entrypoint"
            ? columns.api
            : node.layer === "client" || category === "client"
              ? columns.client
              : columns.service;
      const bucket = buckets.get(x) ?? [];
      bucket.push(node);
      buckets.set(x, bucket);
    }
    let rows = 1;
    for (const [x, bucket] of buckets) {
      bucket.sort(
        (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id),
      );
      bucket.forEach((node, index) => positions.set(node.id, { x, y: start + index * 104 }));
      rows = Math.max(rows, bucket.length);
    }
    const next = start + rows * 104 + 100;
    if (category === "mixed") mixedY = next;
    else if (category === "client") clientY = next;
    else serviceY = next;
  }
  const resources = nodes
    .filter((node) => node.kind === "store" || node.kind === "external")
    .map((node) => {
      const callers = edges
        .filter((edge) => edge.to === node.id)
        .map((edge) => positions.get(edge.from)?.y)
        .filter((value): value is number => value !== undefined);
      return {
        node,
        preferred: callers.length ? callers.reduce((sum, y) => sum + y, 0) / callers.length : 110,
      };
    })
    .sort((a, b) => a.preferred - b.preferred || a.node.id.localeCompare(b.node.id));
  let resourceY = 14;
  for (const { node, preferred } of resources) {
    resourceY = Math.max(resourceY + 96, preferred);
    positions.set(node.id, { x: columns.resource, y: resourceY });
  }
  return { positions, groups: active };
}

/**
 * Detour between group frames with room for labels and rounded corners.
 */
export function routeBelow(
  source: {
    /**
     * Horizontal graph-model coordinate before viewport pan and zoom.
     */
    x: number;

    /**
     * Vertical graph-model coordinate before viewport pan and zoom.
     */
    y: number;
  },
  target: {
    /**
     * Horizontal graph-model coordinate before viewport pan and zoom.
     */
    x: number;

    /**
     * Vertical graph-model coordinate before viewport pan and zoom.
     */
    y: number;
  },
  sourceBox: {
    /**
     * Right edge of the source container used to place the outgoing detour.
     */
    x2: number;

    /**
     * Bottom edge of the source container used to reserve the inter-group routing gap.
     */
    y2: number;
  },
  targetBox: {
    /**
     * Left edge of the target container used to place the incoming detour.
     */
    x1: number;

    /**
     * Top edge of the target container, including its label clearance.
     */
    y1: number;
  },
) {
  const right = sourceBox.x2 + 64;
  const left = targetBox.x1 - 56;
  const between = (sourceBox.y2 + targetBox.y1) / 2;
  const points = [
    { x: right, y: source.y },
    { x: right, y: between },
    { x: left, y: between },
    { x: left, y: target.y },
  ];
  const dx = target.x - source.x,
    dy = target.y - source.y;
  const squared = dx * dx + dy * dy,
    length = Math.sqrt(squared);
  return {
    weights: points.map(
      (point) => ((point.x - source.x) * dx + (point.y - source.y) * dy) / squared,
    ),
    distances: points.map(
      (point) => ((point.x - source.x) * -dy + (point.y - source.y) * dx) / length,
    ),
  };
}
