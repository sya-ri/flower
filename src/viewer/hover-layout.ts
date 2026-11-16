import type { Core, Position } from "cytoscape";

/**
 * Rendered geometry keeps temporary hover packing independent of source languages and graph roles.
 */
export interface HoverItem {
  /**
   * Rendered graph identity whose source evidence is already highlighted.
   */
  id: string;

  /**
   * Original model-space column preserves architectural lane ordering.
   */
  column: number;

  /**
   * Current center in viewport pixels, including an interrupted animation.
   */
  position: Position;

  /**
   * Current rendered width, including label clearance.
   */
  width: number;

  /**
   * Current rendered height, including label clearance.
   */
  height: number;
}

/**
 * Pack dependency columns into the available canvas while preserving a pointer's anchor.
 */
export function packHover(items: HoverItem[], width: number, height: number, anchorId?: string) {
  if (!items.length) return { positions: new Map<string, Position>(), scale: 1 };
  const left = 64,
    right = width - 64,
    top = 64,
    bottom = height - 88;
  const columns = [...new Set(items.map((item) => item.column))].sort((a, b) => a - b);
  const rows = columns.map((column) =>
    items
      .filter((item) => item.column === column)
      .sort((a, b) => a.position.y - b.position.y || a.id.localeCompare(b.id)),
  );
  const widths = rows.map((row) => Math.max(...row.map((item) => item.width)));
  const rowHeight = Math.max(...items.map((item) => item.height));
  const anchor = items.find((item) => item.id === anchorId);
  const index = anchor ? columns.indexOf(anchor.column) : Math.floor(columns.length / 2);
  const span = widths.reduce((sum, value) => sum + value, 0) + Math.max(0, columns.length - 1) * 32;
  let scale = Math.min(
    1,
    (right - left) / span,
    (bottom - top) / (Math.max(...rows.map((row) => row.length)) * (rowHeight + 18)),
  );
  if (anchor) {
    const before =
      widths.slice(0, index).reduce((sum, value) => sum + value + 32, 0) + widths[index] / 2;
    const after =
      widths.slice(index + 1).reduce((sum, value) => sum + value + 32, 0) + widths[index] / 2;
    const row = rows[index].findIndex((item) => item.id === anchor.id);
    scale = Math.min(
      scale,
      (anchor.position.x - left) / before,
      (right - anchor.position.x) / after,
      (anchor.position.y - top) / (row * (rowHeight + 18) + rowHeight / 2),
      (bottom - anchor.position.y) /
        ((rows[index].length - row - 1) * (rowHeight + 18) + rowHeight / 2),
    );
  }
  scale = Math.max(0.05, scale);
  const xs: number[] = [];
  xs[index] = anchor?.position.x ?? (left + right) / 2;
  for (let i = index - 1; i >= 0; i--)
    xs[i] = xs[i + 1] - ((widths[i] + widths[i + 1]) / 2 + 32) * scale;
  for (let i = index + 1; i < columns.length; i++)
    xs[i] = xs[i - 1] + ((widths[i] + widths[i - 1]) / 2 + 32) * scale;
  if (!anchor) {
    const offset =
      (left +
        right -
        (xs[0] - (widths[0] * scale) / 2 + xs.at(-1)! + (widths.at(-1)! * scale) / 2)) /
      2;
    for (let i = 0; i < xs.length; i++) xs[i] += offset;
  }
  const positions = new Map<string, Position>();
  rows.forEach((row, column) => {
    const step = (rowHeight + 18) * scale;
    const first =
      column === index && anchor
        ? anchor.position.y - row.findIndex((item) => item.id === anchor.id) * step
        : Math.max(
            top + (rowHeight * scale) / 2,
            Math.min(
              (anchor?.position.y ?? (top + bottom) / 2) - ((row.length - 1) * step) / 2,
              bottom - (rowHeight * scale) / 2 - (row.length - 1) * step,
            ),
          );
    row.forEach((item, i) => positions.set(item.id, { x: xs[column], y: first + i * step }));
  });
  return { positions, scale };
}

/**
 * Original geometry survives interrupted previews until an explicit restoration or rebuild.
 */
interface HoverOrigin {
  /**
   * Leaf positions include lane headings, but exclude derived compound-node positions.
   */
  positions: Map<string, Position>;

  /**
   * Camera scale before temporary dependency packing.
   */
  zoom: number;

  /**
   * Camera translation before temporary dependency packing.
   */
  pan: Position;
}

/**
 * Coordinate native Cytoscape motion without adding a second animation library.
 */
export function createHoverLayout(graph: Core) {
  let origin: HoverOrigin | null = null;
  let sequence = 0;
  let active: string | null = null;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const pointer = matchMedia("(hover: hover) and (pointer: fine)");
  const container = graph.container()!;

  /**
   * Retarget from current positions; a superseded completion cannot alter newer hover state.
   */
  function move(
    positions: Map<string, Position>,
    zoom: number,
    pan: Position,
    animate: boolean,
    complete: () => void,
  ) {
    const request = ++sequence;
    graph.stop(true, false);
    graph.nodes().stop(true, false);
    const duration = animate && !reduce.matches ? 180 : 0;
    const easing = "ease-in-out-quart";
    container.dataset.hoverMotion = duration ? "moving" : "idle";
    if (duration) {
      for (const [id, position] of positions)
        graph.getElementById(id).animate({ position }, { duration, easing, queue: false });
      graph.animate(
        { zoom, pan },
        {
          duration,
          easing,
          queue: false,
          complete: () =>
            requestAnimationFrame(() => {
              if (request === sequence) complete();
            }),
        },
      );
    } else {
      graph.batch(() => {
        for (const [id, position] of positions) graph.getElementById(id).position(position);
        graph.zoom(zoom);
        graph.pan(pan);
      });
      complete();
    }
  }

  /**
   * Restore the original map and routes rather than fitting a newly computed overview.
   */
  function restore(animate = false) {
    active = null;
    if (!origin) return;
    const saved = origin;
    move(saved.positions, saved.zoom, saved.pan, animate, () => {
      origin = null;
      graph.edges(".hover-route").removeClass("hover-route").addClass("vertical-transition");
      graph.nodes().removeClass("hover-muted-label");
      container.dataset.hoverMotion = "idle";
      container.dataset.hoverLayout = "false";
      delete container.dataset.relatedBounds;
    });
  }

  /**
   * Rebuilds own their positions, so discard pending hover motion before replacing graph elements.
   */
  function reset() {
    sequence++;
    graph.stop(true, false);
    graph.nodes().stop(true, false);
    origin = null;
    active = null;
    container.dataset.hoverLayout = "false";
    container.dataset.hoverMotion = "idle";
    delete container.dataset.relatedBounds;
  }

  /**
   * Reflow only offscreen dependency paths, retaining a graph-hovered node under the pointer.
   */
  function preview(id: string, keepAnchor = false) {
    if (!pointer.matches || active === id) return;
    const related = graph
      .nodes(".active, .upstream, .downstream")
      .not(":parent, [kind = 'layer']")
      .nodes();
    if (!related.length) return;
    const box = related.renderedBoundingBox();
    if (
      !origin &&
      box.x1 >= 32 &&
      box.y1 >= 40 &&
      box.x2 <= graph.width() - 32 &&
      box.y2 <= graph.height() - 80
    )
      return;
    const leaves = graph.nodes().not(":parent").nodes();
    origin ??= {
      positions: new Map(leaves.map((node) => [node.id(), { ...node.position() }] as const)),
      zoom: graph.zoom(),
      pan: { ...graph.pan() },
    };
    active = id;
    const anchor = graph.getElementById(id);
    const anchored = keepAnchor && anchor.length && !anchor.isParent();
    const items = related.map((node) => ({
      id: node.id(),
      column: origin!.positions.get(node.id())!.x,
      position: { ...node.renderedPosition() },
      width: node.renderedOuterWidth(),
      height: node.renderedOuterHeight(),
    }));
    const packed = packHover(items, graph.width(), graph.height(), anchored ? id : undefined);
    const zoom = Math.max(graph.minZoom(), graph.zoom() * packed.scale);
    const point = anchored
      ? { ...anchor.renderedPosition() }
      : { x: graph.width() / 2, y: graph.height() / 2 };
    const model = anchored
      ? anchor.position()
      : {
          x: (point.x - graph.pan().x) / graph.zoom(),
          y: (point.y - graph.pan().y) / graph.zoom(),
        };
    const pan = { x: point.x - model.x * zoom, y: point.y - model.y * zoom };
    const positions = new Map(origin.positions);
    for (const [key, position] of packed.positions)
      positions.set(key, { x: (position.x - pan.x) / zoom, y: (position.y - pan.y) / zoom });
    graph.nodes("[kind = 'layer']").forEach((heading) => {
      const column = origin!.positions.get(heading.id())!.x;
      const peers = items.filter((item) => item.column === column);
      heading.toggleClass("hover-muted-label", !peers.length);
      if (peers.length)
        positions.set(heading.id(), {
          x: (packed.positions.get(peers[0].id)!.x - pan.x) / zoom,
          y: (28 - pan.y) / zoom,
        });
    });
    graph.edges(".vertical-transition").removeClass("vertical-transition").addClass("hover-route");
    container.dataset.hoverLayout = "true";
    move(positions, zoom, pan, true, () => {
      container.dataset.hoverMotion = "idle";
      container.dataset.hoverAnchorDrift = anchored
        ? String(
            Math.hypot(
              anchor.renderedPosition().x - point.x,
              anchor.renderedPosition().y - point.y,
            ),
          )
        : "0";
      const bounds = related.renderedBoundingBox();
      container.dataset.relatedBounds = JSON.stringify({
        x1: bounds.x1,
        y1: bounds.y1,
        x2: bounds.x2,
        y2: bounds.y2,
      });
    });
  }

  return { preview, restore, reset };
}
