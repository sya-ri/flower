import { project, trace } from "../graph.ts";
import { handoffEdge, type DisplayEdge, type GraphNode, type Snapshot } from "../model.ts";
import type { ViewGroup } from "./layout.ts";

/**
 * Show bookkeeping and implementation nodes only when method detail is requested.
 */
export function primaryNode(node: GraphNode): boolean {
  return node.kind !== "function" && node.properties?.display !== "detail";
}

/**
 * Package and platform call boundaries mark where application code ends. A boundary that names a
 * network destination, such as an SDK's remote API, remains an integration.
 */
export function libraryNode(node: GraphNode): boolean {
  return node.runtime === "library" && node.properties?.httpOrigin === undefined;
}

/**
 * Member count of a collapsed group, or, while a selection traces its relationships, how many of
 * those members the traced relationships touch (`total → related`).
 */
export function summaryCount(total: number, related?: number): string {
  return related === undefined ? `(${total})` : `(${total} → ${related})`;
}

/**
 * One-line label of a collapsed group with its member count.
 */
export function summaryLabel(label: string, total: number, related?: number): string {
  return `${label} ${summaryCount(total, related)}`;
}

/**
 * Collapse unexpanded scopes before traversing implementations, retaining original evidence IDs.
 */
export function projectView(
  snapshot: Snapshot,
  groups: ViewGroup[],
  options: {
    /**
     * Large reports start with source and resource summaries rather than every definition.
     */
    overview: boolean;

    /**
     * One expanded owner keeps large reports bounded while other scopes remain reachable.
     */
    expanded: string | null;

    /**
     * Selecting an entry reveals its paths rather than every sibling in the owner.
     */
    focus?: string | null;

    /**
     * Reveal implementation definitions inside the current scope.
     */
    showFunctions: boolean;

    /**
     * Hide nodes without incoming or outgoing source relationships, including hidden methods.
     */
    hideDisconnected: boolean;

    /**
     * Show package and platform call boundaries; the snapshot retains them either way.
     */
    showLibraries: boolean;

    /**
     * Draw handoffs, such as a screen opening another screen, beside the dependencies.
     */
    showHandoffs: boolean;
  },
) {
  const relations = options.showHandoffs
    ? snapshot.edges
    : snapshot.edges.filter((edge) => !handoffEdge(edge));
  const connected = new Set(
    relations.flatMap((edge) => (edge.from === edge.to ? [] : [edge.from, edge.to])),
  );
  const members = new Map(
    groups.map((group) => [
      group.id,
      group.members.filter(
        (node) =>
          (!options.hideDisconnected || connected.has(node.id)) &&
          (options.showLibraries || !libraryNode(node)),
      ),
    ]),
  );
  const summaries = new Map<string, GraphNode[]>();
  const focus =
    options.overview && options.focus ? trace(snapshot, options.focus, "both").nodes : null;
  // Shown handoffs keep the entries a focused path hands off to, without their dependencies.
  if (focus && options.showHandoffs)
    for (const id of snapshot.edges.flatMap((edge) =>
      handoffEdge(edge) && focus.has(edge.from) ? [edge.to] : [],
    ))
      focus.add(id);
  const ownership = new Map<string, string>();
  const mapped = new Map<string, GraphNode>();
  const layoutGroups: ViewGroup[] = [];
  for (const group of groups) {
    let nodes = members.get(group.id)!;
    if (!nodes.length) continue;
    const collapsed =
      options.overview &&
      group.id !== options.expanded &&
      !((group.resources || group.unresolved) && focus && nodes.some((node) => focus.has(node.id)));
    if (!collapsed && focus) nodes = nodes.filter((node) => focus.has(node.id));
    if (!nodes.length) continue;
    if (collapsed) {
      const summary: GraphNode = {
        ...nodes[0],
        id: group.id,
        label: summaryLabel(group.label, nodes.length),
        kind: "entrypoint",
        layer: group.layer,
        properties: { summary: true, groupLabel: group.label },
      };
      mapped.set(summary.id, summary);
      summaries.set(summary.id, nodes);
      for (const node of nodes) ownership.set(node.id, summary.id);
      layoutGroups.push({ ...group, members: [summary] });
    } else {
      for (const node of nodes) {
        mapped.set(node.id, node);
        ownership.set(node.id, node.id);
      }
      layoutGroups.push({ ...group, members: nodes });
    }
  }
  const edges = relations.flatMap((edge) => {
    const from = ownership.get(edge.from),
      to = ownership.get(edge.to);
    return from && to && !(from === to && summaries.has(from)) ? [{ ...edge, from, to }] : [];
  });
  const view = project({ ...snapshot, nodes: [...mapped.values()], edges }, options.showFunctions);
  const combined = new Map<string, DisplayEdge>();
  const evidence = new Map<string, Set<string>>();
  for (const edge of view.edges) {
    const key = JSON.stringify([edge.from, edge.to, !!edge.handoff]);
    const existing = combined.get(key);
    const ids = evidence.get(key) ?? new Set<string>();
    for (const id of edge.edgeIds) ids.add(id);
    evidence.set(key, ids);
    combined.set(key, {
      ...edge,
      id: `view:${key}`,
      inferred: edge.inferred || !!existing?.inferred,
    });
  }
  for (const [key, edge] of combined) edge.edgeIds = [...evidence.get(key)!];
  return { nodes: view.nodes, edges: [...combined.values()], groups: layoutGroups, summaries };
}
