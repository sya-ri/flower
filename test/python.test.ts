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
  assert.ok(nodes.some((node) => node.kind === "boundary"));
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

test("Python distinguishes source constructors, declared imports, and dynamic calls", async (t) => {
  const root = await sourceWorkspace({
    "pyproject.toml": `
[project]
name = "inventory"
dependencies = ["example-sdk[extra] >= 1", "workspace-lib", "local-adapter @ file:///adapter"]

[tool.uv.sources]
workspace-lib = { workspace = true }
`,
    "shapes.py": `
class Entry:
    pass

Record = Entry
Rebound = Entry
Rebound = None
`,
    "main.py": `
import json as codec
from example_sdk import Client
from shapes import Record, Rebound
from workspace_lib import read
from local_adapter import fetch

def handle(callback):
    count = len(codec.loads("[]"))
    return Record(), Client(), Rebound(), read(), fetch(), callback(), eval("handler()")
`,
    "shadow.py": `
import json as codec

def handle(codec, len):
    return codec.loads("[]"), len([])
`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [pythonAdapter] });
  const constructor = snapshot.edges.find((edge) => edge.evidence === "python-class-construction");
  const entry = snapshot.nodes.find((node) => node.id === constructor?.to);
  assert.equal(entry?.file, "shapes.py");
  assert.equal(entry?.label, "Entry");
  const boundary = snapshot.edges.find((edge) => edge.evidence === "python-declared-library");
  const dependency = snapshot.nodes.find((node) => node.id === boundary?.to);
  assert.equal(dependency?.kind, "external");
  assert.equal(dependency?.properties?.declarationPackage, "example-sdk");
  assert.equal(dependency?.properties?.implementationCaptured, false);
  assert.equal(
    snapshot.diagnostics.find(
      (item) => item.file === "main.py" && item.code === "STANDARD_LIBRARY_CALLS",
    )?.message,
    "2 calls use Python builtins or standard-library imports.",
  );
  /**
   * Collect unresolved expressions for one source file.
   */
  const unresolved = (file: string) =>
    snapshot.unresolved
      .filter((item) => item.file === file)
      .map((item) => item.expression)
      .sort();
  assert.deepEqual(unresolved("main.py"), ["Rebound", "callback", "eval", "fetch", "read"]);
  assert.deepEqual(unresolved("shadow.py"), ["codec.loads", "len"]);
  assert.ok(snapshot.provenance?.inputs?.some((input) => input.file === "pyproject.toml"));
});

test("Python resolves captured receivers without attributing ambiguous or overridden methods", async (t) => {
  const root = await sourceWorkspace({
    "pyproject.toml": '[project]\nname = "inventory"\ndependencies = ["example-sdk"]\n',
    "services.py": `import example_sdk

class Base:
    def save(self):
        pass

class Repository(Base):
    def update(self):
        self.save()
        super().save()

class Other:
    def save(self):
        pass

class Ambiguous(Repository, Other):
    def update(self):
        self.save()

class Rebound(Base):
    def update(self, callback):
        self.save = callback
        self.save()

repository = Repository()
provider: example_sdk.Client = example_sdk.get_client()
mutable: example_sdk.Client = example_sdk.get_client()

def refresh_provider():
    global provider
    provider = example_sdk.get_client()

def unrelated_local():
    provider = object()
    provider.send = None

def configure(callback):
    global mutable
    mutable = callback()
`,
    "main.py": `from services import repository, provider, mutable

def update():
    repository.save()
    provider.send()
    mutable.send()

def local_repository():
    from services import Repository as LocalRepository
    current = LocalRepository()
    return current.save()

def target():
    pass

def alias_call():
    action = target
    action()
`,
    "shadow.py": `from services import provider

def opaque(provider):
    provider.send()
`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [pythonAdapter] });
  const sourceEdges = snapshot.edges.filter((edge) => edge.evidence === "python-source-member");
  assert.equal(sourceEdges.length, 4);
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "python-source-alias" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label === "target",
    ),
  );
  assert.ok(
    sourceEdges.every(
      (edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label === "Base.save",
    ),
  );
  assert.ok(
    snapshot.nodes.some(
      (node) => node.kind === "external" && node.label === "example_sdk::Client.send",
    ),
  );
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "self.save").length, 2);
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "provider.send").length, 1);
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "mutable.send").length, 1);
});

test("Python preserves standard, runtime, and unknown calls with independent source evidence", async (t) => {
  const root = await sourceWorkspace({
    "main.py": `import httpx

async def run(client: httpx.AsyncClient, url, code, dispatch):
    items = []
    items.append(1)
    options = {'method': 'GET', 'url': url}
    options['headers'] = {}
    await client.request(**options)
    exec(code)
    dispatch()
    eval('known source')

def read_json():
    import json as codec
    return codec.loads('[]')

def read_toml():
    import tomllib as codec
    return codec.loads('')
`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createPythonAdapter(pythonRules)],
    resolvers: [httpResolver],
  });
  const entries = snapshot.callBoundaries ?? [];
  assert.ok(
    entries.some(
      (item) =>
        item.kind === "standard-api" &&
        item.target === "items.append" &&
        item.evidence.includes("main.py:4"),
    ),
  );
  assert.ok(
    entries.some(
      (item) =>
        item.kind === "runtime-destination" &&
        item.line === 8 &&
        item.evidence.includes("parameter url"),
    ),
  );
  assert.ok(
    entries.some(
      (item) =>
        item.kind === "runtime-destination" &&
        item.target === "exec" &&
        item.evidence.includes("parameter code"),
    ),
  );
  assert.ok(
    entries.some((item) => item.target === "codec.loads" && item.evidence.includes("json.loads")),
  );
  assert.ok(
    entries.some(
      (item) => item.target === "codec.loads" && item.evidence.includes("tomllib.loads"),
    ),
  );
  assert.deepEqual(snapshot.unresolved.map((item) => item.expression).sort(), ["dispatch", "eval"]);
});

test("Python records native producers and dominating type contracts with source evidence", async (t) => {
  const root = await sourceWorkspace({
    "suppliers.py": `import logging
from re import compile as compile_pattern
LOG = logging.getLogger(__name__)
pattern = compile_pattern('hello')
`,
    "main.py": `import argparse
import json
from suppliers import LOG, pattern

def standard(flag, data):
    LOG.info('message')
    pattern.findall('hello world')
    parser = argparse.ArgumentParser()
    parser.add_argument('--quiet')
    text = (' x ' if flag else ' y ').strip()
    text.upper()
    if (named := dict()):
        named.keys()
    payload = json.loads(text)
    payload.get('active')
    payload['details'].keys()
    opted = json.loads(text, object_hook=flag)
    opted.get('active')
    if isinstance(data, dict):
        data.get('value')

def negative_guard(data, flag):
    if not isinstance(data, list) or not flag:
        return
    data.append('value')

def reassigned(data, replacement):
    if isinstance(data, dict):
        data = replacement
        data.get('value')

def outside(data):
    if isinstance(data, dict):
        pass
    data.get('value')

class Custom(dict):
    def get(self, key):
        return 1

def captured():
    value = Custom()
    if isinstance(value, dict):
        value.get('value')
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [pythonAdapter] });
  const sites = snapshot.callBoundaries ?? [];
  for (const [target, evidence] of [
    ["LOG.info", "logging.getLogger"],
    ["pattern.findall", "re.compile"],
    ["parser.add_argument", "argparse.ArgumentParser"],
    ["text.upper", "str.strip returns str"],
    ["named.keys", "initialized at main.py:12"],
    ["payload.get", "uses the standard JSON decoder without an override"],
    ["keys", "uses the standard JSON decoder without an override"],
    ["data.get", "standard dict interface"],
    ["data.append", "standard list interface"],
  ])
    assert.ok(
      sites.some(
        (row) =>
          row.kind === "standard-api" && row.target === target && row.evidence.includes(evidence),
      ),
      target,
    );
  assert.deepEqual(
    snapshot.unresolved.map((row) => row.expression),
    ["opted.get", "data.get", "data.get"],
  );
  assert.ok(
    snapshot.edges.some(
      (edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label === "Custom.get",
    ),
  );
});

test("Python resolves annotated receivers and records the stub behind a library boundary", async (t) => {
  const root = await sourceWorkspace({
    "worker.py": `from typing import Any, Annotated, TYPE_CHECKING
from collections.abc import Mapping
from transport import create
if TYPE_CHECKING:
    from transport import Client

class Task:
    def run(self): ...

def produce() -> list[Task]: ...

def read(payload: Mapping[str, list[str]], client: "Client", task: Task, dynamic: Any, maybe: Task | None):
    payload.get('work')
    payload['work'][0].strip()
    client.send()
    client.missing()
    create().send()
    create().name()
    local: Annotated[dict[str, str], 'local'] = dynamic
    local.keys()
    task.run()
    produce()[0].run()
    dynamic.keys()
    maybe.run()

def replaced(client: Client, dynamic):
    client = dynamic
    client.send()

def sliced(tasks: list[Task], index: slice):
    tasks[index].run()
`,
    "shadow.py": `def shadow(dict):
    def inner(payload: dict):
        payload.keys()
`,
    "interfaces/transport/__init__.pyi": `from .client import Client as Client, create as create\n`,
    "interfaces/transport/client.pyi": `raise RuntimeError('stubs are never executed')

class Sender:
    def send(self) -> None: ...

class Client(Sender):
    @property
    def name(self) -> str: ...

def create() -> Client: ...
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createPythonAdapter([], { stubRoots: ["interfaces"] })],
  });
  const standard = snapshot.callBoundaries ?? [];
  for (const target of ["collections.abc.Mapping.get", "builtins.str.strip", "builtins.dict.keys"])
    assert.ok(
      standard.some(
        (row) => row.target === target && /annotation at worker\.py:\d+/.test(row.evidence),
      ),
      target,
    );
  const sender = snapshot.nodes.find((item) => item.label === "transport::client.Client.send");
  assert.ok(sender);
  const libraryCalls = snapshot.edges.filter((edge) => edge.to === sender.id);
  assert.equal(libraryCalls.length, 2);
  assert.ok(
    libraryCalls.every(
      (edge) =>
        edge.confidence === "inferred" &&
        /interfaces\/transport\/client\.pyi:4 \(SHA-256 [a-f0-9]{64}\)/.test(edge.evidence ?? ""),
    ),
  );
  const task = snapshot.nodes.find((item) => item.label === "Task.run");
  assert.ok(task);
  assert.equal(
    snapshot.edges.filter((edge) => edge.to === task.id && edge.confidence === "inferred").length,
    2,
  );
  assert.deepEqual(snapshot.unresolved.map((row) => row.expression).sort(), [
    "client.missing",
    "client.send",
    "create().name",
    "dynamic.keys",
    "maybe.run",
    "payload.keys",
    "tasks[index].run",
  ]);
  assert.ok(
    snapshot.provenance?.inputs.some((item) => item.file === "interfaces/transport/client.pyi"),
  );
});

test("FastAPI mounts captured factory routers and router parameters under their supplied prefixes", async (t) => {
  const root = await sourceWorkspace({
    "routes.py": `from fastapi import APIRouter, FastAPI

app = FastAPI()
outer = APIRouter(prefix='/v1')
reports = APIRouter(prefix='/reports')

@reports.get('/')
def report():
    pass

def attach(target, enabled):
    if enabled:
        target.include_router(reports)

def build(prefix='/items'):
    router = APIRouter(prefix=prefix)

    @router.get('/')
    def items():
        pass

    return router

attach(outer, True)
outer.include_router(build())
outer.include_router(build(prefix='/reviews'))
app.include_router(outer)
`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [createPythonAdapter(pythonRules)] });
  assert.deepEqual(snapshot.nodes.flatMap((node) => node.endpoint?.path ?? []).sort(), [
    "/v1/items/",
    "/v1/reports/",
    "/v1/reviews/",
  ]);
});
