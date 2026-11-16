import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace, discover } from "../src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("independent executable overlays and a batch resolver connect a screen to its table", async (t) => {
  const root = await sourceWorkspace({
    "web/screen.tsx":
      "import {createFileRoute} from '@tanstack/react-router'; export const Route=createFileRoute('/records')({loader:load,component:Screen});function Screen(){return <div/>}async function load(){return fetch('/api/records')}",
    "api/schema.ts":
      "import {sqliteTable} from 'drizzle-orm/sqlite-core';export const records=sqliteTable('records',{});",
    "api/main.ts":
      "import {Hono} from 'hono';import {records} from './schema.ts';const app=new Hono();app.get('/api/records',()=>db.select().from(records));",
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const config = {
    projects: [
      { root: "web", layer: "client" as const },
      { root: "api", layer: "service" as const },
    ],
    addons: ["typescript", "tanstack", "hono", "drizzle", "fetch"].map((id) => ({
      id,
      extensions: [".ts", ".tsx"],
      command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
    })),
    resolvers: [
      { protocol: "http", command: [process.execPath, resolve("addons/http/dist/cli.js")] },
    ],
  };
  await assert.rejects(analyze(root, { config }), /--allow-addons/);
  const snapshot = await analyze(root, { config, allowAddons: true });
  const screen = snapshot.nodes.find((node) => node.kind === "screen")!;
  const downstream = trace(snapshot, screen.id, "down");
  assert.ok(
    snapshot.nodes.some(
      (node) => node.kind === "store" && node.label === "records" && downstream.nodes.has(node.id),
    ),
  );
  assert.equal(new Set(snapshot.nodes.map((node) => node.id)).size, snapshot.nodes.length);
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "drizzle-table-reference"));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "fetch"));
});

test("core input capture accepts an unknown extension without interpreting package manifests", async (t) => {
  const root = await sourceWorkspace({
    "package.json": "not a manifest",
    "module.custom": "entry: start",
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const workspace = await discover(root, {}, [".custom"]);
  assert.deepEqual(
    workspace.files.map((file) => file.path),
    ["module.custom"],
  );
  assert.equal(workspace.projects[0].runtime, "unknown");
  assert.equal(
    workspace.diagnostics.some((item) => item.code === "MANIFEST_PARSE"),
    false,
  );
});
