import cytoscape from "cytoscape";
import type { Core, ElementDefinition, NodeSingular, Position, StylesheetStyle } from "cytoscape";
import {
  boundaryGroups,
  isMissingApiDefinition,
  neighbors,
  trace,
  unresolvedInScope,
} from "../graph.ts";
import {
  layoutGraph,
  placeUnresolved,
  routeAround,
  routeBelow,
  viewGroups,
  viewLayers,
} from "./layout.ts";
import { libraryNode, primaryNode, projectView, summaryCount } from "./projection.ts";
import { createHoverLayout } from "./hover-layout.ts";
import {
  handoffEdge,
  type GraphEdge,
  type GraphNode,
  type NodeKind,
  type Snapshot,
  type SourceLocation,
  type UnresolvedReference,
} from "../model.ts";

/**
 * Use the same concise status in the graph, navigation and details.
 */
const missingApiLabel = "API 定義なし";

/**
 * Render only embedded data; never fetch source code or connection targets.
 */
const snapshot: Snapshot = placeUnresolved(
  JSON.parse(document.getElementById("flower-data")!.textContent!),
);

/**
 * Match the compact header's CSS breakpoint when restoring keyboard focus.
 */
const compactHeader = matchMedia("(max-width: 700px)");

/**
 * Short kind labels communicate meaning without relying on color alone.
 */
const kindLabels: Record<NodeKind, string> = {
  screen: "画面",
  entrypoint: "入口",
  api: "API",
  function: "メソッド",
  store: "保存先",
  external: "外部",
  boundary: "未解決",
};

/**
 * Preserve the runtime label in lists and connection badges as well as the diagram.
 */
function kindLabel(node: GraphNode): string {
  if (node.properties?.missingApiDefinition === true) return missingApiLabel;
  return node.properties?.runtimeDestination === true ? "実行時に決定" : kindLabels[node.kind];
}

/**
 * Built-in execution labels remain readable; add-on runtime names pass through.
 */
function runtimeLabel(runtime: string): string {
  return (
    (
      {
        browser: "ブラウザー",
        "browser-ssr": "ブラウザー / SSR",
        server: "サーバー",
        database: "DB",
        external: "外部システム",
        unknown: "未判定",
      } as Record<string, string>
    )[runtime] ?? runtime
  );
}

/**
 * Column numbers distinguish multiple calls to the same function on one line.
 */
function locationLabel(location: SourceLocation): string {
  return `${location.file}:${location.line}${location.column ? `:${location.column}` : ""}`;
}

/**
 * An unresolved internal target must not look like a confirmed external system.
 */
function unresolvedTarget(node: GraphNode): boolean {
  if (node.properties?.runtimeDestination === true) return false;
  return (
    node.kind === "boundary" ||
    (node.kind === "external" &&
      typeof node.properties?.resolution === "string" &&
      node.properties.resolution !== "external-origin")
  );
}

/**
 * Keep uncertainty visible in the diagram, navigation and selected title.
 */
function displayLabel(node: GraphNode): string {
  if (node.properties?.missingApiDefinition === true) return `${missingApiLabel}: ${node.label}`;
  if (node.properties?.runtimeDestination === true) return `実行時に決定: ${node.label}`;
  return unresolvedTarget(node) ? `未解決: ${node.label}` : node.label;
}

/**
 * The report template guarantees that each requested element exists.
 */
function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

/**
 * Keep confirmed boundaries and remaining gaps visible as separate rows.
 */
const boundaryLabels: Record<keyof ReturnType<typeof boundaryGroups>, string> = {
  "missing-api-definition": "対応する API 定義が見つからない",
  "application-unresolved": "アプリ内の接続先が未解決",
  unclassified: "接続先の種類を未判定",
  "standard-api": "標準 API",
  "external-library": "既知の外部ライブラリ",
  "runtime-destination": "実行時に決まる接続先",
};

/**
 * Summarize unresolved call sites while giving missing definitions their own count.
 */
function callGapLabels(references: readonly UnresolvedReference[], includeZero = false): string[] {
  const missing = references.filter(isMissingApiDefinition).length;
  const unknown = references.length - missing;
  return [
    ...(missing || includeZero ? [`${missingApiLabel} ${missing.toLocaleString("ja-JP")}`] : []),
    ...(unknown || includeZero ? [`接続先未解決 ${unknown.toLocaleString("ja-JP")}`] : []),
  ];
}

/**
 * Open the same evidence browser for the entire workspace or the selected flow.
 */
function openBoundaryReport(scope?: ReadonlySet<string>, target?: string) {
  const dialog = element<HTMLDialogElement>("analysis-evidence");
  element("analysis-evidence-title").textContent = scope
    ? "選択したフローの判定根拠"
    : "全体の判定根拠";
  const container = element("analysis-evidence-groups");
  const groups = boundaryGroups(snapshot, scope);
  container.replaceChildren();
  const diagnostics = element<HTMLDetailsElement>("analysis-diagnostics");
  diagnostics.hidden = !!scope || snapshot.diagnostics.length === 0;
  diagnostics.open = false;
  element("analysis-diagnostics-list").replaceChildren();
  element("analysis-diagnostics-label").textContent =
    `解析診断  ${snapshot.diagnostics.length.toLocaleString("ja-JP")} 件`;
  for (const key of Object.keys(boundaryLabels) as (keyof typeof boundaryLabels)[]) {
    const entries = target ? groups[key].filter((item) => item.target === target) : groups[key];
    const group = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `${boundaryLabels[key]}  ${entries.length.toLocaleString("ja-JP")} 件`;
    group.append(summary);
    if (entries.length) {
      const list = document.createElement("ol");
      const more = document.createElement("button");
      more.type = "button";
      more.className = "analysis-evidence-button";
      more.textContent = "さらに表示";
      let shown = 0;
      /**
       * Add one page at a time so the complete project does not create thousands of DOM rows.
       */
      const appendPage = () => {
        for (const record of entries.slice(shown, shown + 40)) {
          const item = document.createElement("li");
          const target = document.createElement("strong");
          target.textContent = record.target;
          const location = document.createElement("code");
          location.textContent = locationLabel(record);
          const evidence = document.createElement("span");
          evidence.textContent = record.evidence;
          item.append(target, location, evidence);
          list.append(item);
        }
        shown = list.childElementCount;
        more.hidden = shown === entries.length;
      };
      group.addEventListener("toggle", () => {
        if (group.open && !shown) appendPage();
      });
      more.addEventListener("click", appendPage);
      group.append(list, more);
    }
    container.append(group);
  }
  dialog.showModal();
}

/**
 * Lists are paged independently so diagnostics do not expand the graph or load omitted code.
 */
function showDiagnosticPage() {
  const list = element("analysis-diagnostics-list");
  for (const diagnostic of snapshot.diagnostics.slice(
    list.childElementCount,
    list.childElementCount + 40,
  )) {
    const item = document.createElement("li");
    const label = document.createElement("strong");
    label.textContent = diagnostic.code;
    item.append(label);
    if (diagnostic.file) {
      const location = document.createElement("code");
      location.textContent = diagnostic.line
        ? `${diagnostic.file}:${diagnostic.line}`
        : diagnostic.file;
      const source = diagnostic.line && snapshot.sources?.[diagnostic.file];
      if (source) {
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        const excerpt = document.createElement("pre");
        const lines = source.split("\n");
        const start = Math.max(0, diagnostic.line! - 3);
        excerpt.textContent = lines
          .slice(start, diagnostic.line! + 2)
          .map((text, index) => `${index + start + 1}  ${text}`)
          .join("\n");
        summary.append(location);
        details.append(summary, excerpt);
        item.append(details);
      } else item.append(location);
    }
    const message = document.createElement("span");
    message.textContent = diagnostic.message;
    item.append(message);
    list.append(item);
  }
  element("more-diagnostics").hidden = list.childElementCount >= snapshot.diagnostics.length;
}

element<HTMLDetailsElement>("analysis-diagnostics").addEventListener("toggle", (event) => {
  if (
    (event.currentTarget as HTMLDetailsElement).open &&
    !element("analysis-diagnostics-list").children.length
  )
    showDiagnosticPage();
});
element("more-diagnostics").addEventListener("click", showDiagnosticPage);

/**
 * Reserve space for the expanded sidebar and preserve any pinned path.
 * Refit the whole graph after resizing when no selection is pinned.
 */
function setSidebar(open: boolean, updateGraph = true) {
  const hadFocus = element("sidebar").contains(document.activeElement);
  const openedByButton = document.activeElement === element("open-list");
  element("sidebar").dataset.collapsed = String(!open);
  element("sidebar").hidden = !open;
  element("graph-list").hidden = !open;
  element("open-list").hidden = open;
  element("open-list").setAttribute("aria-expanded", String(open));
  element("show-list").setAttribute("aria-expanded", String(open));
  if (!updateGraph) return;
  requestAnimationFrame(() => {
    graph.resize();
    if (pinned) keepSelectionVisible();
    else fitGraph();
    updateViewport();
    if (!open && hadFocus) element("open-list").focus();
    if (open && openedByButton) element("show-list").focus();
  });
}

/**
 * Show display settings in a non-modal panel only when requested.
 */
function setSettings(open: boolean, restoreFocus = false) {
  element("view-settings").hidden = !open;
  element("settings-button").setAttribute("aria-expanded", String(open));
  if (open) element("grouping").focus();
  else if (restoreFocus) element("settings-button").focus();
}

/**
 * Replace the compact header's brand with search without moving the graph.
 * Dismissal keeps the query available and can return focus to its trigger.
 */
function setSearch(open: boolean, restoreFocus = false) {
  element("search-panel").dataset.open = String(open);
  element("search-button").setAttribute("aria-expanded", String(open));
  element("search-button").setAttribute("aria-label", open ? "検索を閉じる" : "検索を開く");
  if (open) {
    element("search").focus();
    updateSearch();
  } else {
    element("search-results").hidden = true;
    element("search").setAttribute("aria-expanded", "false");
    if (restoreFocus && compactHeader.matches) element("search-button").focus();
  }
}

/**
 * Track pinned selections separately from temporary hover highlights.
 */
let pinned: string | null = null;

/**
 * Currently highlighted node or group, including temporary pointer and keyboard focus.
 */
let current: string | null = null;

/**
 * Brief hover intent avoids rearranging the map while the pointer crosses it toward a control.
 */
let hoverTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Reveal functions initially only when no higher-level entry points are available.
 */
let showFunctions = !snapshot.nodes.some(
  (node) => primaryNode(node) && ["screen", "entrypoint", "api"].includes(node.kind),
);

/**
 * Large workspaces open as a scope overview; source JSON remains complete.
 */
const overview = snapshot.nodes.length > 800 || snapshot.nodes.filter(primaryNode).length > 120;

/**
 * Drill into one scope while retaining summarized neighbors in the same graph.
 */
let expandedGroup: string | null = null;

/**
 * Sidebar disclosure has no effect on diagram geometry or viewport.
 */
let expandedListGroup: string | null = null;

/**
 * The explicitly selected entry bounds the detail graph to its source paths.
 */
let focusNode: string | null = null;

/**
 * Restore the overview camera after exploring individual entries.
 */
let overviewViewport: {
  /**
   * Overview scale before entry navigation.
   */
  zoom: number;

  /**
   * Overview translation before entry navigation.
   */
  pan: Position;
} | null = null;

/**
 * Incoming or outgoing evidence determines isolation even when methods are hidden.
 */
const connectedNodes = new Set(
  snapshot.edges.flatMap((edge) => (edge.from === edge.to ? [] : [edge.from, edge.to])),
);

/**
 * Optional isolation filtering concerns source relationships rather than caller counts.
 */
let hideDisconnected = false;

/**
 * Library call boundaries start hidden unless the report has nothing else to show.
 */
let showLibraries = !snapshot.nodes.some((node) => !libraryNode(node));

/**
 * Handoffs are not dependencies, so they are drawn only on request.
 */
let showHandoffs = false;

/**
 * Immutable membership indexes are reused across selection and hover events.
 */
const groupCache = new Map<string, ReturnType<typeof viewGroups>>();

/**
 * Rendered identities and their original memberships share the current projection.
 */
let visible: ReturnType<typeof projectView>;

/**
 * Keep source ownership separate from deployment units; start in service view.
 */
let grouping: "project" | "service" = "service";

/**
 * Search result currently selected through keyboard navigation.
 */
let searchIndex = -1;

/**
 * Ordered search results shared by pointer and keyboard selection.
 */
let searchMatches: GraphNode[] = [];

/**
 * Viewer graph initialized once after the report DOM is available.
 */
let graph: Core;

/**
 * Fonts for graph labels. The graph measures a label before drawing it, and when every named font
 * is missing the generic fallback can measure narrower than it draws, cutting off both ends of the
 * label; listing fonts each platform has keeps the two the same.
 */
const labelFont =
  '"Segoe UI Variable", "Segoe UI", "Yu Gothic UI", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Noto Sans CJK JP", Arial, sans-serif';

/**
 * Fonts for code-like labels, such as routes and tables, chosen the same way as [labelFont].
 */
const codeFont =
  '"Cascadia Code", Consolas, "SFMono-Regular", Menlo, "DejaVu Sans Mono", "Liberation Mono", monospace';

/**
 * Space kept between a label and the top and bottom edges of its node.
 */
const labelPadding = 8;

/**
 * Canvas context that measures label text the way the graph draws it.
 */
const measure = document.createElement("canvas").getContext("2d");

/**
 * Characters after which a line may break before the width runs out.
 */
const breakAfter = /[\s/._\-›:,、。・]/;

/**
 * Wrap text into at most `limit` lines of `width` pixels, breaking after separators when one is
 * near the end of a line; only text that still does not fit ends in an ellipsis.
 */
function wrapLines(text: string, width: number, limit: number, font: string): string[] {
  if (!measure || limit < 1) return [text];
  measure.font = font;
  /**
   * Whether characters fit on one line.
   */
  const fits = (characters: string[]) => measure.measureText(characters.join("")).width <= width;
  const lines: string[] = [];
  let rest = Array.from(text);
  while (rest.length) {
    if (fits(rest)) {
      lines.push(rest.join(""));
      break;
    }
    if (lines.length === limit - 1) {
      let end = rest.length;
      while (end > 1 && !fits([...rest.slice(0, end), "…"])) end--;
      lines.push(`${rest.slice(0, end).join("")}…`);
      break;
    }
    let end = 1;
    while (end < rest.length && fits(rest.slice(0, end + 1))) end++;
    const separator = rest.slice(0, end).findLastIndex((character) => breakAfter.test(character));
    if (separator >= end / 2) end = separator + 1;
    lines.push(rest.slice(0, end).join("").trimEnd());
    rest = rest.slice(end);
    while (rest[0] === " ") rest.shift();
  }
  return lines;
}

/**
 * Draw a node's whole label inside its box, using every line the box has room for. A collapsed
 * group keeps its count on the last line.
 */
function fitLabel(node: NodeSingular): void {
  const fontSize = node.numericStyle("font-size");
  const font = `${node.style("font-weight")} ${fontSize}px ${node.style("font-family")}`;
  const lineHeight = fontSize * (node.numericStyle("line-height") || 1);
  const limit = Math.max(1, Math.floor((node.height() - labelPadding) / lineHeight));
  const count: string | undefined = node.data("count");
  const lines = wrapLines(
    node.data("fullLabel"),
    node.numericStyle("text-max-width"),
    count ? Math.max(1, limit - 1) : limit,
    font,
  );
  node.data("label", [...lines, ...(count ? [count] : [])].join("\n"));
}

/**
 * Use position and labels for structure, with color highlighting traced dependencies.
 */
const styles: StylesheetStyle[] = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "text-valign": "center",
      "text-halign": "center",
      color: "#273345",
      "font-family": labelFont,
      "font-size": 16,
      "font-weight": 500,
      width: 180,
      height: 52,
      shape: "round-rectangle",
      "background-color": "#ffffff",
      "border-width": 1.3,
      "border-color": "#bbc7d7",
      "text-wrap": "wrap",
      "text-max-width": "164px",
      "overlay-opacity": 0,
    },
  },
  {
    selector: "node[kind = 'screen'], node[kind = 'entrypoint']",
    style: {
      width: 210,
      height: 56,
      "font-size": 17,
      "font-weight": 600,
      "border-width": 1.7,
      "text-max-width": "190px",
    },
  },
  {
    selector: "node[kind = 'api']",
    style: {
      width: 274,
      height: 46,
      "font-size": 14.5,
      "font-family": codeFont,
      "border-color": "#c5cedb",
      "text-max-width": "254px",
    },
  },
  {
    selector: "node[kind = 'store']",
    style: {
      shape: "barrel",
      width: 166,
      height: 48,
      "font-size": 15,
      "font-family": codeFont,
      "background-color": "#edf2f7",
      "border-color": "#b8c5d5",
      "text-max-width": "150px",
    },
  },
  {
    selector: "node[kind = 'external']",
    style: {
      shape: "hexagon",
      width: 252,
      height: 56,
      "background-color": "#f1f1fa",
      "border-color": "#c3c4d6",
      "font-size": 15,
      "text-max-width": "224px",
    },
  },
  {
    selector: "node[kind = 'function']",
    style: {
      width: 216,
      height: 38,
      "font-size": 14,
      "font-family": codeFont,
      "background-color": "#e9eef5",
      "border-width": 0,
      "text-max-width": "204px",
    },
  },
  {
    selector: "node[kind = 'boundary']",
    style: {
      "border-style": "dashed",
      "background-color": "#fafbfc",
      width: 252,
      "text-max-width": "230px",
    },
  },
  {
    selector: "node[kind = 'group']",
    style: {
      shape: "round-rectangle",
      "background-color": "#eaf0f8",
      "background-opacity": 0.55,
      "border-width": 1.2,
      "border-color": "#c0cede",
      padding: "24px",
      "text-valign": "top",
      "text-margin-y": -7,
      "text-events": "yes",
      "font-size": 17,
      "font-weight": 600,
      color: "#35465e",
      "text-max-width": "600px",
    },
  },
  {
    selector: "node[kind = 'summary']",
    style: {
      width: 290,
      height: 68,
      "font-size": 17,
      "font-weight": 600,
      "text-max-width": "266px",
      "border-width": 1.7,
    },
  },
  {
    selector: "node[kind = 'layer']",
    style: {
      width: 1,
      height: 1,
      "background-opacity": 0,
      "border-width": 0,
      "font-size": 18,
      "font-weight": 600,
      "text-max-width": "500px",
      events: "no",
    },
  },
  { selector: "node.project-related", style: { "border-color": "#829bb9", "border-width": 1.6 } },
  {
    selector: "edge",
    style: {
      width: 1.35,
      "line-color": "#aab7c8",
      "target-arrow-color": "#aab7c8",
      "target-arrow-shape": "triangle",
      "arrow-scale": 0.8,
      "curve-style": "bezier",
      "control-point-step-size": 52,
      "source-endpoint": "90deg",
      "target-endpoint": "270deg",
      opacity: 0.8,
      "overlay-opacity": 0,
      events: "no",
    },
  },
  {
    selector: "edge.routed",
    style: {
      "curve-style": "round-segments",
      "edge-distances": "node-position",
      "segment-weights": "data(segmentWeights)",
      "segment-distances": "data(segmentDistances)",
      "segment-radii": [10],
    },
  },
  {
    selector: "edge[inferred = 1]",
    style: { "line-style": "dashed", "line-dash-pattern": [7, 5] },
  },
  {
    selector: "edge[handoff = 1]",
    style: {
      "line-color": "#c48a3a",
      "target-arrow-color": "#c48a3a",
      "target-arrow-shape": "vee",
      "arrow-scale": 1.1,
      "line-style": "dashed",
      "line-dash-pattern": [2, 4],
    },
  },
  {
    selector: "edge.stacked",
    style: {
      "curve-style": "unbundled-bezier",
      "control-point-distances": "data(bend)",
      "control-point-weights": 0.5,
      "source-endpoint": "90deg",
      "target-endpoint": "90deg",
    },
  },
  { selector: "node[unresolved = 1]", style: { "border-style": "dashed" } },
  {
    selector: "node[kind = 'group'][muted = 1]",
    style: {
      "background-opacity": 0.18,
      "border-style": "dashed",
      "border-color": "#d5dde7",
      color: "#8a98a9",
      "font-size": 13,
      "font-weight": 500,
    },
  },
  {
    selector: "node[kind != 'group'][muted = 1]",
    style: {
      "background-color": "#fbfcfd",
      "border-color": "#cbd5e0",
      "border-width": 1,
      color: "#7d8b9c",
      "font-size": 12,
    },
  },
  {
    selector: "edge[muted = 1]",
    style: { "line-color": "#cfd8e3", "target-arrow-color": "#cfd8e3", width: 1, opacity: 0.6 },
  },
  { selector: "node.faded", style: { opacity: 0.17 } },
  { selector: "node.hover-muted-label", style: { opacity: 0.15 } },
  { selector: "edge.faded", style: { opacity: 0.08 } },
  {
    selector: "node.upstream",
    style: {
      "border-color": "#405acc",
      "border-width": 2,
      "background-color": "#edf0ff",
      color: "#253c9a",
    },
  },
  {
    selector: "node.downstream",
    style: {
      "border-color": "#087c73",
      "border-width": 2,
      "background-color": "#e8f6f2",
      color: "#125b54",
    },
  },
  {
    selector: "edge.upstream",
    style: { "line-color": "#405acc", "target-arrow-color": "#405acc", width: 2.4, opacity: 1 },
  },
  {
    selector: "edge.downstream",
    style: { "line-color": "#087c73", "target-arrow-color": "#087c73", width: 2.4, opacity: 1 },
  },
  {
    selector: "edge.handoff-related",
    style: { "line-color": "#a86a14", "target-arrow-color": "#a86a14", width: 2.2, opacity: 1 },
  },
  {
    selector: "node.active",
    style: {
      "border-color": "#24324b",
      "border-width": 2.8,
      "background-color": "#ffffff",
      color: "#172b42",
    },
  },
];

/**
 * Group source nodes by deployment unit or project root.
 */
function groups() {
  if (!groupCache.has(grouping)) groupCache.set(grouping, viewGroups(snapshot, grouping));
  return groupCache.get(grouping)!;
}

/**
 * Group callers exclude internal edges while retaining call-site locations.
 */
function callersFor(id: string) {
  const group = groups().find((item) => item.id === id);
  if (!group) return snapshot.edges.filter((edge) => edge.to === id);
  const ids = new Set(group.members.map((node) => node.id));
  return snapshot.edges.filter((edge) => ids.has(edge.to) && !ids.has(edge.from));
}

/**
 * Lanes and positions follow dependencies alone, so showing handoffs does not move nodes.
 */
function dependencies() {
  return visible.edges.filter((edge) => !edge.handoff);
}

/**
 * Collapsed and expanded edges refer to the same underlying source relationships.
 */
function rebuild(fit = true) {
  hoverLayout.reset();
  visible = projectView(snapshot, groups(), {
    overview,
    expanded: expandedGroup,
    focus: focusNode,
    showFunctions,
    hideDisconnected,
    showLibraries,
    showHandoffs,
  });
  element("empty-graph").hidden = visible.nodes.length > 0;
  const layout = layoutGraph(
    visible.groups,
    visible.nodes,
    dependencies(),
    element("graph").clientWidth,
    snapshot.layers,
    overview,
  );
  const parents = new Map(
    layout.groups
      .filter((item) => !visible.summaries.has(item.id))
      .flatMap((item) => item.members.map((node) => [node.id, item.id] as const)),
  );
  // Unresolved destinations stay beside their owners in quiet frames, nodes, and edges.
  const muted = new Set(
    layout.groups
      .filter((item) => item.unresolved)
      .flatMap((item) => [item.id, ...item.members.map((node) => node.id)]),
  );
  const elements: ElementDefinition[] = layout.groups
    .filter((item) => !visible.summaries.has(item.id))
    .map((item) => ({
      data: { id: item.id, label: item.label, kind: "group", muted: muted.has(item.id) ? 1 : 0 },
    }));
  elements.push(
    ...layout.layers.map((layer) => ({
      data: { id: `lane:${layer.id}`, label: layer.name, kind: "layer" },
      position: { x: layer.x, y: layer.y },
    })),
  );
  elements.push(
    ...visible.nodes.map((node) => ({
      data: {
        id: node.id,
        label: visible.summaries.has(node.id) ? node.label : displayLabel(node),
        fullLabel: visible.summaries.has(node.id)
          ? String(node.properties?.groupLabel ?? node.label)
          : displayLabel(node),
        kind: visible.summaries.has(node.id) ? "summary" : node.kind,
        ...(visible.summaries.has(node.id)
          ? {
              total: visible.summaries.get(node.id)!.length,
              count: summaryCount(visible.summaries.get(node.id)!.length),
            }
          : {}),
        unresolved: unresolvedTarget(node) ? 1 : 0,
        muted: muted.has(node.id) ? 1 : 0,
        ...(parents.has(node.id) ? { parent: parents.get(node.id) } : {}),
      },
      position: layout.positions.get(node.id),
    })),
  );
  elements.push(
    ...visible.edges.map((edge) => ({
      data: {
        id: edge.id,
        source: edge.from,
        target: edge.to,
        edgeIds: edge.edgeIds,
        inferred: edge.inferred ? 1 : 0,
        handoff: edge.handoff ? 1 : 0,
        muted: muted.has(edge.to) ? 1 : 0,
        summarized: visible.summaries.has(edge.from) || visible.summaries.has(edge.to),
      },
    })),
  );
  graph.batch(() => {
    graph.elements().remove();
    graph.add(elements);
    graph.nodes("[fullLabel]").forEach(fitLabel);
  });
  graph.edges("[handoff = 0][muted = 0]").forEach((edge) => {
    const source = edge.source();
    const target = edge.target();
    if (
      !source.parent().length ||
      !target.parent().length ||
      source.data("parent") === target.data("parent")
    )
      return;
    if (target.position().y <= source.position().y || target.position().x > source.position().x)
      return;
    const route = routeBelow(
      source.position(),
      target.position(),
      source.parent().boundingBox(),
      target.parent().boundingBox(),
    );
    edge.data({ segmentWeights: route.weights, segmentDistances: route.distances });
    edge.addClass("routed");
  });
  // An edge whose straight line would pass behind other entries, such as `A -> C` across the `B`
  // of `A -> B -> C`, detours through a free channel so it stays visible.
  const entries = graph.nodes().filter((node) => !["group", "layer"].includes(node.data("kind")));
  const boxes = new Map(
    entries.map((node) => [node.id(), node.boundingBox({ includeLabels: false })] as const),
  );
  const obstacles = [...boxes.values()];
  graph.edges(":not(.routed)").forEach((edge) => {
    const source = edge.source();
    const target = edge.target();
    if (source.same(target) || !boxes.has(source.id()) || !boxes.has(target.id())) return;
    const route = routeAround(
      source.position(),
      target.position(),
      boxes.get(source.id())!,
      boxes.get(target.id())!,
      obstacles,
    );
    if (!route) return;
    edge.data({ segmentWeights: route.weights, segmentDistances: route.distances });
    edge.addClass("routed");
  });
  // Handoffs often join entries stacked in one lane, as do edges to an owner's unresolved
  // destinations below it, so they arc beside the lane instead of crossing the entries between.
  graph.edges("[handoff = 1], [muted = 1]").forEach((edge) => {
    const source = edge.source();
    const target = edge.target();
    const gap = target.position().y - source.position().y;
    if (
      edge.hasClass("routed") ||
      Math.abs(target.position().x - source.position().x) >= source.width()
    )
      return;
    edge.data("bend", (gap < 0 ? 1 : -1) * Math.min(480, 120 + Math.abs(gap) * 0.5));
    edge.addClass("stacked");
  });
  buildList(visible.nodes);
  element("graph").dataset.nodeCount = String(visible.nodes.length);
  element("graph").dataset.edgeCount = String(visible.edges.length);
  if (fit && visible.nodes.length) fitGraph();
  highlight(pinned);
  updateViewport();
}

/**
 * Combine upstream and downstream traces without following a caller's sibling paths.
 */
function highlight(id: string | null, motion = false, keepAnchor = false) {
  clearTimeout(hoverTimer);
  current = id;
  const highlightedNodes = new Set<string>();
  element("graph").dataset.active = id ?? "";
  graph.batch(() => {
    graph
      .elements()
      .removeClass("faded upstream downstream active project-related handoff-related");
    // A collapsed group shows its member count unless a traced relationship touches it.
    graph.nodes("[kind = 'summary']").forEach((item) => {
      item.data("count", summaryCount(item.data("total")));
      fitLabel(item);
    });
    if (!id) return;
    const group = groups().find((item) => item.id === id);
    const node = snapshot.nodes.find((item) => item.id === id);
    const down = { nodes: new Set<string>(), edges: new Set<string>() };
    const up = { nodes: new Set<string>(), edges: new Set<string>() };
    const seeds = group ? group.members.map((item) => item.id) : [id];
    for (const [direction, result] of [
      ["down", down],
      ["up", up],
    ] as const) {
      if (direction === "up" && !group && ["screen", "entrypoint"].includes(node?.kind ?? ""))
        continue;
      const path = trace(snapshot, seeds, direction);
      for (const item of path.nodes) {
        result.nodes.add(item);
        highlightedNodes.add(item);
      }
      for (const item of path.edges) result.edges.add(item);
    }
    graph.elements().not("node[kind = 'group'], node[kind = 'layer']").addClass("faded");
    for (const [result, name] of [
      [up, "upstream"],
      [down, "downstream"],
    ] as const) {
      graph.nodes().forEach((item) => {
        const members = visible.summaries.get(item.id());
        if (
          members
            ? members.some((member) => result.nodes.has(member.id))
            : result.nodes.has(item.id())
        ) {
          item.removeClass("faded").addClass(name);
          item.parent().addClass("project-related");
        }
      });
      graph.edges("[handoff = 0]").forEach((edge) => {
        const edgeIds: string[] = edge.data("edgeIds");
        if (
          edge.data("summarized")
            ? edgeIds.some((edgeId) => result.edges.has(edgeId))
            : edgeIds.every((edgeId) => result.edges.has(edgeId))
        )
          edge.removeClass("faded").addClass(name);
      });
    }
    // Arrows into and out of a collapsed group count only the members they touch.
    graph.nodes("[kind = 'summary']").forEach((item) => {
      if (item.id() === id) return;
      const related = (visible.summaries.get(item.id()) ?? []).filter(
        (member) => up.nodes.has(member.id) || down.nodes.has(member.id),
      ).length;
      if (related) {
        item.data("count", summaryCount(item.data("total"), related));
        fitLabel(item);
      }
    });
    graph.getElementById(id).removeClass("upstream downstream faded").addClass("active");
    graph
      .edges("[handoff = 1]")
      .filter((edge) => edge.source().is(".active, .downstream"))
      .forEach((edge) => {
        edge.removeClass("faded").addClass("handoff-related");
        edge.target().removeClass("faded");
      });
  });
  for (const button of element("graph-list").querySelectorAll<HTMLButtonElement>(
    "button[data-node]",
  )) {
    button.setAttribute("aria-pressed", String(button.dataset.node === pinned));
    button.dataset.highlighted = String(!id || highlightedNodes.has(button.dataset.node!));
  }
  for (const button of element("graph-list").querySelectorAll<HTMLButtonElement>(
    "button[data-group]",
  ))
    button.setAttribute("aria-pressed", String(button.dataset.group === pinned));
  if (!id) hoverLayout.restore(motion);
  else if (motion)
    hoverTimer = setTimeout(() => {
      if (current === id && !pinned) hoverLayout.preview(id, keepAnchor);
    }, 120);
}

/**
 * Provide the same node selection through mouse and keyboard navigation.
 */
function buildList(nodes: GraphNode[]) {
  const list = element("graph-list");
  list.replaceChildren();
  const visibleIds = new Set(nodes.map((node) => node.id));
  const depths = new Map(
    viewLayers(nodes, dependencies(), snapshot.layers).map((item) => [item.id, item.depth]),
  );
  const ordered = (overview ? groups() : visible.groups).toSorted((a, b) => {
    return (
      (depths.get(a.layer) ?? 0) - (depths.get(b.layer) ?? 0) ||
      a.layer.localeCompare(b.layer) ||
      a.label.localeCompare(b.label)
    );
  });
  let previousLayer: string | null = null;
  for (const group of ordered) {
    const collapsed = overview && expandedListGroup !== group.id;
    const eligible = group.members.filter(
      (node) =>
        (!hideDisconnected || connectedNodes.has(node.id)) && (showLibraries || !libraryNode(node)),
    );
    const hasPrimary = eligible.some(primaryNode);
    const matching = overview
      ? eligible.filter((node) => showFunctions || primaryNode(node) || !hasPrimary)
      : group.members.filter((node) => visibleIds.has(node.id) && !visible.summaries.has(node.id));
    if (!eligible.length || (!matching.length && !collapsed)) continue;
    if (previousLayer !== group.layer) {
      const layer = document.createElement("h2");
      layer.className = "layer-heading";
      layer.textContent =
        snapshot.layers?.find((item) => item.id === group.layer)?.name ?? group.layer;
      list.append(layer);
      previousLayer = group.layer;
    }
    const heading = document.createElement("h3");
    const groupButton = document.createElement("button");
    groupButton.className = "group-title";
    groupButton.dataset.group = group.id;
    groupButton.setAttribute("aria-pressed", "false");
    const contentId = `list:${group.id}`;
    if (overview) {
      groupButton.setAttribute("aria-expanded", String(!collapsed));
      groupButton.setAttribute("aria-controls", contentId);
    }
    groupButton.textContent = `${collapsed ? "› " : ""}${group.label}`;
    groupButton.addEventListener("click", () => {
      if (overview) {
        hoverLayout.restore(false);
        expandedListGroup = expandedListGroup === group.id ? null : group.id;
        const scrollTop = list.scrollTop;
        buildList(visible.nodes);
        highlight(pinned);
        list.scrollTop = scrollTop;
        element("graph-list")
          .querySelector<HTMLButtonElement>(`button[data-group="${CSS.escape(group.id)}"]`)
          ?.focus();
      } else selectGroup(group.id);
    });
    groupButton.addEventListener("focus", () => {
      if (!pinned) highlight(group.id);
    });
    heading.append(groupButton);
    list.append(heading);
    const content = document.createElement("div");
    content.id = contentId;
    content.hidden = collapsed;
    list.append(content);
    if (collapsed) continue;
    for (const node of matching) {
      const button = document.createElement("button");
      button.textContent = displayLabel(node);
      button.dataset.node = node.id;
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("pointerenter", () => {
        if (!pinned) highlight(node.id, true);
      });
      button.addEventListener("pointerleave", () => {
        if (!pinned) highlight(null, true);
      });
      button.addEventListener("focus", () => {
        if (!pinned) highlight(node.id);
      });
      button.addEventListener("click", () => select(node.id));
      content.append(button);
    }
  }
}

/**
 * Insert labels and source as DOM text rather than interpreting them as HTML.
 */
function select(id: string) {
  if (!graph.getElementById(id).length) revealNode(id);
  element("group-members").hidden = true;
  element("connections-panel").classList.remove("group-summary");
  pinned = id;
  const node = snapshot.nodes.find((item) => item.id === id)!;
  element("graph").dataset.selected = id;
  element("details").hidden = false;
  element("detail-title").textContent = displayLabel(node);
  element("detail-title").title = displayLabel(node);
  element("detail-project").textContent =
    snapshot.projects.find((item) => item.id === node.projectId)?.root ?? node.projectId;
  element("detail-runtime").textContent = runtimeLabel(node.runtime);
  element("detail-location").textContent = locationLabel(node);
  const path = trace(snapshot, id, "down");
  const gaps = callGapLabels(
    snapshot.unresolved.filter((item) => unresolvedInScope(item, path.nodes)),
  );
  const inferred = snapshot.edges.some(
    (edge) => path.edges.has(edge.id) && edge.confidence !== "resolved",
  );
  if (snapshot.edges.some((edge) => path.edges.has(edge.id) && edge.confidence === "candidate"))
    gaps.push("接続先候補あり");
  element("detail-confidence").textContent =
    node.properties?.missingApiDefinition === true
      ? missingApiLabel
      : unresolvedTarget(node)
        ? "接続先未解決"
        : gaps.length
          ? gaps.join(" ・ ")
          : inferred
            ? "推定を含む"
            : "定義・参照を特定";
  if (node.properties?.runtimeDestination === true)
    element("detail-confidence").textContent = "実行時に決定";
  for (const side of ["up", "down"] as const) {
    const container = element(side === "up" ? "incoming" : "outgoing");
    container.replaceChildren();
    for (const related of neighbors(snapshot, id, side)) {
      const button = document.createElement("button");
      const relation = document.createElement("span");
      relation.className = "relation";
      const edge = snapshot.edges.find(
        (item) =>
          !handoffEdge(item) &&
          (side === "up"
            ? item.from === related.id && item.to === id
            : item.from === id && item.to === related.id),
      )!;
      relation.textContent =
        edge.kind === "read" ? "READ" : edge.kind === "write" ? "WRITE" : kindLabel(related);
      const label = document.createElement("span");
      label.textContent = related.label;
      button.append(relation, label);
      button.addEventListener("click", () => select(related.id));
      container.append(button);
    }
    if (!container.childElementCount) {
      const none = document.createElement("p");
      none.className = "none";
      none.textContent = "なし";
      container.append(none);
    }
  }
  fillHandoffs(
    snapshot.edges.filter((edge) => handoffEdge(edge) && edge.to === id).map((edge) => edge.from),
    snapshot.edges
      .filter((edge) => handoffEdge(edge) && path.nodes.has(edge.from))
      .map((edge) => edge.to),
  );
  const source = snapshot.sources?.[node.file];
  element("source-tab").hidden =
    source === undefined || node.properties?.sourceRole === "reference";
  const callers = callersFor(id);
  buildCallsites(callers);
  switchTab("connections");
  highlight(id);
  graph.resize();
  keepSelectionVisible();
  if (innerWidth < 700 && element("sidebar").dataset.collapsed === "false") setSidebar(false);
  element("announcement").textContent =
    `${node.label}を選択しました。${neighbors(snapshot, id, "up").length}件の呼び出し元、${neighbors(snapshot, id, "down").length}件の呼び出し先。`;
}

/**
 * Summarize a deployment unit's members and dependencies outside the unit.
 */
function selectGroup(id: string) {
  const group = groups().find((item) => item.id === id)!;
  if (overview) {
    expandedListGroup = id;
    buildList(visible.nodes);
  }
  pinned = id;
  element("graph").dataset.selected = id;
  element("details").hidden = false;
  element("detail-title").textContent = group.label;
  element("detail-project").textContent = group.root;
  element("detail-runtime").textContent =
    snapshot.layers?.find((item) => item.id === group.layer)?.name ?? group.layer;
  element("detail-location").textContent = group.root;
  element("detail-confidence").textContent = "";
  element("source-tab").hidden = true;
  element("group-members").hidden = false;
  element("connections-panel").classList.add("group-summary");
  fillHandoffs([], []);
  const ids = new Set(group.members.map((node) => node.id));
  for (const side of ["up", "down"] as const) {
    const edges = snapshot.edges.filter(
      (edge) =>
        !handoffEdge(edge) &&
        (side === "up"
          ? ids.has(edge.to) && !ids.has(edge.from)
          : ids.has(edge.from) && !ids.has(edge.to)),
    );
    const neighbors = [...new Set(edges.map((edge) => (side === "up" ? edge.from : edge.to)))].map(
      (key) => snapshot.nodes.find((node) => node.id === key)!,
    );
    fillGroupItems(element(side === "up" ? "incoming" : "outgoing"), neighbors);
  }
  fillGroupItems(
    element("members"),
    group.members.filter((node) => primaryNode(node) || showFunctions),
  );
  buildCallsites(callersFor(id));
  switchTab("connections");
  highlight(id);
  graph.resize();
  keepSelectionVisible();
  if (innerWidth < 700 && element("sidebar").dataset.collapsed === "false") setSidebar(false);
}

/**
 * List where execution comes from and moves on to, apart from the node's dependencies.
 */
function fillHandoffs(sources: string[], targets: string[]) {
  for (const [id, keys] of [
    ["handoff-incoming", sources],
    ["handoff-outgoing", targets],
  ] as const) {
    const nodes = [...new Set(keys)].map((key) => snapshot.nodes.find((node) => node.id === key)!);
    element(`${id}-section`).hidden = !nodes.length;
    fillGroupItems(element(id), nodes);
  }
}

/**
 * Provide kind or service context for links in group details.
 */
function fillGroupItems(container: HTMLElement, nodes: GraphNode[]) {
  container.replaceChildren();
  for (const node of nodes) {
    const button = document.createElement("button");
    const context = document.createElement("span");
    context.className = "relation";
    context.textContent =
      container.id === "members" || ["store", "external", "boundary"].includes(node.kind)
        ? kindLabel(node)
        : (snapshot.services.find((item) => item.id === node.serviceId)?.name ?? node.projectId);
    const label = document.createElement("span");
    label.textContent = displayLabel(node);
    button.append(context, label);
    button.addEventListener("click", () => select(node.id));
    container.append(button);
  }
  if (!nodes.length) container.textContent = "なし";
}

/**
 * Share the call-site list between individual symbols and whole groups.
 */
function buildCallsites(callers: GraphEdge[]) {
  element("callsites-tab").hidden = callers.length === 0;
  element("callsite-list").replaceChildren();
  for (const edge of callers) {
    const button = document.createElement("button");
    const caller = snapshot.nodes.find((item) => item.id === edge.from)!;
    const name = document.createElement("span");
    name.textContent = caller.label;
    const path = document.createElement("span");
    path.className = "callsite-path";
    path.textContent = locationLabel(edge);
    button.dataset.edge = edge.id;
    button.append(name, path);
    button.addEventListener("click", () => selectCallsite(edge));
    element("callsite-list").append(button);
  }
}

/**
 * Display captured source literally without requiring a language grammar in the viewer.
 */
function colorCode(parent: HTMLElement, line: string) {
  parent.textContent = line || " ";
}

/**
 * Switch detail tabs and restore the selected definition or call-site location.
 */
function switchTab(tab: "connections" | "definition" | "callsites") {
  element("connections-panel").hidden = tab !== "connections";
  element("source-panel").hidden = tab === "connections";
  element("source-panel").setAttribute(
    "aria-labelledby",
    tab === "callsites" ? "callsites-tab" : "source-tab",
  );
  element("connections-tab").setAttribute("aria-selected", String(tab === "connections"));
  element("source-tab").setAttribute("aria-selected", String(tab === "definition"));
  element("callsites-tab").setAttribute("aria-selected", String(tab === "callsites"));
  element("callsite-list").hidden = tab !== "callsites";
  element("callsite-evidence").hidden = true;
  const node = snapshot.nodes.find((item) => item.id === pinned);
  const group = groups().find((item) => item.id === pinned);
  if (!node && !group) return;
  if (tab === "callsites") {
    const caller = callersFor(pinned!)[0];
    if (caller) selectCallsite(caller);
  } else if (group) {
    element("detail-location").textContent = group.root;
    element("detail-project").textContent = group.root;
    element("detail-runtime").textContent =
      grouping === "service" ? "サービス・アプリ" : "プロジェクト";
  } else {
    element("detail-location").textContent = locationLabel(node!);
    element("detail-project").textContent =
      snapshot.projects.find((item) => item.id === node!.projectId)?.root ?? node!.projectId;
    element("detail-runtime").textContent = node!.executionContexts?.length
      ? [...new Set(node!.executionContexts.map((context) => context.name))].join(" / ")
      : runtimeLabel(node!.runtime);
    element("detail-runtime").title =
      node!.executionContexts
        ?.map(
          (context) =>
            `${context.evidence} (${context.confidence}) ${context.file}:${context.line}`,
        )
        .join("\n") ?? "";
    if (tab === "definition") showSource(node!.file, node!.line);
  }
}

/**
 * Display the selected call site's location, which may differ from the definition file.
 */
function selectCallsite(edge: GraphEdge) {
  element("detail-location").textContent = locationLabel(edge);
  const evidence = element("callsite-evidence");
  evidence.hidden = !edge.evidence;
  evidence.textContent = edge.evidence
    ? `${edge.confidence === "candidate" ? "候補" : edge.confidence === "inferred" ? "推定" : "特定"} ${edge.evidence}`
    : "";
  const caller = snapshot.nodes.find((node) => node.id === edge.from)!;
  element("detail-project").textContent =
    snapshot.projects.find((item) => item.id === caller.projectId)?.root ?? caller.projectId;
  element("detail-runtime").textContent = runtimeLabel(caller.runtime);
  for (const button of element("callsite-list").querySelectorAll("button"))
    button.setAttribute("aria-pressed", String(button.dataset.edge === edge.id));
  showSource(edge.file, edge.line);
}

/**
 * Retain source locations when code is omitted; never fetch missing source bodies.
 */
function showSource(file: string, selectedLine: number) {
  const source = snapshot.sources?.[file];
  element("source-lines").replaceChildren();
  element("source-unavailable").hidden = source !== undefined;
  if (source === undefined) return;
  source.split("\n").forEach((line, index) => {
    const item = document.createElement("li");
    if (index + 1 === selectedLine) item.className = "active-line";
    colorCode(item, line);
    element("source-lines").append(item);
  });
  element("source-lines").querySelector(".active-line")?.scrollIntoView({ block: "center" });
}

/**
 * Share selection cleanup across background clicks, closing details, and Escape.
 */
function clearSelection() {
  pinned = null;
  element("graph").dataset.selected = "";
  element("details").hidden = true;
  highlight(null);
  graph.resize();
}

/**
 * Keep selected paths above the details pane, zooming in from small overviews.
 * Hover does not trigger this adjustment or change node positions.
 */
function keepSelectionVisible() {
  const selectedGroup =
    pinned && groups().some((group) => group.id === pinned) ? graph.getElementById(pinned) : null;
  if (selectedGroup?.length) {
    const box = selectedGroup.renderedBoundingBox();
    if (box.h > graph.height() - 120) {
      graph.panBy({ x: 40 - box.x1, y: 40 - box.y1 });
      return;
    }
  }
  if (pinned && graph.zoom() < 0.45) {
    const selected = graph.getElementById(pinned).renderedPosition();
    graph.zoom({ level: 0.75, renderedPosition: selected });
  }
  const related = graph.nodes(".active, .upstream, .downstream");
  if (!related.length) return;
  const box = related.renderedBoundingBox();
  const margin = 34;
  const bottomMargin = 94;
  let x = 0;
  let y = 0;
  if (box.x2 > graph.width() - margin) x = graph.width() - margin - box.x2;
  if (box.x1 + x < margin) x = margin - box.x1;
  if (box.h < graph.height() - margin - bottomMargin) {
    if (box.y2 > graph.height() - bottomMargin) y = graph.height() - bottomMargin - box.y2;
    if (box.y1 + y < margin) y = margin - box.y1;
  } else {
    const selected = pinned ? graph.getElementById(pinned).renderedPosition() : null;
    if (selected && selected.y > graph.height() - 70) y = graph.height() - 70 - selected.y;
  }
  if (x || y) graph.panBy({ x, y });
}

/**
 * Update the displayed zoom percentage after viewport changes.
 */
function updateViewport() {
  element("zoom-level").textContent = `${Math.round(graph.zoom() * 100)}%`;
  element("graph").dataset.viewport = JSON.stringify({ zoom: graph.zoom(), pan: graph.pan() });
}

/**
 * Fit the graph only after an explicit action or a change in visible content.
 */
function fitGraph() {
  graph.fit(undefined, 45);
  if (graph.zoom() < 0.65) {
    graph.zoom(0.65);
    const box = graph.elements().boundingBox();
    graph.pan({ x: 45 - box.x1 * graph.zoom(), y: 45 - box.y1 * graph.zoom() });
  }
  if (graph.zoom() > 1.08)
    graph.zoom({ level: 1.08, renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 } });
}

/**
 * Search without hiding the graph and navigate directly to a result's details.
 */
function updateSearch() {
  const query = element<HTMLInputElement>("search").value.trim().toLowerCase();
  const results = element("search-results");
  results.replaceChildren();
  searchMatches = query
    ? snapshot.nodes
        .filter((node) => `${node.label} ${node.file}`.toLowerCase().includes(query))
        .sort(
          (left, right) =>
            Number(right.label.toLowerCase() === query) -
            Number(left.label.toLowerCase() === query),
        )
        .slice(0, 12)
    : [];
  searchIndex = -1;
  results.hidden = !query;
  element("search").setAttribute("aria-expanded", String(!!query));
  element("search").removeAttribute("aria-activedescendant");
  searchMatches.forEach((node, index) => {
    const button = document.createElement("button");
    button.id = `search-match-${index}`;
    button.className = "search-result";
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", "false");
    button.tabIndex = -1;
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = kindLabel(node);
    const label = document.createElement("span");
    label.className = "result-label";
    label.textContent = node.label;
    button.append(kind, label);
    button.addEventListener("click", () => chooseSearch(node.id));
    results.append(button);
  });
  if (query && !searchMatches.length) {
    const message = document.createElement("p");
    message.className = "no-results";
    message.textContent = "見つかりませんでした。";
    results.append(message);
  }
}

/**
 * Reveal methods before navigating to a function selected through search.
 */
function revealNode(id: string) {
  const node = snapshot.nodes.find((item) => item.id === id)!;
  if (!primaryNode(node)) {
    showFunctions = true;
    element<HTMLInputElement>("show-functions").checked = true;
  }
  if (
    hideDisconnected &&
    !snapshot.edges.some((edge) => edge.from !== edge.to && (edge.from === id || edge.to === id))
  ) {
    hideDisconnected = false;
    element<HTMLInputElement>("hide-disconnected").checked = false;
  }
  if (!showLibraries && libraryNode(node)) {
    showLibraries = true;
    element<HTMLInputElement>("show-libraries").checked = true;
  }
  if (overview) {
    if (!focusNode) {
      hoverLayout.restore(false);
      overviewViewport = { zoom: graph.zoom(), pan: { ...graph.pan() } };
    }
    focusNode = id;
    expandedGroup = groups().find((group) => group.members.some((item) => item.id === id))!.id;
    expandedListGroup = expandedGroup;
  }
  rebuild(!overview);
}

/**
 * Search reveals the selected node's scope before opening its source evidence.
 */
function chooseSearch(id: string) {
  element<HTMLInputElement>("search").value = "";
  updateSearch();
  setSearch(false);
  revealNode(id);
  select(id);
  element("graph").focus();
}

element("analysis-coverage").textContent = [
  `解析済み ${snapshot.coverage.analyzed} / ${snapshot.coverage.files} ファイル`,
  ...callGapLabels(snapshot.unresolved, true),
].join(" ・ ");
element("explain-analysis").addEventListener("click", () => openBoundaryReport());
element("explain-selection").addEventListener("click", () => {
  if (!pinned) return;
  const selected = snapshot.nodes.find((node) => node.id === pinned);
  if (selected?.properties?.missingApiDefinition === true) {
    const callers = new Set(neighbors(snapshot, pinned, "up").map((node) => node.id));
    openBoundaryReport(callers, `${selected.properties.protocol}:${selected.label}`);
    return;
  }
  const group = groups().find((item) => item.id === pinned);
  const scope = group
    ? new Set(group.members.map((item) => item.id))
    : trace(snapshot, pinned, "down").nodes;
  openBoundaryReport(scope);
});
graph = cytoscape({
  container: element("graph"),
  elements: [],
  style: styles,
  layout: { name: "preset" },
  minZoom: 0.015,
  maxZoom: 2.4,
  wheelSensitivity: 4,
  userPanningEnabled: true,
  autoungrabify: true,
  boxSelectionEnabled: false,
  selectionType: "single",
});
/**
 * Temporary hover motion shares the graph's own animation and interruption lifecycle.
 */
const hoverLayout = createHoverLayout(graph);

element("graph").addEventListener("wheel", () => hoverLayout.restore(false), {
  capture: true,
  passive: true,
});

element("graph").addEventListener("pointerleave", () => {
  if (!pinned) highlight(null, true);
});

graph.on("mouseover", "node[kind != 'group'][kind != 'summary'][kind != 'layer']", (event) => {
  element("graph").style.cursor = "pointer";
  if (!pinned) highlight(event.target.id(), true, true);
});
graph.on("mouseout", "node[kind != 'group'][kind != 'summary'][kind != 'layer']", () => {
  element("graph").style.cursor = "default";
  if (!pinned) highlight(null, true);
});
graph.on("tap", "node", (event) => {
  if (["group", "summary"].includes(event.target.data("kind"))) selectGroup(event.target.id());
  else select(event.target.id());
});
graph.on("tap", (event) => {
  if (event.target === graph) clearSelection();
});
graph.on("pan zoom", updateViewport);

document.querySelector(".brand")!.addEventListener("click", (event) => {
  event.preventDefault();
  clearSelection();
  expandedGroup = null;
  returnToOverview();
});
/**
 * Return to the original overview scale and position after following a source entry.
 */
function returnToOverview() {
  clearSelection();
  expandedGroup = null;
  expandedListGroup = null;
  focusNode = null;
  const camera = overviewViewport;
  overviewViewport = null;
  rebuild(!camera);
  if (camera) {
    graph.zoom(camera.zoom);
    graph.pan(camera.pan);
  }
}

element("reset").addEventListener("click", returnToOverview);
element("close-details").addEventListener("click", () => {
  clearSelection();
  element("graph").focus();
});
element("connections-tab").addEventListener("click", () => switchTab("connections"));
element("source-tab").addEventListener("click", () => switchTab("definition"));
element("callsites-tab").addEventListener("click", () => switchTab("callsites"));
element("zoom-in").addEventListener("click", () => {
  hoverLayout.restore(false);
  graph.zoom({
    level: Math.min(2.4, graph.zoom() * 1.2),
    renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 },
  });
});
element("zoom-out").addEventListener("click", () => {
  hoverLayout.restore(false);
  graph.zoom({
    level: Math.max(0.015, graph.zoom() / 1.2),
    renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 },
  });
});
element("zoom-level").addEventListener("click", () => {
  hoverLayout.restore(false);
  graph.zoom({ level: 1, renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 } });
});
element("show-functions").addEventListener("change", () => {
  showFunctions = element<HTMLInputElement>("show-functions").checked;
  const node = snapshot.nodes.find((node) => node.id === pinned);
  if (!showFunctions && node && !primaryNode(node)) clearSelection();
  rebuild();
});
element("hide-disconnected").addEventListener("change", () => {
  hideDisconnected = element<HTMLInputElement>("hide-disconnected").checked;
  clearSelection();
  rebuild();
});
element("show-libraries").addEventListener("change", () => {
  showLibraries = element<HTMLInputElement>("show-libraries").checked;
  const node = snapshot.nodes.find((node) => node.id === pinned);
  if (!showLibraries && node && libraryNode(node)) clearSelection();
  rebuild();
});
element("show-handoffs").addEventListener("change", () => {
  showHandoffs = element<HTMLInputElement>("show-handoffs").checked;
  rebuild();
});
element("grouping").addEventListener("change", () => {
  grouping = element<HTMLSelectElement>("grouping").value as "project" | "service";
  clearSelection();
  expandedGroup = null;
  expandedListGroup = null;
  focusNode = null;
  overviewViewport = null;
  rebuild();
});
element("show-list").addEventListener("click", () =>
  setSidebar(element("sidebar").dataset.collapsed === "true"),
);
element("open-list").addEventListener("click", () => setSidebar(true));
element("settings-button").addEventListener("click", () =>
  setSettings(element("view-settings").hidden === true),
);
element("close-settings").addEventListener("click", () => setSettings(false, true));
element("search").addEventListener("input", updateSearch);

element("search-button").addEventListener("click", () =>
  setSearch(element("search-panel").dataset.open !== "true"),
);

element("close-search").addEventListener("click", () => setSearch(false, true));

compactHeader.addEventListener("change", () =>
  setSearch(false, element("search-panel").dataset.open === "true"),
);
element("search").addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    searchIndex = Math.max(
      0,
      Math.min(searchMatches.length - 1, searchIndex + (event.key === "ArrowDown" ? 1 : -1)),
    );
    for (const [index, option] of [
      ...element("search-results").querySelectorAll("[role='option']"),
    ].entries())
      option.setAttribute("aria-selected", String(index === searchIndex));
    if (searchMatches[searchIndex])
      element("search").setAttribute("aria-activedescendant", `search-match-${searchIndex}`);
  } else if (event.key === "Enter" && searchMatches.length) {
    event.preventDefault();
    chooseSearch(searchMatches[Math.max(0, searchIndex)].id);
  }
});
document.addEventListener("pointerdown", (event) => {
  const target = event.target as HTMLElement;
  if (target.closest("#analysis-evidence")) return;
  if (!target.closest(".settings-control")) setSettings(false);
  if (!target.closest(".navigation-tools")) setSearch(false);
});
document.addEventListener("focusin", (event) => {
  const target = event.target as HTMLElement;
  if (target.closest("#analysis-evidence")) return;
  if (!target.closest(".settings-control")) setSettings(false);
  if (!target.closest(".navigation-tools")) setSearch(false);
});
document.addEventListener("keydown", (event) => {
  if (element<HTMLDialogElement>("analysis-evidence").open) return;
  if (event.key === "Escape") {
    if (!element("view-settings").hidden) {
      setSettings(false, true);
      return;
    }
    if (compactHeader.matches && element("search-panel").dataset.open === "true") {
      event.preventDefault();
      setSearch(false, true);
      return;
    }
    element<HTMLInputElement>("search").value = "";
    updateSearch();
    clearSelection();
  }
  if (event.key === "/" && !(event.target instanceof HTMLInputElement)) {
    event.preventDefault();
    setSearch(true);
  }
});
element("graph").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && current) {
    event.preventDefault();
    if (groups().some((group) => group.id === current)) selectGroup(current);
    else select(current);
    return;
  }
  if (!event.key.startsWith("Arrow")) return;
  event.preventDefault();
  const nodes = visible.nodes;
  const active = nodes.find((node) => node.id === current);
  const position = active ? graph.getElementById(active.id).position() : null;
  const next = position
    ? nodes
        .filter((node) => node.id !== active!.id)
        .map((node) => ({ node, point: graph.getElementById(node.id).position() }))
        .filter(({ point }) =>
          event.key === "ArrowRight"
            ? point.x > position.x
            : event.key === "ArrowLeft"
              ? point.x < position.x
              : event.key === "ArrowDown"
                ? point.y > position.y
                : point.y < position.y,
        )
        .sort((left, right) => {
          const horizontal = event.key === "ArrowRight" || event.key === "ArrowLeft";

          /**
           * Rank keyboard-navigation candidates along the requested axis with a cross-axis penalty.
           */
          const distance = (point: {
            /**
             * Horizontal graph-model coordinate before viewport pan and zoom.
             */
            x: number;

            /**
             * Vertical graph-model coordinate before viewport pan and zoom.
             */
            y: number;
          }) =>
            horizontal
              ? Math.abs(point.x - position.x) + Math.abs(point.y - position.y) * 2
              : Math.abs(point.y - position.y) + Math.abs(point.x - position.x) * 3;
          return distance(left.point) - distance(right.point);
        })[0]?.node
    : nodes[0];
  if (next) {
    clearSelection();
    highlight(next.id);
    element("announcement").textContent = next.label;
  }
});

element<HTMLInputElement>("show-functions").checked = showFunctions;
element<HTMLInputElement>("show-libraries").checked = showLibraries;
element("handoff-toggle").hidden = !snapshot.edges.some(handoffEdge);
setSidebar(innerWidth >= 900, false);
rebuild();
new ResizeObserver(() => {
  graph.resize();
  updateViewport();
}).observe(element("graph"));
document.documentElement.dataset.ready = "true";
