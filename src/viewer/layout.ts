import {
  handoffEdge,
  type DisplayEdge,
  type GraphLayer,
  type GraphNode,
  type Snapshot,
} from "../model.ts";

/**
 * One source owner within one architectural lane, or a lane's shared resources.
 */
export interface ViewGroup {
  /**
   * Stable display identity used by navigation and overview summaries.
   */
  id: string;

  /**
   * Owner or resource-lane label shown in the graph and sidebar.
   */
  label: string;

  /**
   * Relative source root, empty for resources without their own source scope.
   */
  root: string;

  /**
   * Architectural lane shared by the group's members.
   */
  layer: string;

  /**
   * Resources use lane ownership rather than an implementation container.
   */
  resources: boolean;

  /**
   * Original graph nodes represented by this group.
   */
  members: GraphNode[];
}

/**
 * Split implementation owners by lane; resources follow their configured placement.
 */
export function viewGroups(snapshot: Snapshot, grouping: "project" | "service"): ViewGroup[] {
  const owners =
    grouping === "service"
      ? snapshot.services.map((item) => ({
          id: item.id,
          label: item.name,
          root: snapshot.projects.find((project) => project.id === item.projectId)!.root,
        }))
      : snapshot.projects.map((item) => ({ id: item.id, label: item.name, root: item.root }));
  const result = new Map<string, ViewGroup>();
  const ownerMap = new Map(owners.map((item) => [item.id, item]));
  const layerNames = new Map(snapshot.layers?.map((item) => [item.id, item.name]));
  for (const node of snapshot.nodes) {
    const resources = ["store", "external", "boundary"].includes(node.kind);
    const owner = ownerMap.get(grouping === "service" ? node.serviceId : node.projectId)!;
    const id = resources ? `resources:${node.layer}` : `group:${owner.id}:${node.layer}`;
    const group = result.get(id) ?? {
      id,
      label: resources ? (layerNames.get(node.layer) ?? node.layer) : owner.label,
      root: resources ? "" : owner.root,
      layer: node.layer,
      resources,
      members: [],
    };
    group.members.push(node);
    result.set(id, group);
  }
  return orderGroups(
    [...result.values()],
    snapshot.edges.filter((edge) => !handoffEdge(edge)),
  );
}

/**
 * Keep related owners in dependency order, with deterministic fallback for cycles.
 */
function orderGroups(groups: ViewGroup[], edges: Pick<DisplayEdge, "from" | "to">[]): ViewGroup[] {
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
 * Honor configured lane depths; unconfigured lanes follow observed dependencies.
 */
export function viewLayers(
  nodes: GraphNode[],
  edges: DisplayEdge[],
  configured: GraphLayer[] = [],
): GraphLayer[] {
  const result = [...configured];
  const defined = new Set(result.map((item) => item.id));
  const pending = [...new Set(nodes.map((node) => node.layer))]
    .filter((id) => !defined.has(id))
    .sort();
  const byId = new Map(nodes.map((node) => [node.id, node.layer]));
  let depth = result.length ? Math.max(...result.map((item) => item.depth)) + 1 : 0;
  while (pending.length) {
    const available = pending.filter(
      (id) =>
        !edges.some(
          (edge) =>
            byId.get(edge.to) === id &&
            byId.get(edge.from) !== id &&
            pending.includes(byId.get(edge.from)!),
        ),
    );
    const next = available.length ? available : [pending[0]];
    for (const id of next) {
      result.push({ id, name: id, depth });
      pending.splice(pending.indexOf(id), 1);
    }
    depth++;
  }
  return result.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
}

/**
 * Position owners vertically within configured horizontal lanes, without fixed resource columns.
 */
export function layoutGraph(
  groups: ViewGroup[],
  nodes: GraphNode[],
  edges: DisplayEdge[],
  width: number,
  configured: GraphLayer[] = [],
  compact = false,
) {
  const methods = nodes.some(
    (node) => node.kind === "function" || node.properties?.display === "detail",
  );
  const layers = viewLayers(nodes, edges, configured).filter((layer) =>
    nodes.some((node) => node.layer === layer.id),
  );
  const depths = [...new Set(layers.map((layer) => layer.depth))];
  const gap = Math.max(methods ? 650 : 420, Math.min(520, width / Math.max(1, depths.length)));
  const laneX = new Map(layers.map((layer) => [layer.id, 150 + depths.indexOf(layer.depth) * gap]));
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
  const nextRow = new Map<number, number>();
  for (const group of active) {
    const x = laneX.get(group.layer)!;
    const start = nextRow.get(x) ?? 120;
    let primary = 0,
      detail = 0;
    for (const node of [...group.members].sort(
      (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id),
    )) {
      const detailed = node.kind === "function" || node.properties?.display === "detail";
      positions.set(node.id, {
        x: x + (detailed ? 290 : 0),
        y: start + (detailed ? detail++ : primary++) * 96,
      });
    }
    const summary = group.members.length === 1 && group.members[0].properties?.summary === true;
    nextRow.set(
      x,
      start +
        (summary || (compact && Math.max(primary, detail) <= 1)
          ? 108
          : Math.max(primary, detail) * 96 + 110),
    );
  }
  return {
    positions,
    groups: active,
    layers: depths.map((depth) => {
      const peers = layers.filter((layer) => layer.depth === depth);
      return {
        id: `depth:${depth}`,
        name: peers.map((layer) => layer.name).join(" · "),
        depth,
        x: laneX.get(peers[0].id)!,
        y: 22,
      };
    }),
  };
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
  return segments(points, source, target);
}

/**
 * An axis-aligned box in graph-model coordinates.
 */
export interface Box {
  /**
   * Left edge.
   */
  x1: number;

  /**
   * Top edge.
   */
  y1: number;

  /**
   * Right edge.
   */
  x2: number;

  /**
   * Bottom edge.
   */
  y2: number;
}

/**
 * A point in graph-model coordinates.
 */
interface Position2D {
  /**
   * Horizontal coordinate.
   */
  x: number;

  /**
   * Vertical coordinate.
   */
  y: number;
}

/**
 * Waypoints as Cytoscape segment weights and distances relative to the line between node centers.
 */
function segments(points: readonly Position2D[], source: Position2D, target: Position2D) {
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

/**
 * Clearance kept between a detour and the entries it passes.
 */
const clearance = 12;

/**
 * Whether the segment from `a` to `b` crosses a box, by clipping it to the box's slabs.
 */
function crosses(a: Position2D, b: Position2D, box: Box): boolean {
  let low = 0,
    high = 1;
  for (const [start, delta, min, max] of [
    [a.x, b.x - a.x, box.x1, box.x2],
    [a.y, b.y - a.y, box.y1, box.y2],
  ] as const) {
    if (delta === 0) {
      if (start < min || start > max) return false;
      continue;
    }
    const [enter, leave] = [(min - start) / delta, (max - start) / delta].sort((x, y) => x - y);
    low = Math.max(low, enter);
    high = Math.min(high, leave);
    if (low > high) return false;
  }
  return true;
}

/**
 * Route a left-to-right edge around the entries its straight line would pass behind, as in
 * `A -> C` drawn across `B`. The detour runs along the free horizontal channel closest to both
 * ends; it returns undefined when the straight line is already clear or no channel is free.
 * `entries` may include the source and target boxes themselves.
 */
export function routeAround(
  source: Position2D,
  target: Position2D,
  sourceBox: Box,
  targetBox: Box,
  entries: readonly Box[],
) {
  const start = { x: sourceBox.x2, y: source.y };
  const end = { x: targetBox.x1, y: target.y };
  if (end.x - start.x < 4 * clearance) return;
  const between = entries
    .filter(
      (box) =>
        box !== sourceBox &&
        box !== targetBox &&
        box.x2 + clearance > start.x &&
        box.x1 - clearance < end.x,
    )
    .map((box) => ({
      x1: box.x1 - clearance,
      y1: box.y1 - clearance,
      x2: box.x2 + clearance,
      y2: box.y2 + clearance,
    }));
  if (!between.some((box) => crosses(start, end, box))) return;
  const left = start.x + 2 * clearance;
  const right = end.x - 2 * clearance;
  /**
   * Whether a route through the channel at `y` passes no entry.
   */
  const free = (y: number) =>
    !between.some(
      (box) =>
        crosses({ x: left, y: start.y }, { x: left, y }, box) ||
        crosses({ x: left, y }, { x: right, y }, box) ||
        crosses({ x: right, y }, { x: right, y: end.y }, box),
    );
  const channel = between
    .flatMap((box) => [box.y1 - 1, box.y2 + 1])
    .filter(free)
    .sort(
      (a, b) =>
        Math.abs(a - start.y) + Math.abs(a - end.y) - (Math.abs(b - start.y) + Math.abs(b - end.y)),
    )[0];
  if (channel === undefined) return;
  const points = [
    { x: left, y: start.y },
    { x: left, y: channel },
    { x: right, y: channel },
    { x: right, y: end.y },
  ];
  return segments(points, source, target);
}
