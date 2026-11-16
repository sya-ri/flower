import { pythonRules } from "./python-rules.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { sourceWorkspace } from "./helpers.ts";
import { analyze } from "../src/analyze.ts";
import { pythonAdapter, createPythonAdapter } from "../addons/python/src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { webRules, scriptExtensions } from "./rules.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { trace } from "../src/graph.ts";

test("TypeScript -> FastAPI -> imported Python function -> SQL -> external HTTP is one graph", async (t) => {
  const root = await sourceWorkspace({
    "client.ts": "export async function load(){ return fetch('/api/items'); }",
    "api/pyproject.toml": '[project]\nname="inventory"\n',
    "api/app/main.py":
      "from fastapi import FastAPI\nfrom .routes import router\napp=FastAPI()\napp.include_router(router,prefix='/api')\n",
    "api/app/routes.py":
      "from fastapi import APIRouter\nfrom .data import read_items\nrouter=APIRouter()\n@router.get('/items')\nasync def items():\n    return read_items()\n",
    "api/app/data.py":
      "import httpx\ndef read_items():\n    rows=connection.execute('SELECT * FROM items')\n    httpx.get('https://provider.example/status')\n    return rows\n",
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(webRules, scriptExtensions),
      createPythonAdapter(pythonRules),
    ],
    resolvers: [httpResolver],
  });
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const path = trace(snapshot, load.id, "down");
  const nodes = snapshot.nodes.filter((node) => path.nodes.has(node.id));
  assert.ok(nodes.some((node) => node.label === "GET /api/items"));
  assert.ok(nodes.some((node) => node.kind === "store" && node.label === "items"));
  assert.ok(nodes.some((node) => node.kind === "external"));
  const call = snapshot.edges.find(
    (edge) => edge.file === "api/app/routes.py" && edge.evidence === "python-symbol",
  )!;
  assert.equal(call.line, 6);
  assert.equal(snapshot.nodes.find((node) => node.id === call.to)!.file, "api/app/data.py");
  assert.equal(snapshot.coverage.analyzed, 4);
});

test("Python parses without executing imports or top-level code and reports syntax failures", async (t) => {
  const root = await sourceWorkspace({
    "main.py":
      "# 日本語・絵文字 🌸 を含むソース\nraise RuntimeError('DO NOT EXECUTE')\ndef helper():\n    return helper()\n",
    "broken.py": "def invalid(:\n",
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [pythonAdapter] });
  assert.ok(snapshot.edges.some((edge) => edge.from === edge.to));
  assert.ok(snapshot.diagnostics.some((item) => item.code === "PYTHON_SYNTAX"));
});
