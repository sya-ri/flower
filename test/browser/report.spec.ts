import { test, expect } from "@playwright/test";
import { readFile, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { sourceWorkspace, fixture } from "../helpers.ts";
import { analyze } from "../../src/analyze.ts";
import { createTypeScriptAdapter } from "../../addons/typescript/src/index.ts";
import { webRules, scriptExtensions } from "../rules.ts";
import { httpResolver } from "../../addons/http/src/index.ts";
import { renderReport } from "../../src/report.ts";
import type { Snapshot } from "../../src/model.ts";

/**
 * Temporary source workspace and generated reports owned by this browser-test worker.
 */
let root: string;

/**
 * Analyzed fixture used to locate graph identities independently of layout coordinates.
 */
let snapshot: Snapshot;

test.beforeAll(async () => {
  root = await sourceWorkspace({
    "web/package.json": '{"name":"web","dependencies":{"react":"*"}}',
    "web/routes.tsx": `import {createFileRoute} from '@tanstack/react-router';import {load,detail} from './load.ts';export const List=createFileRoute('/items')({loader:load});export const Detail=createFileRoute('/detail')({loader:detail});`,
    "web/load.ts": `export async function load(){\n  const items=await fetch('/api/items');\n  const categories=await fetch('/api/categories');\n  await fetch('/api/missing');\n  return 'SOURCE_ONLY_MARKER';\n}\nexport async function detail(){\n  return fetch('/api/categories');\n}\n`,
    "api/package.json": '{"name":"catalog-api"}',
    "api/main.ts": `import {Hono} from 'hono';const app=new Hono();\napp.get('/api/items',()=>db.prepare('SELECT * FROM items').all());\napp.get('/api/categories',()=>db.prepare('SELECT * FROM categories').all());\n`,
  });
  snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter(webRules, scriptExtensions)],
    resolvers: [httpResolver],
    details: true,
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
});

test.afterAll(async () => {
  if (root) {
    expect(root.startsWith(resolve(tmpdir()))).toBe(true);
    await rm(root, { recursive: true, force: true });
  }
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
  await expect(page.locator("#source-unavailable")).toBeVisible();
  await expect(page.getByRole("tab", { name: "定義", exact: true })).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#details")).toBeHidden();
  await list.getByRole("button", { name: "未解決: GET /api/missing", exact: true }).click();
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
