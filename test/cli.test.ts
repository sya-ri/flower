import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fixture, sourceWorkspace } from "./helpers.ts";
import type { explore } from "../src/index.ts";
import type { investigate } from "../src/investigate.ts";

/**
 * Exercise the distributed CLI entrypoint rather than private command functions.
 */
async function cli(...args: string[]) {
  return promisify(execFile)(process.execPath, ["dist/cli.js", ...args], {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

test("CLI analyzes, renders, traces and inspects a project without source embedding", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function start(){ return helper(); } function helper(){return unknownOperation('SOURCE_ONLY_MARKER');}`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    join(root, "flower.config.json"),
    JSON.stringify({
      addons: [
        {
          id: "typescript",
          command: [process.execPath, resolve("addons/typescript/dist/cli.js")],
          extensions: [".ts"],
        },
      ],
    }),
  );
  const html = join(root, "report.html"),
    json = join(root, "report.json");
  const run = await cli("analyze", root, "--out", html, "--json", json, "--allow-addons");
  assert.equal(JSON.parse(run.stdout).coverage.analyzed, 1);
  const snapshot = JSON.parse(await readFile(json, "utf8"));
  assert.equal(snapshot.sources, undefined);
  assert.ok(!(await readFile(html, "utf8")).includes("SOURCE_ONLY_MARKER"));
  const id = snapshot.nodes.find(
    (node: {
      /**
       * Display name used to find the test's entry symbol.
       */
      label: string;
    }) => node.label === "start",
  ).id;
  assert.equal(
    JSON.parse((await cli("trace", json, id, "--direction", "down")).stdout).nodes.length,
    2,
  );
  assert.equal(JSON.parse((await cli("inspect", json, "--node", id)).stdout).outgoing.length, 1);
  const bundle = JSON.parse(
    (await cli("investigate", json, id, "--max-nodes", "2", "--root", root)).stdout,
  );
  assert.equal(bundle.format, "flower-investigation");
  assert.equal(bundle.nodes.length, 2);
  assert.equal(bundle.freshness.status, "unchanged");
  assert.equal(JSON.parse((await cli("freshness", json, root)).stdout).status, "unchanged");
  await assert.rejects(cli("investigate", json, id, "--depth", "invalid"), /budget/);
  const unresolved = JSON.parse((await cli("inspect", json, "--unresolved")).stdout);
  assert.equal(unresolved[0].count, 1);
  assert.equal(unresolved[0].examples[0].expression, "unknownOperation");
  await assert.rejects(cli("inspect", json, "--node", id, "--unresolved"), /not both/);
  await cli("render", json, "--out", join(root, "again.html"));
  await assert.rejects(cli("trace", json, id, "--direction", "sideways"), /up, down or both/);
  await assert.rejects(cli("analyze", root, "--unknown"), /Unknown option/);
  await cli("analyze", root, "--out", join(root, "details.html"), "--details", "--allow-addons");
  assert.ok((await readFile(join(root, "details.html"), "utf8")).includes("SOURCE_ONLY_MARKER"));
});

test("CLI checks output conflicts before starting any analyzer", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": "export function start() {}",
    "report.json": '{"other":true}',
    "flower.config.json": JSON.stringify({
      addons: [
        {
          id: "side-effect-test",
          extensions: [".ts"],
          discovery: true,
          command: [
            process.execPath,
            "-e",
            "process.stderr.write('analyzer-started'); process.exit(7)",
          ],
        },
      ],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(
    cli("analyze", root, "--out", join(root, "report.html"), "--allow-addons", "--progress"),
    {
      stderr: /^FLOWer: Refusing to replace an existing non-snapshot JSON file\s*$/,
    },
  );
  await assert.rejects(
    cli(
      "analyze",
      root,
      "--out",
      join(root, "report.txt"),
      "--json",
      join(root, "other.json"),
      "--allow-addons",
    ),
    /must have .html extension/,
  );
  assert.equal(await readFile(join(root, "report.json"), "utf8"), '{"other":true}');
});

test("directory snapshots preserve the graph and only replace changed file parts", async (t) => {
  const snapshot = fixture();
  snapshot.nodes[1].file = "src/Handler.java";
  snapshot.sources = { "src/Main.java": "", "src/Handler.java": "initial source" };
  snapshot.diagnostics = [{ code: "TEST", message: "fileless diagnostic" }];
  snapshot.callBoundaries = [];
  const root = await sourceWorkspace({ "before.json": JSON.stringify(snapshot) });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, "snapshot.json");
  await mkdir(directory);
  const original = join(root, "before.json");
  await cli("convert", original, "--json", directory);
  const manifest = join(directory, "manifest.json");
  const partsDirectory = join(directory, "parts");
  const before = JSON.parse(await readFile(manifest, "utf8"));
  const unchanged = join(partsDirectory, before.parts["src/Main.java"] + ".json");
  const originalBytes = await readFile(unchanged, "utf8");
  await writeFile(unchanged, originalBytes.replaceAll("\n", "\r\n"));
  const restored = join(root, "restored.json");
  await cli("convert", directory, "--json", restored);
  assert.deepEqual(JSON.parse(await readFile(restored, "utf8")), snapshot);
  const sameGraph = await cli("trace", directory, "event", "--direction", "down");
  assert.deepEqual(
    JSON.parse(sameGraph.stdout),
    JSON.parse((await cli("trace", original, "event", "--direction", "down")).stdout),
  );

  snapshot.sources["src/Handler.java"] = "changed source";
  await writeFile(original, JSON.stringify(snapshot));
  await cli("convert", original, "--json", directory);
  const after = JSON.parse(await readFile(manifest, "utf8"));
  assert.equal(after.parts["src/Main.java"], before.parts["src/Main.java"]);
  assert.notEqual(after.parts["src/Handler.java"], before.parts["src/Handler.java"]);
  assert.equal(await readFile(unchanged, "utf8"), originalBytes.replaceAll("\n", "\r\n"));
  assert.ok(!(await readdir(partsDirectory)).includes(before.parts["src/Handler.java"] + ".json"));
  await cli("convert", directory, "--json", restored);
  assert.deepEqual(JSON.parse(await readFile(restored, "utf8")), snapshot);

  await writeFile(unchanged, "{}");
  await assert.rejects(cli("inspect", directory), /does not match its digest/);
  await assert.rejects(cli("convert", original, "--json", root), /non-snapshot directory/);
});

test("analyze writes a directory from an extensionless destination and freshness reads it", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": "export function start(){ return 1; }",
    "flower.config.json": JSON.stringify({
      addons: [
        {
          id: "typescript",
          command: [process.execPath, resolve("addons/typescript/dist/cli.js")],
          extensions: [".ts"],
        },
      ],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = join(root, ".flower", "snapshot");
  const run = JSON.parse(
    (await cli("analyze", root, "--json", directory, "--allow-addons")).stdout,
  );
  assert.equal(run.json, directory);
  assert.equal(run.html, undefined);
  assert.equal(JSON.parse((await cli("freshness", directory, root)).stdout).status, "unchanged");
  const matches = JSON.parse((await cli("inspect", directory, "--search", "start")).stdout);
  assert.equal(matches.matches[0].file, "main.ts");
  await writeFile(join(root, "main.ts"), "export function start(){ return 2; }");
  await assert.rejects(cli("freshness", directory, root), { code: 2, stdout: /"main\.ts"/ });
  await assert.rejects(
    cli(
      "analyze",
      root,
      "--json",
      directory,
      "--out",
      join(directory, "report.html"),
      "--allow-addons",
    ),
    /must be outside/,
  );
});

test("explore finds loop call sites with bounded source paths and caller-specific timing", async (t) => {
  const snapshot = fixture();
  snapshot.sources = { "src/Main.java": "SOURCE_ONLY_MARKER" };
  const [event, handler, shared, store, other] = snapshot.nodes;
  event.endLine = 40;
  handler.line = 5;
  handler.endLine = 19;
  const save = { ...snapshot.edges[3], from: handler.id, line: 10 };
  const write = {
    ...save,
    id: "write",
    from: shared.id,
    line: 20,
    invocation: { completion: "blocking", conditions: [] },
  };
  const loop = { file: handler.file, line: 7, column: 3, endLine: 14, branch: "loop" };
  const condition = { file: handler.file, line: 11, branch: "then" };
  const relay = {
    ...snapshot.edges[1],
    executes: true,
    line: 12,
    column: 11,
    invocation: {
      completion: "awaited" as const,
      conditions: [loop, condition],
    },
  };
  save.invocation = { completion: "captured", conditions: [loop] };
  const sameSite = { ...relay, id: "alternative" };
  const secondLoop = { ...loop, line: 16, endLine: 18 };
  const secondWrite = {
    ...save,
    id: "another-loop",
    line: 17,
    invocation: { completion: "awaited" as const, conditions: [secondLoop] },
  };
  snapshot.edges = [
    { ...snapshot.edges[0], from: event.id, kind: "registration", executes: false },
    { ...snapshot.edges[4], from: other.id, kind: "call", executes: true },
    relay,
    sameSite,
    save,
    write,
    { ...write, id: "read", line: 21, invocation: undefined },
    { ...write, id: "audit", line: 22, invocation: undefined },
    secondWrite,
    { ...snapshot.edges[2], executes: true },
  ];
  snapshot.nodes.push(
    {
      ...event,
      id: "outer-timer",
      line: 3,
      properties: {
        valueType: "timing",
        timingKind: "absolute-deadline",
        durationMs: 500,
        callOwnerId: event.id,
      },
    },
    {
      ...shared,
      id: "timer-a",
      line: 25,
      properties: {
        valueType: "timing",
        timingKind: "timer-delay",
        durationMs: 90,
        suppliedFile: handler.file,
        suppliedLine: 12,
        suppliedColumn: 11,
      },
    },
    {
      ...shared,
      id: "timer-b",
      line: 25,
      properties: {
        valueType: "timing",
        timingKind: "timer-delay",
        durationMs: 200,
        suppliedFile: handler.file,
        suppliedLine: 30,
        suppliedColumn: 11,
      },
    },
  );
  const root = await sourceWorkspace({ "graph.json": JSON.stringify(snapshot) });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(root, "graph.json");
  const first = await cli("explore", file, "--in-loop", "--path", "src", "--limit", "1");
  const result: ReturnType<typeof explore> = JSON.parse(first.stdout);
  assert.equal(result.format, "flower-exploration");
  assert.equal(result.total, 2);
  assert.equal(result.nextOffset, 1);
  const [lead] = result.leads;
  assert.equal(lead.seed, handler.id);
  assert.equal(lead.loop?.line, 7);
  assert.equal(lead.awaitedCalls, 1);
  assert.deepEqual(lead.completions, { captured: 1, awaited: 1 });
  assert.equal(lead.callSites, 2);
  assert.deepEqual(
    lead.calls.map((call) => call.path.map((edge) => edge.id)),
    [[save.id], [sameSite.id, write.id], [relay.id, write.id]],
  );
  assert.deepEqual(
    lead.calls[1].path[0].invocation?.conditions.map((item) => item.branch),
    ["loop", "then"],
  );
  assert.deepEqual(
    lead.timings.map((fact) => [fact.durationMs, fact.relation]),
    [
      [500, "enclosing"],
      [90, "supplied"],
    ],
  );
  assert.ok(!first.stdout.includes("SOURCE_ONLY_MARKER"));
  const second = JSON.parse(
    (await cli("explore", file, "--in-loop", "--awaited", "--limit", "1", "--offset", "1")).stdout,
  );
  assert.equal(second.leads[0].loop.line, 16);
  assert.equal(second.nextOffset, undefined);
  const conditional = JSON.parse(
    (await cli("explore", file, "--branch", "then", "--completion", "awaited")).stdout,
  );
  assert.equal(conditional.total, 1);
  assert.equal(conditional.leads[0].region.branch, "then");
  assert.equal(conditional.leads[0].callSites, 1);
  const blocking = JSON.parse((await cli("explore", file, "--completion", "blocking")).stdout);
  assert.equal(blocking.total, 1);
  assert.equal(blocking.leads[0].seed, shared.id);
  assert.deepEqual(blocking.leads[0].completions, { blocking: 1 });
  await assert.rejects(cli("explore", file, "--awaited", "--completion", "blocking"), /completion/);
  const all: ReturnType<typeof explore> = JSON.parse((await cli("explore", file)).stdout);
  assert.equal(all.leads[0].seed, shared.id);
  assert.equal(all.leads[0].callSites, 4);
  assert.ok(!all.leads.some((item) => item.seed === event.id));
  const detailed = JSON.parse(
    (await cli("investigate", file, lead.seed, "--target", store.id)).stdout,
  );
  assert.equal(detailed.targetReached, true);
  await assert.rejects(cli("explore", file, "--limit", "0"), /limit/);
  const guarded = JSON.parse((await cli("inspect", file, "--condition", "flag")).stdout);
  assert.deepEqual([guarded.format, guarded.total], ["flower-conditions", 0]);
  await assert.rejects(cli("inspect", file, "--limit", "1"), /need --condition/);
  const reached = JSON.parse((await cli("inspect", file, "--reachability")).stdout);
  assert.equal(reached.format, "flower-reachability");
});

test("node search locates exact labels and pages scoped candidates for investigation", async (t) => {
  const snapshot = fixture();
  snapshot.nodes[0].label = "Save";
  snapshot.nodes[0].line = 10;
  snapshot.nodes[1].label = "Save job";
  snapshot.nodes[4].label = "Save";
  snapshot.nodes[4].file = "src-other/Main.java";
  snapshot.sources = { "src/Main.java": "SOURCE_ONLY_MARKER" };
  const root = await sourceWorkspace({ "graph.json": JSON.stringify(snapshot) });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(root, "graph.json");
  const first = await cli(
    "inspect",
    file,
    "--search",
    "SaVe",
    "--path",
    ".\\src\\",
    "--limit",
    "1",
  );
  const page = JSON.parse(first.stdout);
  assert.equal(page.format, "flower-node-search");
  assert.equal(page.total, 2);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.matches[0].id, "event");
  assert.equal(page.matches[0].file, "src/Main.java");
  assert.ok(!first.stdout.includes("SOURCE_ONLY_MARKER"));
  const second = JSON.parse(
    (
      await cli(
        "inspect",
        file,
        "--search",
        "save",
        "--path",
        "src",
        "--limit",
        "1",
        "--offset",
        "1",
      )
    ).stdout,
  );
  assert.equal(second.matches[0].id, "handler");
  assert.equal(second.nextOffset, undefined);
  const investigated: ReturnType<typeof investigate> = JSON.parse(
    (await cli("investigate", file, page.matches[0].id)).stdout,
  );
  assert.ok(investigated.nodes.some(({ id }) => id === "store"));
  await assert.rejects(cli("inspect", file, "--search", "save", "--condition", "flag"), /only one/);
  await assert.rejects(cli("inspect", file, "--search", "save", "--limit", "101"), /Search limit/);
  await assert.rejects(cli("inspect", file, "--search", "save", "--offset", "-1"), /Search offset/);
});

test("the same CLI discovers Python tests and explores synchronous call evidence", async (t) => {
  const root = await sourceWorkspace({
    "worker.py":
      "def load(connection, ready):\n    if ready:\n        return connection.execute('SELECT * FROM jobs')\n",
    "test_worker.py": "def test_first(): pass\n",
    "worker_test.py": "def test_second(): pass\n",
    "specimen.py": "def test_named_by_config(): pass\n",
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const configPath = join(root, "flower.config.json");
  const config = {
    addons: [
      {
        id: "python-sql",
        command: [process.execPath, resolve("addons/python-sql/dist/cli.js")],
        extensions: [".py"],
        discovery: true,
      },
    ],
    testPatterns: ["**/specimen.py"],
  };
  await writeFile(configPath, JSON.stringify(config));
  const run = await cli("analyze", root, "--allow-addons", "--out", join(root, "report.html"));
  assert.deepEqual(JSON.parse(run.stdout).coverage.languages, { ".py": 1 });
  const file = join(root, "report.json");
  const evidence = await cli("explore", file, "--branch", "then", "--completion", "returned");
  const result: ReturnType<typeof explore> = JSON.parse(evidence.stdout);
  assert.equal(result.total, 1);
  assert.equal(result.leads[0].label, "load");
  assert.equal(result.leads[0].calls[0].target.label, "jobs");
  await writeFile(join(root, "test_added.py"), "def test_added(): pass\n");
  assert.equal(JSON.parse((await cli("freshness", file, root)).stdout).status, "unchanged");

  await writeFile(configPath, JSON.stringify({ ...config, includeTests: true }));
  const all = await cli("analyze", root, "--allow-addons", "--out", join(root, "all.html"));
  assert.deepEqual(JSON.parse(all.stdout).coverage.languages, { ".py": 5 });
  const allFile = join(root, "all.json");
  assert.equal(JSON.parse((await cli("freshness", allFile, root)).stdout).status, "unchanged");
  await writeFile(join(root, "test_later.py"), "def test_later(): pass\n");
  await assert.rejects(cli("freshness", allFile, root), { code: 2 });
});
