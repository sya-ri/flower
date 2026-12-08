import { test } from "node:test";
import assert from "node:assert/strict";
import { glob, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { analyze } from "../src/analyze.ts";
import { runProcess } from "../src/addon.ts";
import { linkRequests } from "../src/link.ts";
import { httpResolver, createHttpResolver } from "../addons/http/src/index.ts";
import { fixture } from "./helpers.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";

test("the add-on catalog lists each shipped package exactly once", async () => {
  const root = new URL("../", import.meta.url);
  const catalog = await readFile(new URL("skills/flower/references/addons.md", root), "utf8");
  const documented = [...catalog.matchAll(/^\|\s*`([a-z][a-z-]*)`\s*\|/gm)].map((row) => row[1]);
  const packages = [];
  for await (const manifest of glob("addons/*/package.json", { cwd: root }))
    packages.push(basename(dirname(manifest)));
  assert.deepEqual(documented.sort(), packages.sort());
});

test("a non-web executable add-on returns native entrypoints through JSON", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "flower-addon-"));
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "app"));
  await writeFile(join(root, "app", "build.gradle.kts"), "// project marker");
  await writeFile(join(root, "app", "Main.kt"), "fun onStart() {}\n");
  const script = `let data='';for await(const chunk of process.stdin)data+=chunk;const input=JSON.parse(data),file=input.files[0];console.log(JSON.stringify({protocolVersion:1,analysis:{nodes:[{id:'start',kind:'entrypoint',label:'onStart',runtime:'android',layer:'client',language:'kotlin',file:file.path,line:1,projectId:file.projectId,serviceId:file.serviceId}],edges:[],requests:[],unresolved:[],diagnostics:[],analyzedFiles:[file.path]}}));`;
  const config = {
    projects: [{ root: "app", runtime: "android", layer: "client" as const }],
    addons: [{ id: "native-test", command: [process.execPath, "-e", script], extensions: [".kt"] }],
  };
  await assert.rejects(analyze(root, { config }), /--allow-addons/);
  const snapshot = await analyze(root, { config, allowAddons: true });
  assert.equal(snapshot.nodes[0].runtime, "android");
  assert.equal(snapshot.coverage.analyzed, 1);
  assert.equal(
    snapshot.projects.find((project) => project.id === snapshot.nodes[0].projectId)!.root,
    "app",
  );
  assert.equal(snapshot.sources, undefined);
  const detailed = await analyze(root, { config, allowAddons: true, details: true });
  assert.equal(detailed.sources!["app/Main.kt"], "fun onStart() {}\n");
});

test("analyzer processes fail on malformed output, nonzero exits and timeouts", async () => {
  await assert.rejects(
    runProcess([process.execPath, "-e", "console.log('bad')"], {}, process.cwd()),
    /single JSON/,
  );
  await assert.rejects(
    runProcess([process.execPath, "-e", "process.exit(3)"], {}, process.cwd()),
    /exited with 3/,
  );
  await assert.rejects(
    runProcess([process.execPath, "-e", "setTimeout(()=>{},10000)"], {}, process.cwd(), 30),
    /timed out/,
  );
});

test("configured timeouts terminate a CPU-bound executable add-on", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "flower-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "main.ts"), "export function main() {}");
  const command = [process.execPath, "-e", "for (;;) {}"];
  const addons = [{ id: "timeout-test", extensions: [".ts"], command, timeoutMs: 100 }];
  await assert.rejects(
    analyze(root, { config: { addons }, allowAddons: true }),
    /timed out after 100 ms/,
  );
  await assert.rejects(
    analyze(root, { config: { addons: [{ ...addons[0], timeoutMs: 0 }] }, allowAddons: true }),
    /Invalid add-on configuration/,
  );
});

test("HTTP links by configured origin and never guesses among identical endpoints", () => {
  const snapshot = fixture();
  snapshot.services.push({
    ...snapshot.services[0],
    id: "api-service",
    name: "api",
    addresses: { http: ["https://api.example/v1"] },
  });
  snapshot.nodes.push({
    ...snapshot.nodes[0],
    id: "api",
    kind: "api",
    serviceId: "api-service",
    endpoint: { protocol: "http", method: "GET", path: "/users/:id" },
  });
  linkRequests(
    snapshot,
    [
      {
        from: "event",
        protocol: "http",
        method: "GET",
        address: "https://api.example/v1/users/{param}?token=secret",
        serviceId: "s",
        evidence: "fetch",
        file: "src/Main.java",
        line: 2,
      },
    ],
    [httpResolver],
  );
  assert.ok(snapshot.edges.some((edge) => edge.from === "event" && edge.to === "api"));
  snapshot.nodes.push({ ...snapshot.nodes.at(-1)!, id: "second-api", serviceId: "s" });
  snapshot.nodes.push({ ...snapshot.nodes.at(-1)!, id: "third-api", serviceId: "s" });
  linkRequests(
    snapshot,
    [
      {
        from: "event",
        protocol: "http",
        method: "GET",
        address: "/users/{param}",
        serviceId: "s",
        evidence: "fetch",
        file: "src/Main.java",
        line: 3,
      },
    ],
    [httpResolver],
  );
  assert.match(snapshot.unresolved.at(-1)!.reason, /ambiguous/);
  assert.ok(!snapshot.edges.some((edge) => edge.line === 3 && edge.to === "second-api"));
  assert.ok(!JSON.stringify(snapshot).includes("token=secret"));
});

test("unknown protocols remain visible and custom resolvers can link them", () => {
  const request = {
    from: "event",
    protocol: "ipc",
    method: "send",
    address: "inventory/get",
    serviceId: "s",
    evidence: "native-addon",
    file: "src/Main.java",
    line: 2,
  };
  const unknown = fixture();
  linkRequests(unknown, [request]);
  assert.equal(unknown.nodes.at(-1)!.kind, "boundary");
  assert.match(unknown.unresolved.at(-1)!.reason, /unsupported-protocol:ipc/);
  const linked = fixture();
  linkRequests(linked, [request], [{ protocol: "ipc", resolve: () => ({ targets: ["handler"] }) }]);
  assert.equal(linked.edges.at(-1)!.kind, "ipc");
  assert.equal(linked.edges.at(-1)!.to, "handler");
});

test("unmapped origins remain uncertain and confirmed integrations are explicitly external", () => {
  const request = {
    from: "event",
    protocol: "http",
    method: "GET",
    address: "https://integration.example/records",
    serviceId: "s",
    evidence: "fetch",
    file: "src/Main.java",
    line: 2,
  };
  const unknown = fixture();
  linkRequests(unknown, [request], [httpResolver]);
  assert.equal(unknown.nodes.at(-1)!.kind, "boundary");
  assert.equal(unknown.unresolved.at(-1)!.reason, "unmapped-origin");
  const known = fixture();
  linkRequests(known, [request], [createHttpResolver(["https://integration.example"])]);
  assert.equal(known.nodes.at(-1)!.kind, "external");
  assert.equal(known.unresolved.length, 0);
});

test("framework add-ons overlay existing symbols without duplicating language parsers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "flower-overlay-"));
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(join(root, "main.ts"), "export function onStart() {}\n");
  const script = `let data='';for await(const chunk of process.stdin)data+=chunk;const input=JSON.parse(data),file=input.files[0],target=input.previous.nodes.find(n=>n.label==='onStart');const node={id:'lifecycle',kind:'entrypoint',label:'start',runtime:'native',layer:'local',language:'typescript',file:file.path,line:1,projectId:file.projectId,serviceId:file.serviceId};console.log(JSON.stringify({protocolVersion:1,analysis:{nodes:[node],edges:[{id:'registration',from:node.id,to:target.id,kind:'lifecycle',confidence:'resolved',evidence:'overlay-test',file:file.path,line:1}],requests:[],unresolved:[],diagnostics:[],analyzedFiles:[file.path]}}));`;
  const config = {
    addons: [
      { id: "lifecycle-overlay", command: [process.execPath, "-e", script], extensions: [".ts"] },
    ],
  };
  const snapshot = await analyze(root, {
    config,
    adapters: [createTypeScriptAdapter()],
    allowAddons: true,
  });
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.kind === "lifecycle" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label === "onStart",
    ),
  );
  const disabled = await analyze(root, {
    adapters: [createTypeScriptAdapter()],
    config: { disabledAnalyzers: ["typescript"] },
  });
  assert.equal(disabled.coverage.analyzed, 0);
  assert.ok(disabled.diagnostics.some((item) => item.code === "NO_ANALYZER"));
});

test("an overlay replaces only the generic unresolved call at its exact source occurrence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "flower-occurrence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "main.ts"),
    "export function load(){fetch('/items');fetch('/items').unknownMethod();unknownOperation()}",
  );
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter()],
    allowAddons: true,
    config: {
      addons: [
        {
          id: "fetch",
          command: [process.execPath, resolve("addons/fetch/dist/cli.js")],
          extensions: [".ts"],
        },
      ],
    },
    resolvers: [httpResolver],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.fallback && item.expression === "fetch"));
  assert.ok(
    snapshot.unresolved.some((item) => item.expression === "unknownOperation" && item.column),
  );
  assert.ok(snapshot.unresolved.some((item) => item.reason === "endpoint-not-found"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "fetch().unknownMethod"));
});
