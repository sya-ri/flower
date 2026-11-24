import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { discover, listWorkspacePaths, parseConfig } from "../src/workspace.ts";
import { analyze } from "../src/analyze.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("explicit generated source inputs bypass Git ignores while retaining discovery exclusions and diagnostics", async (t) => {
  const root = await sourceWorkspace({
    ".gitignore": "generated/\n",
    "main.ts": "export function start(){}",
    "generated/routes.ts": "export function route(){}",
    "generated/skip.ts": "export function excluded(){}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root], { windowsHide: true });
  assert.deepEqual(
    (await discover(root, {}, [".ts"])).files.map((file) => file.path),
    ["main.ts"],
  );
  const selected = await discover(
    root,
    {
      includeFiles: [
        "generated/routes.ts",
        "./generated/routes.ts",
        "generated/skip.ts",
        "generated/missing.ts",
      ],
      exclude: ["**/skip.ts"],
    },
    [".ts"],
  );
  assert.deepEqual(selected.files.map((file) => file.path).sort(), [
    "generated/routes.ts",
    "main.ts",
  ]);
  assert.ok(
    selected.diagnostics.some(
      (item) => item.code === "SOURCE_READ" && item.file === "generated/missing.ts",
    ),
  );
  assert.throws(() => parseConfig({ includeFiles: [42] }), /Invalid/);
  for (const path of ["../outside.ts", "C:\\outside.ts", "/outside.ts"])
    assert.throws(() => parseConfig({ includeFiles: [path] }), /inside/);
});

test("workspace declarations follow inferred emit roots and exclude duplicate checkouts", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `import { format } from "workspace-format"; import { stamp } from "workspace-stamp"; export function run(){ format(); stamp(); }`,
    "packages/format/package.json": '{"name":"workspace-format","types":"types/index.d.ts"}',
    "packages/format/lib/index.ts": "export function format() {}",
    "packages/stamp/package.json": '{"name":"workspace-stamp","types":"dist/src/index.d.ts"}',
    "packages/stamp/tsconfig.json":
      '{"compilerOptions":{"composite":true,"outDir":"dist"},"include":["src/**/*.ts"]}',
    "packages/stamp/src/index.ts": "export function stamp() {}",
    ".flower/tsconfig.emit.json":
      '{"compilerOptions":{"declaration":true,"declarationDir":"../packages/format/types"},"include":["../packages/format/lib/**/*.ts"]}',
    ".flower/explicit.ts": "export function explicit() {}",
    ".flower/hidden.ts": "export function hidden() {}",
    "copy/package.json": '{"name":"workspace-format","types":"./replacement.ts"}',
    "copy/replacement.ts": "export function format() {}",
    "copy/tsconfig.json":
      '{"compilerOptions":{"rootDir":".","declaration":true,"outDir":"../packages/format/types"}}',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapters = [createTypeScriptAdapter()];
  const ambiguous = await analyze(root, { adapters });
  assert.ok(ambiguous.unresolved.some((item) => item.expression === "format"));
  const config = {
    exclude: ["copy/**"],
    includeFiles: [".flower/explicit.ts", "copy/replacement.ts"],
  };
  const fallback = await listWorkspacePaths(root, [], config.exclude);
  assert.ok(fallback.includes(".flower/tsconfig.emit.json"));
  execFileSync("git", ["init", "--quiet", root], { windowsHide: true });
  assert.deepEqual(await listWorkspacePaths(root, [], config.exclude), fallback);
  const snapshot = await analyze(root, { config, adapters });
  assert.deepEqual(
    snapshot.nodes
      .filter((node) => ["format", "stamp", "explicit", "hidden"].includes(node.label))
      .map((node) => node.file)
      .sort(),
    [".flower/explicit.ts", "packages/format/lib/index.ts", "packages/stamp/src/index.ts"],
  );
  const sender = snapshot.nodes.find((node) => node.label === "run")!;
  const targets = snapshot.edges
    .filter((edge) => edge.from === sender.id && edge.kind === "call")
    .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label);
  assert.deepEqual(targets.sort(), ["format", "stamp"]);
  assert.ok(!snapshot.projects.some((project) => project.root === "copy"));
  assert.ok(snapshot.provenance?.inputs.some((item) => item.file === ".flower/tsconfig.emit.json"));
  assert.ok(!snapshot.provenance?.inputs.some((item) => item.file.startsWith("copy/")));
});

test("a configured source size limit admits large generated inputs and records the selection", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": "export function start(){}",
    "contract.json": JSON.stringify({ padding: "x".repeat(2 * 1024 * 1024) }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const defaults = await discover(root, {}, [".ts", ".json"]);
  assert.deepEqual(
    defaults.files.map((file) => file.path),
    ["main.ts"],
  );
  assert.ok(
    defaults.diagnostics.some(
      (item) => item.code === "FILE_TOO_LARGE" && item.file === "contract.json",
    ),
  );
  const raised = await discover(root, { maxFileBytes: 4 * 1024 * 1024 }, [".ts", ".json"]);
  assert.deepEqual(raised.files.map((file) => file.path).sort(), ["contract.json", "main.ts"]);
  for (const value of [0, -1, 1.5, "1"])
    assert.throws(() => parseConfig({ maxFileBytes: value }), /Invalid/);
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([])],
    config: { maxFileBytes: 4 * 1024 * 1024 },
  });
  assert.equal(snapshot.provenance?.selection.maxFileBytes, 4 * 1024 * 1024);
});

test("discoverProjects false keeps only the configured project roots", async (t) => {
  const root = await sourceWorkspace({
    "app/package.json": '{"name":"app"}',
    "app/main.ts": "export function start() {}",
    "notes/package.json": '{"name":"notes"}',
    "notes/build.ts": "export function render() {}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapters = [createTypeScriptAdapter()];
  const projects = [{ root: "app", runtime: "node" }];
  const discovered = await analyze(root, { config: { projects }, adapters });
  assert.deepEqual(discovered.projects.map((project) => project.root).sort(), [
    ".",
    "app",
    "notes",
  ]);
  const configured = await analyze(root, {
    config: { projects, discoverProjects: false },
    adapters,
  });
  assert.deepEqual(configured.projects.map((project) => project.root).sort(), [".", "app"]);
  assert.equal(configured.nodes.find((node) => node.label === "render")?.projectId, "project:.");
  assert.throws(() => parseConfig({ discoverProjects: "no" }), /Invalid FLOWer config/);
});
