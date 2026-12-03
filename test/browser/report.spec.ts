import { test, expect } from "@playwright/test";
import { readFile, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { sourceWorkspace, fixture } from "../helpers.ts";
import { analyze } from "../../src/analyze.ts";
import { createTypeScriptAdapter } from "../../addons/typescript/src/index.ts";
import { webRules, scriptExtensions } from "../rules.ts";
import { createHttpResolver } from "../../addons/http/src/index.ts";
import { renderReport } from "../../src/report.ts";
import type { Snapshot } from "../../src/model.ts";
import type { Position, BoundingBox12 } from "cytoscape";
import { layoutGraph, viewGroups } from "../../src/viewer/layout.ts";
import { libraryNode, projectView } from "../../src/viewer/projection.ts";

/**
 * Temporary source workspace and generated reports owned by this browser-test worker.
 */
let root: string;

/**
 * Analyzed fixture used to locate graph identities independently of layout coordinates.
 */
let snapshot: Snapshot;

/**
 * Multiple deployment rows exercise paths that initially extend below the visible canvas.
 */
let hoverFixture: Snapshot;

/**
 * Collapsed deployment summaries must remain still until explicitly selected.
 */
let overviewFixture: Snapshot;

test.beforeAll(async () => {
  root = await sourceWorkspace({
    "web/package.json": '{"name":"web","dependencies":{"react":"*"}}',
    "web/routes.tsx": `import {createFileRoute} from '@tanstack/react-router';import {load,detail} from './load.ts';export const List=createFileRoute('/items')({loader:load});export const Detail=createFileRoute('/detail')({loader:detail});`,
    "web/load.ts": `export async function load(){\n  const items=await fetch('/api/items');\n  const categories=await fetch('/api/categories');\n  await fetch('/api/missing');\n  await fetch('/elsewhere/missing');\n  return 'SOURCE_ONLY_MARKER';\n}\nexport async function detail(){\n  return fetch('/api/categories');\n}\n`,
    "api/package.json": '{"name":"catalog-api"}',
    "api/main.ts": `import {Hono} from 'hono';const app=new Hono();\napp.get('/api/items',()=>db.prepare('SELECT * FROM items').all());\napp.get('/api/categories',()=>db.prepare('SELECT * FROM categories').all());\n`,
  });
  snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    resolvers: [createHttpResolver([], ["/api"])],
    details: true,
  });
  snapshot.diagnostics.push({
    code: "TEST_ROUTE_DIAGNOSTIC",
    file: "api/main.ts",
    line: 2,
    message: "A captured route requires review.",
  });
  const assets = {
    script: await readFile("dist/assets/viewer.js", "utf8"),
    style: await readFile("dist/assets/viewer.css", "utf8"),
  };
  await writeFile(join(root, "details.html"), renderReport(snapshot, assets));
  await writeFile(
    join(root, "normal.html"),
    renderReport({ ...snapshot, sources: undefined }, assets),
  );
  await writeFile(join(root, "native.html"), renderReport(fixture(), assets));
  const candidate = fixture();
  candidate.edges[0].confidence = "candidate";
  candidate.edges[0].evidence = "HTTP suffix match (3 matching segments)";
  await writeFile(join(root, "candidate.html"), renderReport(candidate, assets));
  const large = fixture();
  large.layers = [
    { id: "ui", name: "Presentation", depth: 0 },
    { id: "server", name: "Application", depth: 1 },
    { id: "records", name: "Persistence", depth: 2 },
  ];
  large.projects = [
    { id: "client", name: "Client", root: "client", layer: "ui" },
    { id: "backend", name: "Backend", root: "backend", layer: "server" },
  ];
  large.services = large.projects.map((item) => ({
    id: item.id,
    projectId: item.id,
    name: item.name,
    root: item.root,
    addresses: {},
    bindings: [],
  }));
  const template = { ...large.nodes[0], file: "src/Disconnected screen.ts" };
  const edge = large.edges[0];
  large.nodes = [
    {
      ...template,
      id: "records",
      label: "records",
      projectId: "backend",
      serviceId: "backend",
      kind: "store",
      layer: "records",
    },
  ];
  large.edges = [];
  for (let index = 0; index < 80; index++) {
    for (const owner of large.projects) {
      const id = `${owner.id}-${index}`;
      large.nodes.push({
        ...template,
        id,
        label: id,
        projectId: owner.id,
        serviceId: owner.id,
        kind: owner.id === "client" ? "screen" : "api",
        layer: owner.layer!,
      });
      large.nodes.push({
        ...template,
        id: `handler-${id}`,
        label: `handler-${id}`,
        projectId: owner.id,
        serviceId: owner.id,
        kind: "function",
        layer: owner.layer!,
      });
      large.edges.push({ ...edge, id: `call-${id}`, from: id, to: `handler-${id}` });
      large.edges.push({
        ...edge,
        id: `target-${id}`,
        from: `handler-${id}`,
        to: owner.id === "client" ? `backend-${index}` : "records",
      });
    }
  }
  large.nodes.push({
    ...template,
    id: "isolated",
    label: "Disconnected screen",
    projectId: "client",
    serviceId: "client",
    kind: "screen",
    layer: "ui",
  });
  await writeFile(join(root, "large.html"), renderReport(large, assets));
  overviewFixture = large;
  hoverFixture = structuredClone(large);
  hoverFixture.projects = [
    large.projects[0],
    ...Array.from({ length: 20 }, (_, index) => ({
      id: `backend-${index}`,
      name: `Backend ${index}`,
      root: `backend-${index}`,
      layer: "server",
    })),
  ];
  hoverFixture.services = hoverFixture.projects.map((item) => ({
    id: item.id,
    projectId: item.id,
    name: item.name,
    root: item.root,
    addresses: {},
    bindings: [],
  }));
  for (const node of hoverFixture.nodes)
    if (node.projectId === "backend") {
      const index = node.kind === "store" ? 0 : Math.floor(Number(node.id.split("-").at(-1)) / 4);
      node.projectId = `backend-${index}`;
      node.serviceId = node.projectId;
    }
  hoverFixture.nodes = hoverFixture.nodes.filter(
    (node) =>
      node.projectId !== "client" || ["client-0", "handler-client-0", "isolated"].includes(node.id),
  );
  const hoverIds = new Set(hoverFixture.nodes.map((node) => node.id));
  hoverFixture.edges = hoverFixture.edges.filter(
    (edge) => hoverIds.has(edge.from) && hoverIds.has(edge.to) && edge.from !== "handler-client-0",
  );
  for (const node of hoverFixture.nodes.filter((node) => node.kind === "api"))
    hoverFixture.edges.push({
      ...edge,
      id: `hover-${node.id}`,
      from: "handler-client-0",
      to: node.id,
    });
  await writeFile(join(root, "hover.html"), renderReport(hoverFixture, assets));
});

test.afterAll(async () => {
  if (root) {
    expect(root.startsWith(resolve(tmpdir()))).toBe(true);
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * The part of a Cytoscape instance a test reads through the graph container.
 */
interface GraphContainer {
  /**
   * Registry Cytoscape keeps on the element it draws into.
   */
  _cyreg: {
    /**
     * The graph.
     */
    cy: {
      /**
       * Nodes matching a selector.
       */
      nodes(selector: string): {
        /**
         * Map each node.
         */
        map(map: (node: GraphElement) => string): string[];
      };
    };
  };
}

/**
 * A drawn node.
 */
interface GraphElement {
  /**
   * Read one data field.
   */
  data(key: string): string;
}

test("compact headers reveal search from a single-row icon without moving the graph", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(pathToFileURL(join(root, "normal.html")).href);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const trigger = page.locator("#search-button");
  const search = page.locator("#search");
  const graph = page.locator("#graph");
  for (const width of [320, 700]) {
    await page.setViewportSize({ width, height: 812 });
    await expect(trigger).toBeVisible();
    await expect(search).toBeHidden();
    const brand = (await page.locator(".brand").boundingBox())!;
    const icon = (await trigger.boundingBox())!;
    expect(Math.abs(brand.y + brand.height / 2 - icon.y - icon.height / 2)).toBeLessThan(1);
    expect(icon.x).toBeGreaterThan(brand.x + brand.width);
    expect(icon.x + icon.width).toBeLessThanOrEqual(width);
  }
  const camera = await graph.getAttribute("data-viewport");
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(search).toBeFocused();
  await expect(graph).toHaveAttribute("data-viewport", camera!);
  await expect(page.locator(".brand")).toBeHidden();
  await expect(trigger).toBeHidden();
  await expect(page.locator("#close-search")).toBeVisible();
  const header = (await page.locator(".topbar").boundingBox())!;
  const field = (await search.boundingBox())!;
  expect(field.width).toBeGreaterThan(header.width * 0.9);
  expect(field.y).toBeGreaterThanOrEqual(header.y);
  expect(field.y + field.height).toBeLessThanOrEqual(header.y + header.height);
  await search.fill("items");
  await expect(page.locator("#search-results")).toBeVisible();
  await search.press("Escape");
  await expect(search).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.locator(".brand")).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await expect(search).toHaveValue("items");
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(page.locator("#details")).toBeVisible();
  await expect(search).toBeHidden();
  await expect(graph).toBeFocused();
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(page.locator("#details")).toBeVisible();
  await trigger.click();
  await page.locator("#close-search").click();
  await expect(search).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.locator(".brand")).toBeVisible();
  await trigger.click();
  await search.press("Tab");
  await expect(search).toBeHidden();
  await trigger.click();
  await page.locator("#settings-button").click();
  await expect(search).toBeHidden();
  await page.locator("#close-settings").click();
  for (const width of [701, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(trigger).toBeHidden();
    await expect(search).toBeVisible();
    await expect(page.locator("#close-search")).toBeHidden();
  }
  expect((await search.boundingBox())!.width).toBe(600);
  await search.focus();
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(search).toBeHidden();
  await expect(trigger).toBeVisible();
});

test("actual analysis renders offline; API hover traces callers without sibling APIs", async ({
  page,
  context,
}) => {
  const errors: string[] = [],
    requests: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) requests.push(request.url());
  });
  await context.setOffline(true);
  await page.goto(pathToFileURL(join(root, "normal.html")).href);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const list = page.locator("#graph-list");
  const api = snapshot.nodes.find((node) => node.label === "GET /api/categories")!;
  const sibling = snapshot.nodes.find((node) => node.label === "GET /api/items")!;
  const screen = snapshot.nodes.find((node) => node.kind === "screen" && node.label === "/detail")!;
  await list.getByRole("button", { name: api.label, exact: true }).hover();
  await expect(page.locator("#graph")).toHaveAttribute("data-active", api.id);
  await expect(
    list.locator("button[data-node]").filter({ hasText: sibling.label }),
  ).toHaveAttribute("data-highlighted", "false");
  await expect(list.getByRole("button", { name: screen.label, exact: true })).toHaveAttribute(
    "data-highlighted",
    "true",
  );
  await list.getByRole("button", { name: api.label, exact: true }).click();
  await page.getByRole("tab", { name: "呼び出し箇所", exact: true }).click();
  await expect(page.locator("#detail-location")).toContainText("web/load.ts:");
  await expect(page.locator("#callsite-evidence")).toContainText("fetch");
  await expect(page.locator("#source-unavailable")).toBeVisible();
  await expect(page.getByRole("tab", { name: "定義", exact: true })).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#details")).toBeHidden();
  await list.getByRole("button", { name: "API 定義なし: GET /api/missing", exact: true }).click();
  await expect(page.locator("#detail-confidence")).toHaveText("API 定義なし");
  await page.getByRole("button", { name: "判定根拠", exact: true }).click();
  const evidence = page.getByRole("dialog", { name: "選択したフローの判定根拠" });
  await evidence.locator("summary").filter({ hasText: "対応する API 定義が見つからない" }).click();
  await expect(evidence.getByText("http:GET /api/missing", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await list.getByRole("button", { name: "未解決: GET /elsewhere/missing", exact: true }).click();
  await expect(page.locator("#detail-confidence")).toHaveText("接続先未解決");
  expect(errors).toEqual([]);
  expect(requests).toEqual([]);
});

test("definitions and call sites show different files when details were explicitly included", async ({
  page,
}) => {
  await page.goto(pathToFileURL(join(root, "details.html")).href);
  await page.getByRole("combobox", { name: /検索/ }).fill("GET /api/categories");
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "定義", exact: true }).click();
  await expect(page.locator("#detail-location")).toContainText("api/main.ts:3");
  await page.getByRole("tab", { name: "呼び出し箇所", exact: true }).click();
  await expect(page.locator("#detail-location")).toContainText("web/load.ts:");
  await expect(page.locator("#source-lines .active-line")).toContainText(
    "fetch('/api/categories')",
  );
  await expect(page.locator("#callsite-list button")).toHaveCount(2);
  await page.getByRole("tab", { name: "定義", exact: true }).click();
  await expect(page.locator("#callsite-evidence")).toBeHidden();
});

test("collapsed sidebar leaves no rail; settings open above the bottom-right button", async ({
  page,
}) => {
  await page.goto(pathToFileURL(join(root, "normal.html")).href);
  await page.getByRole("button", { name: "対象一覧を折りたたむ", exact: true }).click();
  await expect(page.locator("#sidebar")).toBeHidden();
  expect((await page.locator("#graph").boundingBox())!.x).toBe(0);
  await expect(page.getByRole("button", { name: "対象一覧を開く", exact: true })).toBeFocused();
  const button = page.getByRole("button", { name: "表示設定", exact: true });
  const area = (await page.locator("#graph").boundingBox())!,
    control = (await button.boundingBox())!;
  expect(control.x + control.width).toBeGreaterThan(area.x + area.width - 24);
  expect(control.y + control.height).toBeGreaterThan(area.y + area.height - 24);
  await button.click();
  const dialog = page.getByRole("dialog", { name: "表示設定", exact: true });
  const box = (await dialog.boundingBox())!;
  expect(box.y + box.height).toBeLessThan(control.y);
  await page.getByRole("combobox", { name: "表示単位", exact: true }).selectOption("project");
  await page.getByRole("checkbox", { name: "メソッドを表示" }).check();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
  await page.setViewportSize({ width: 430, height: 932 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("candidate links stay visibly distinct from confirmed calls", async ({ page }) => {
  await page.goto(pathToFileURL(join(root, "candidate.html")).href);
  const list = page.locator("#graph-list");
  await list.getByRole("button", { name: "event", exact: true }).click();
  await expect(page.locator("#detail-confidence")).toContainText("接続先候補あり");
  await page.getByRole("combobox").fill("handler");
  await page.getByRole("option", { name: /handler/ }).click();
  await page.getByRole("tab", { name: "呼び出し箇所", exact: true }).click();
  await expect(page.locator("#callsite-evidence")).toHaveText(
    "候補 HTTP suffix match (3 matching segments)",
  );
});

test("diagnostic locations open the corresponding lines only when code is included", async ({
  page,
}) => {
  for (const report of ["normal.html", "details.html"]) {
    await page.goto(pathToFileURL(join(root, report)).href);
    await page.getByRole("button", { name: "表示設定", exact: true }).click();
    await page.getByRole("button", { name: "判定根拠を見る" }).click();
    await page.locator("#analysis-diagnostics-label").click();
    const diagnostic = page.getByRole("listitem").filter({ hasText: "TEST_ROUTE_DIAGNOSTIC" });
    await expect(diagnostic).toContainText("api/main.ts:2");
    await expect(diagnostic).toContainText("A captured route requires review.");
    if (report === "details.html") {
      await diagnostic.locator("summary").click();
      await expect(diagnostic.locator("pre")).toBeVisible();
      await expect(diagnostic.locator("pre")).toContainText("2  app.get('/api/items'");
    } else await expect(diagnostic.locator("pre")).toHaveCount(0);
  }
});

test("analysis evidence keeps the settings control available and returns keyboard focus", async ({
  page,
}) => {
  await page.goto(pathToFileURL(join(root, "normal.html")).href);
  await page.getByRole("button", { name: "表示設定", exact: true }).click();
  const opener = page.getByRole("button", { name: "判定根拠を見る" });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "全体の判定根拠" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("#analysis-evidence-groups summary")).toHaveCount(6);
  const missing = dialog.locator("summary").filter({ hasText: "対応する API 定義が見つからない" });
  await expect(missing).toContainText("1 件");
  await missing.click();
  const missingRow = dialog.getByRole("listitem").filter({ hasText: "http:GET /api/missing" });
  await expect(missingRow).toContainText("web/load.ts:4:9");
  await expect(missingRow).toContainText("owns the /api route prefix");
  await expect(missingRow).toContainText("No captured HTTP route matches GET /api/missing");
  await dialog.locator("summary").filter({ hasText: "接続先の種類を未判定" }).click();
  await expect(dialog.getByText("http:GET /elsewhere/missing", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("native event entrypoints use the same graph, sidebar and detail interactions", async ({
  page,
}) => {
  await page.goto(pathToFileURL(join(root, "native.html")).href);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.locator("#graph-list").getByRole("button", { name: "event", exact: true }).click();
  await expect(page.locator("#detail-runtime")).toHaveText("jvm");
  await expect(page.locator("#outgoing")).toContainText("handler");
  await page.getByRole("button", { name: "表示設定", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "表示単位", exact: true })).toHaveValue(
    "service",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "全体に戻す", exact: true }).click();
  await expect(page.locator("#details")).toBeHidden();
});

test("large reports drill into lanes, search across scopes, and optionally hide isolated entries", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(pathToFileURL(join(root, "large.html")).href);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await expect(page.locator("#project-name")).toHaveCount(0);
  await expect(page.locator("#graph")).toHaveAttribute("data-node-count", "3");
  await expect(page.locator("#graph-list button[data-node]")).toHaveCount(0);
  await page.getByRole("button", { name: "拡大", exact: true }).click();
  const camera = await page.locator("#graph").getAttribute("data-viewport");
  await page.locator("#graph-list button[data-group]").filter({ hasText: "Client" }).click();
  await expect(page.locator("#graph")).toHaveAttribute("data-viewport", camera!);
  await expect(page.locator("#graph")).toHaveAttribute("data-node-count", "3");
  await expect(page.locator("#graph-list button[data-node]")).toHaveCount(81);
  /**
   * Labels the graph draws for the collapsed groups.
   */
  const summaryLabels = () =>
    page.evaluate(() =>
      (document.getElementById("graph") as unknown as GraphContainer)._cyreg.cy
        .nodes("[kind = 'summary']")
        .map((node) => node.data("label"))
        .sort(),
    );
  // Selecting the Client group traces every Backend member it reaches.
  await expect
    .poll(async () => (await summaryLabels()).find((label) => label.startsWith("Backend")))
    .toBe("Backend\n(160 → 160)");
  await page.keyboard.press("Escape");
  await page.mouse.move(0, 0);
  const collapsed = await summaryLabels();
  expect(collapsed.find((label) => label.startsWith("Backend"))).toMatch(/^Backend\n\(\d+\)$/);
  // While arrows are traced, a collapsed group counts only the members they touch.
  await page
    .locator("#graph-list button[data-node]")
    .filter({ hasText: /^client-5$/ })
    .hover();
  await expect
    .poll(async () => (await summaryLabels()).find((label) => label.startsWith("Backend")))
    .toMatch(/^Backend\n\(\d+ → 2\)$/);
  await page.mouse.move(0, 0);
  await expect.poll(summaryLabels).toEqual(collapsed);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "表示設定", exact: true }).click();
  await page.getByRole("checkbox", { name: "つながりのない項目を隠す", exact: true }).check();
  await page.keyboard.press("Escape");
  await expect(page.locator("#graph-list button[data-node]")).toHaveCount(80);
  const navigationCamera = await page.locator("#graph").getAttribute("data-viewport");
  await page.getByRole("combobox", { name: /検索/ }).fill("backend-17");
  await page.keyboard.press("Enter");
  await expect(page.locator("#graph")).toHaveAttribute("data-selected", "backend-17");
  await expect(
    page.locator("#graph-list button[data-group]").filter({ hasText: "Backend" }),
  ).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await page
    .locator("#graph-list button[data-node]")
    .filter({ hasText: /^backend-17$/ })
    .hover();
  await expect(
    page.locator("#graph-list button[data-node]").filter({ hasText: /^backend-18$/ }),
  ).toHaveAttribute("data-highlighted", "false");
  await page.getByRole("button", { name: "全体に戻す", exact: true }).click();
  await expect(page.locator("#graph")).toHaveAttribute("data-node-count", "3");
  await expect(page.locator("#graph")).toHaveAttribute("data-viewport", navigationCamera!);
  await page.getByRole("combobox", { name: /検索/ }).fill("Disconnected screen");
  await expect(page.locator("#search-results [role='option']").first()).toContainText(
    "Disconnected screen",
  );
  await page.keyboard.press("Enter");
  await expect(page.locator("#graph")).toHaveAttribute("data-selected", "isolated");
  await expect(
    page.locator("#graph-list button[data-node]").filter({ hasText: "Disconnected screen" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("group frames and collapsed summaries ignore hover and remain clickable", async ({ page }) => {
  for (const [file, data, overview] of [
    ["large.html", overviewFixture, true],
    ["hover.html", hoverFixture, false],
  ] as const) {
    await page.goto(pathToFileURL(join(root, file)).href);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    const graph = page.locator("#graph");
    const camera = (await graph.getAttribute("data-viewport"))!;
    const viewport = JSON.parse(camera) as {
      /**
       * Canvas scale used to locate the frame independently of its children.
       */
      zoom: number;

      /**
       * Canvas translation applied to model-space frame coordinates.
       */
      pan: Position;
    };
    const area = (await graph.boundingBox())!;
    const groups = viewGroups(data, "service");
    const view = projectView(data, groups, {
      overview,
      expanded: null,
      showFunctions: false,
      hideDisconnected: false,
      showLibraries: !data.nodes.some((node) => !libraryNode(node)),
      showHandoffs: false,
    });
    const layout = layoutGraph(
      view.groups,
      view.nodes,
      view.edges,
      area.width,
      data.layers,
      overview,
    );
    const client = groups.find((group) => group.label === "Client")!;
    const point = layout.positions.get(overview ? client.id : "client-0")!;
    const x = area.x + point.x * viewport.zoom + viewport.pan.x;
    const y = area.y + (point.y - (overview ? 0 : 40)) * viewport.zoom + viewport.pan.y;
    await page.mouse.move(x, y);
    await page.waitForTimeout(350);
    await expect(graph).toHaveAttribute("data-active", "");
    await expect(graph).toHaveAttribute("data-hover-layout", "false");
    await expect(graph).toHaveAttribute("data-viewport", camera);
    await page.locator("#graph-list button[data-group]").filter({ hasText: "Client" }).hover();
    await page.waitForTimeout(350);
    await expect(graph).toHaveAttribute("data-active", "");
    await expect(graph).toHaveAttribute("data-hover-layout", "false");
    await expect(graph).toHaveAttribute("data-viewport", camera);
    await page.mouse.click(x, y);
    await expect(page.locator("#details")).toBeVisible();
    await expect(page.locator("#detail-title")).toHaveText("Client");
    await expect(graph).toHaveAttribute("data-selected", client.id);
    await expect(graph).toHaveAttribute("data-hover-layout", "false");
  }
});

test("hover brings offscreen dependencies into view, keeps the pointer anchor, and restores the map", async ({
  page,
}) => {
  await page.goto(pathToFileURL(join(root, "hover.html")).href);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const graph = page.locator("#graph");
  const camera = (await graph.getAttribute("data-viewport"))!;
  const viewport = JSON.parse(camera) as {
    /**
     * Canvas scale used to locate the fixture's overview anchor.
     */
    zoom: number;

    /**
     * Canvas translation used to locate the fixture's overview anchor.
     */
    pan: Position;
  };
  const area = (await graph.boundingBox())!;
  const groups = viewGroups(hoverFixture, "service");
  const view = projectView(hoverFixture, groups, {
    overview: false,
    expanded: null,
    showFunctions: false,
    hideDisconnected: false,
    showLibraries: !hoverFixture.nodes.some((node) => !libraryNode(node)),
    showHandoffs: false,
  });
  const layout = layoutGraph(
    view.groups,
    view.nodes,
    view.edges,
    area.width,
    hoverFixture.layers,
    false,
  );
  const point = layout.positions.get("client-0")!;
  await page.mouse.move(
    area.x + point.x * viewport.zoom + viewport.pan.x,
    area.y + point.y * viewport.zoom + viewport.pan.y,
  );
  await expect(graph).toHaveAttribute("data-hover-layout", "true");
  await expect(graph).toHaveAttribute("data-hover-motion", "idle");
  expect(Number(await graph.getAttribute("data-hover-anchor-drift"))).toBeLessThan(1);
  const bounds = JSON.parse((await graph.getAttribute("data-related-bounds"))!) as BoundingBox12;
  expect(bounds.x1).toBeGreaterThanOrEqual(0);
  expect(bounds.y1).toBeGreaterThanOrEqual(0);
  expect(bounds.x2).toBeLessThanOrEqual(area.width);
  expect(bounds.y2).toBeLessThanOrEqual(area.height - 40);
  await page.mouse.move(700, 30);
  await expect(graph).toHaveAttribute("data-hover-layout", "false");
  await expect(graph).toHaveAttribute("data-viewport", camera);
});

test("reduced motion and interrupted hovers leave no queued movement", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(pathToFileURL(join(root, "hover.html")).href);
  const graph = page.locator("#graph");
  const camera = (await graph.getAttribute("data-viewport"))!;
  const client = page.locator('#graph-list button[data-node="client-0"]');
  await client.hover();
  await expect(graph).toHaveAttribute("data-hover-layout", "true");
  await expect(graph).toHaveAttribute("data-hover-motion", "idle");
  await page.mouse.move(700, 30);
  await expect(graph).toHaveAttribute("data-hover-layout", "false");
  await expect(graph).toHaveAttribute("data-viewport", camera);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await client.hover();
  await page.locator('#graph-list button[data-node="backend-0"]').hover();
  await page.mouse.move(700, 30);
  await expect(graph).toHaveAttribute("data-hover-layout", "false");
  await expect(graph).toHaveAttribute("data-hover-motion", "idle");
  await expect(graph).toHaveAttribute("data-viewport", camera);
});

test("library call boundaries stay hidden until the settings option shows them", async ({
  page,
}) => {
  const workspace = await sourceWorkspace({
    "main.ts": "export function run(values: number[]) { return values.map((value) => value + 1); }",
  });
  try {
    const analyzed = await analyze(workspace, { adapters: [createTypeScriptAdapter()] });
    const library = analyzed.nodes.find(libraryNode)!;
    const assets = {
      script: await readFile("dist/assets/viewer.js", "utf8"),
      style: await readFile("dist/assets/viewer.css", "utf8"),
    };
    await writeFile(join(workspace, "libraries.html"), renderReport(analyzed, assets));
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(join(workspace, "libraries.html")).href);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    const entry = page.locator(`#graph-list button[data-node="${library.id}"]`);
    await expect(entry).toHaveCount(0);
    await page.getByRole("button", { name: "表示設定", exact: true }).click();
    const option = page.getByRole("checkbox", { name: "ライブラリの呼び出しを表示", exact: true });
    await expect(option).not.toBeChecked();
    await option.check();
    await page.keyboard.press("Escape");
    await expect(entry).toHaveCount(1);
    await page.getByRole("button", { name: "表示設定", exact: true }).click();
    await option.uncheck();
    await page.keyboard.press("Escape");
    await expect(entry).toHaveCount(0);
    await page.getByRole("combobox", { name: /検索/ }).fill(library.label);
    await page.keyboard.press("Enter");
    await expect(page.locator("#graph")).toHaveAttribute("data-selected", library.id);
    await expect(entry).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("handoffs between screens stay out of dependency traces and appear only when shown", async ({
  page,
}) => {
  const workspace = await sourceWorkspace({
    "app.tsx": `import { Route, Link } from "react-router-dom";
function Cart() { fetch("/cart-items"); return <Link to="/login">login</Link>; }
function Login() { fetch("/sessions"); return null; }
export function App() { return <><Route path="/cart" component={Cart} /><Route path="/login" component={Login} /></>; }`,
  });
  try {
    const analyzed = await analyze(workspace, {
      adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    });
    /**
     * The screen node registered for a route path.
     */
    const screen = (path: string) =>
      analyzed.nodes.find((node) => node.kind === "screen" && node.label === path)!;
    const cart = screen("/cart");
    const login = screen("/login");
    const assets = {
      script: await readFile("dist/assets/viewer.js", "utf8"),
      style: await readFile("dist/assets/viewer.css", "utf8"),
    };
    await writeFile(join(workspace, "handoffs.html"), renderReport(analyzed, assets));
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(join(workspace, "handoffs.html")).href);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    const list = page.locator("#graph-list");
    const edges = Number(await page.locator("#graph").getAttribute("data-edge-count"));
    await page.getByRole("button", { name: "表示設定", exact: true }).click();
    const option = page.getByRole("checkbox", { name: "引き継ぎを表示", exact: true });
    await expect(option).not.toBeChecked();
    await option.check();
    await page.keyboard.press("Escape");
    await expect(page.locator("#graph")).toHaveAttribute("data-edge-count", String(edges + 1));
    await list.locator(`button[data-node="${cart.id}"]`).click();
    await expect(list.locator(`button[data-node="${login.id}"]`)).toHaveAttribute(
      "data-highlighted",
      "false",
    );
    await expect(page.locator("#outgoing")).not.toContainText("/login");
    await expect(page.locator("#handoff-outgoing-section")).toBeVisible();
    await expect(page.locator("#handoff-outgoing")).toContainText("/login");
    await list.locator(`button[data-node="${login.id}"]`).click();
    await expect(page.locator("#incoming")).not.toContainText("Cart");
    await expect(page.locator("#handoff-incoming")).toContainText("Cart");
    await page.getByRole("button", { name: "表示設定", exact: true }).click();
    await option.uncheck();
    await page.keyboard.press("Escape");
    await expect(page.locator("#graph")).toHaveAttribute("data-edge-count", String(edges));
    expect(errors).toEqual([]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
