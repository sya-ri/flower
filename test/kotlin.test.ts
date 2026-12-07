import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sourceWorkspace } from "./helpers.ts";
import { analyze } from "../src/analyze.ts";
import { trace } from "../src/graph.ts";
import { reachability } from "../src/reachability.ts";
import { contractCoverage } from "../src/contracts.ts";
import type { ProtocolInput } from "../src/model.ts";
import { createHttpResolver, httpResolver } from "../addons/http/src/index.ts";
import { openapiAdapter } from "../addons/openapi/src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import {
  createKotlinAdapter,
  libraryContractRules,
  type EvidenceCall,
  type EvidenceDeclaration,
  type ModuleEvidence,
} from "../addons/kotlin/src/index.ts";
import { ktorClientRules, ktorRules } from "../addons/ktor/src/index.ts";
import { sqldelightRules } from "../addons/sqldelight/src/index.ts";
import { komapperRules } from "../addons/komapper/src/index.ts";
import { koinRules } from "../addons/koin/src/index.ts";
import { graphqlKotlinRules } from "../addons/graphql-kotlin/src/index.ts";
import { serializationRules } from "../addons/kotlinx-serialization/src/index.ts";
import { webRules, scriptExtensions } from "./rules.ts";

/**
 * Build module evidence for synthetic sources, filling digests from the source text.
 */
function evidence(
  sources: Record<string, string>,
  declarations: EvidenceDeclaration[],
  calls: Omit<EvidenceCall, "id">[],
  classes: ModuleEvidence["classes"] = [],
): ModuleEvidence {
  return {
    schema: "flower-kotlin-ir/1",
    module: "<main>",
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      sha256: createHash("sha256").update(text).digest("hex"),
      package: "example",
    })),
    classes,
    declarations,
    calls: calls.map((call, id) => ({ id, ...call })),
  };
}

/**
 * Write evidence beside the workspace and return its directory.
 */
async function writeEvidence(root: string, module: ModuleEvidence): Promise<string> {
  const directory = join(root, "..", `${root.split("/").at(-1)}-evidence`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "main.json"), JSON.stringify(module));
  return directory;
}

test("Kotlin evidence becomes functions, resolved calls, override dispatch, and library boundaries", async (t) => {
  const sources = {
    "src/Service.kt": "package example\ninterface Repository { fun find(id: String): String? }\n",
    "src/Impl.kt":
      "package example\nclass RepositoryImpl : Repository { override fun find(id: String) = id }\n",
    "src/Main.kt":
      'package example\nfun main(repository: Repository) { repository.find("a"); println(Client.send()) }\n',
  };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    sources,
    [
      {
        id: "example.Repository.find(kotlin.String)",
        name: "find",
        kind: "function",
        owner: "example.Repository",
        abstract: true,
        file: "src/Service.kt",
        line: 2,
      },
      {
        id: "example.RepositoryImpl.find(kotlin.String)",
        name: "find",
        kind: "function",
        owner: "example.RepositoryImpl",
        overrides: ["example.Repository.find(kotlin.String)"],
        file: "src/Impl.kt",
        line: 2,
      },
      {
        id: "example.main(example.Repository)",
        name: "main",
        kind: "function",
        file: "src/Main.kt",
        line: 2,
      },
    ],
    [
      {
        from: "example.main(example.Repository)",
        target: "example.Repository.find(kotlin.String)",
        name: "example.Repository.find",
        owner: "example.Repository",
        package: "example",
        kind: "call",
        file: "src/Main.kt",
        line: 2,
        column: 35,
      },
      {
        from: "example.main(example.Repository)",
        target: "kotlin.io.println(kotlin.Any)",
        name: "kotlin.io.println",
        package: "kotlin.io",
        kind: "call",
        external: true,
        file: "src/Main.kt",
        line: 2,
        column: 57,
      },
      {
        from: "example.main(example.Repository)",
        target: "vendor.sdk.Client.send()",
        name: "vendor.sdk.Client.send",
        owner: "vendor.sdk.Client",
        package: "vendor.sdk",
        kind: "call",
        external: true,
        file: "src/Main.kt",
        line: 2,
        column: 65,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }])],
    resolvers: [],
  });
  const main = snapshot.nodes.find((node) => node.label === "main")!;
  assert.equal(main.kind, "entrypoint");
  const reached = trace(snapshot, main.id, "down").nodes;
  const implementation = snapshot.nodes.find((node) => node.label === "RepositoryImpl.find")!;
  assert.ok(reached.has(implementation.id));
  const dispatch = snapshot.edges.find((edge) => edge.to === implementation.id)!;
  assert.equal(dispatch.kind, "dispatch");
  assert.equal(dispatch.confidence, "inferred");
  const library = snapshot.nodes.find((node) => node.label === "vendor.sdk::Client.send")!;
  assert.equal(library.runtime, "library");
  assert.ok(snapshot.callBoundaries?.some((item) => item.target === "kotlin.io::println"));
  assert.equal(snapshot.coverage.analyzed, 3);
});

test("Kotlin evidence for an edited source is reported stale and ignored", async (t) => {
  const sources = { "src/Main.kt": "package example\nfun main() {}\n" };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    { "src/Main.kt": "package example\nfun main() { old() }\n" },
    [{ id: "example.main()", name: "main", kind: "function", file: "src/Main.kt", line: 2 }],
    [],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }])],
    resolvers: [],
  });
  assert.ok(snapshot.diagnostics.some((item) => item.code === "KOTLIN_EVIDENCE_STALE"));
  assert.ok(!snapshot.nodes.some((node) => node.label === "main"));
});

test("Ktor routes accumulate prefixes through route lambdas and route functions, with scoped plugins", async (t) => {
  const sources = {
    "client.ts": "export async function load(id: string){ return fetch(`/api/items/${id}`); }",
    "service/src/Main.kt":
      'package example\nfun Application.module() { routing { route("/api") { secured { items() } } } }\n',
    "service/src/Items.kt":
      'package example\nfun Route.items() { route("/items") { get("/{id}") { load() } } }\n',
    "service/src/Auth.kt":
      'package example\nfun Route.secured(build: Route.() -> Unit) { install(guard); build() }\nval guard = createRouteScopedPlugin("Guard") { check() }\nfun check() {}\nfun load() {}\n',
  };
  const root = await sourceWorkspace(sources);
  const backend = Object.fromEntries(
    Object.entries(sources)
      .filter(([path]) => path.startsWith("service/"))
      .map(([path, text]) => [path.slice("service/".length), text]),
  );
  const routing = "io.ktor.server.routing";
  const module = evidence(
    backend,
    [
      {
        id: "example.module(^Application)",
        name: "module",
        kind: "function",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "m$1",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.module(^Application)",
        call: 0,
        parameter: "configuration",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "m$2",
        name: "<anonymous>",
        kind: "lambda",
        parent: "m$1",
        call: 1,
        parameter: "build",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "m$3",
        name: "<anonymous>",
        kind: "lambda",
        parent: "m$2",
        call: 2,
        parameter: "build",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "example.items(^Route)",
        name: "items",
        kind: "function",
        file: "src/Items.kt",
        line: 2,
      },
      {
        id: "i$1",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.items(^Route)",
        call: 4,
        parameter: "build",
        file: "src/Items.kt",
        line: 2,
      },
      {
        id: "i$2",
        name: "<anonymous>",
        kind: "lambda",
        parent: "i$1",
        call: 5,
        parameter: "body",
        file: "src/Items.kt",
        line: 2,
      },
      {
        id: "example.secured(^Route,Function1)",
        name: "secured",
        kind: "function",
        file: "src/Auth.kt",
        line: 2,
      },
      {
        id: "example.guard.<init>",
        name: "guard",
        kind: "initializer",
        property: "example.guard",
        file: "src/Auth.kt",
        line: 3,
      },
      { id: "example.check()", name: "check", kind: "function", file: "src/Auth.kt", line: 4 },
      { id: "example.load()", name: "load", kind: "function", file: "src/Auth.kt", line: 5 },
    ],
    [
      {
        from: "example.module(^Application)",
        target: `${routing}.routing()`,
        name: `${routing}.routing`,
        package: routing,
        kind: "call",
        external: true,
        file: "src/Main.kt",
        line: 2,
        column: 27,
      },
      {
        from: "m$1",
        target: `${routing}.route()`,
        name: `${routing}.route`,
        package: routing,
        kind: "call",
        external: true,
        arguments: [{ name: "path", kind: "Regular", type: "kotlin.String", value: "/api" }],
        file: "src/Main.kt",
        line: 2,
        column: 37,
      },
      {
        from: "m$2",
        target: "example.secured(^Route,Function1)",
        name: "example.secured",
        package: "example",
        kind: "call",
        file: "src/Main.kt",
        line: 2,
        column: 53,
      },
      {
        from: "m$3",
        target: "example.items(^Route)",
        name: "example.items",
        package: "example",
        kind: "call",
        file: "src/Main.kt",
        line: 2,
        column: 63,
      },
      {
        from: "example.items(^Route)",
        target: `${routing}.route()`,
        name: `${routing}.route`,
        package: routing,
        kind: "call",
        external: true,
        arguments: [{ name: "path", kind: "Regular", type: "kotlin.String", value: "/items" }],
        file: "src/Items.kt",
        line: 2,
        column: 21,
      },
      {
        from: "i$1",
        target: `${routing}.get()`,
        name: `${routing}.get`,
        package: routing,
        kind: "call",
        external: true,
        arguments: [{ name: "path", kind: "Regular", type: "kotlin.String", value: "/{id}" }],
        file: "src/Items.kt",
        line: 2,
        column: 41,
      },
      {
        from: "i$2",
        target: "example.load()",
        name: "example.load",
        package: "example",
        kind: "call",
        file: "src/Items.kt",
        line: 2,
        column: 55,
      },
      {
        from: "example.secured(^Route,Function1)",
        target: `${routing}.Route.install()`,
        name: `${routing}.Route.install`,
        owner: `${routing}.Route`,
        package: routing,
        kind: "call",
        external: true,
        arguments: [
          {
            name: "plugin",
            kind: "Regular",
            type: "RouteScopedPlugin",
            references: ["example.guard"],
          },
        ],
        file: "src/Auth.kt",
        line: 2,
        column: 48,
      },
      {
        from: "example.guard.<init>",
        target: "example.check()",
        name: "example.check",
        package: "example",
        kind: "call",
        file: "src/Auth.kt",
        line: 3,
        column: 50,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createTypeScriptAdapter(webRules, scriptExtensions),
      createKotlinAdapter([{ root: "service", directory }], [ktorRules]),
    ],
    resolvers: [httpResolver],
  });
  const route = snapshot.nodes.find((node) => node.kind === "api")!;
  assert.equal(route.label, "GET /api/items/{id}");
  assert.equal(route.properties?.prefixKnown, undefined);
  const load = snapshot.nodes.find(
    (node) => node.label === "load" && node.language === "typescript",
  )!;
  const reached = trace(snapshot, load.id, "down").nodes;
  assert.ok(reached.has(route.id));
  assert.ok(
    reached.has(
      snapshot.nodes.find((node) => node.label === "load" && node.language === "kotlin")!.id,
    ),
  );
  assert.ok(reached.has(snapshot.nodes.find((node) => node.label === "check")!.id));
  const middleware = snapshot.edges.find(
    (edge) => edge.from === route.id && edge.kind === "middleware",
  )!;
  assert.equal(middleware.evidence, "ktor-route-plugin");
  // The function that registers a route keeps its handler, so tracing up from the handler reaches
  // the registration and the application module, while the route stays reached only by requests.
  const handler = snapshot.edges.find(
    (edge) => edge.from === route.id && edge.evidence === "ktor-route-handler",
  )!.to;
  const registration = snapshot.edges.find(
    (edge) => edge.to === handler && edge.evidence === "ktor-route-registration",
  )!;
  assert.equal(snapshot.nodes.find((node) => node.id === registration.from)!.label, "items");
  assert.equal(registration.kind, "callback");
  const callers = trace(snapshot, handler, "up").nodes;
  assert.ok(
    callers.has(
      snapshot.nodes.find(
        (node) => node.properties?.kotlinSignature === "example.module(^Application)",
      )!.id,
    ),
  );
  assert.ok(
    !snapshot.edges.some(
      (edge) => edge.to === route.id && edge.evidence === "ktor-route-registration",
    ),
  );
});

test("Application plugins reach the routes of their own Ktor application only", async (t) => {
  const sources = {
    "src/A.kt":
      'package example\nfun Application.first() { install(Audit) { audit() }; routing { get("/a") { load() } } }\n',
    "src/B.kt": 'package example\nfun Application.second() { routing { get("/b") { load() } } }\n',
    "src/Shared.kt": "package example\nfun audit() {}\nfun load() {}\n",
  };
  const root = await sourceWorkspace(sources);
  const routing = "io.ktor.server.routing";
  const application = "io.ktor.server.application.Application";
  const module = evidence(
    sources,
    [
      {
        id: "example.first(^Application)",
        name: "first",
        kind: "function",
        receiver: application,
        file: "src/A.kt",
        line: 2,
      },
      {
        id: "a$c",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.first(^Application)",
        call: 0,
        parameter: "configure",
        file: "src/A.kt",
        line: 2,
      },
      {
        id: "a$r",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.first(^Application)",
        call: 1,
        parameter: "configuration",
        file: "src/A.kt",
        line: 2,
      },
      {
        id: "a$h",
        name: "<anonymous>",
        kind: "lambda",
        parent: "a$r",
        call: 2,
        parameter: "body",
        file: "src/A.kt",
        line: 2,
      },
      {
        id: "example.second(^Application)",
        name: "second",
        kind: "function",
        receiver: application,
        file: "src/B.kt",
        line: 2,
      },
      {
        id: "b$r",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.second(^Application)",
        call: 3,
        parameter: "configuration",
        file: "src/B.kt",
        line: 2,
      },
      {
        id: "b$h",
        name: "<anonymous>",
        kind: "lambda",
        parent: "b$r",
        call: 4,
        parameter: "body",
        file: "src/B.kt",
        line: 2,
      },
      { id: "example.audit()", name: "audit", kind: "function", file: "src/Shared.kt", line: 2 },
      { id: "example.load()", name: "load", kind: "function", file: "src/Shared.kt", line: 3 },
    ],
    [
      {
        from: "example.first(^Application)",
        target: "io.ktor.server.application.install(Pipeline,Plugin,Function1)",
        name: "io.ktor.server.application.install",
        package: "io.ktor.server.application",
        kind: "call",
        external: true,
        arguments: [
          { name: "plugin", kind: "Regular", type: "example.Audit" },
          { name: "configure", kind: "Regular", type: "Function1", lambda: true },
        ],
        file: "src/A.kt",
        line: 2,
        column: 28,
      },
      {
        from: "example.first(^Application)",
        target: `${routing}.routing()`,
        name: `${routing}.routing`,
        package: routing,
        kind: "call",
        external: true,
        file: "src/A.kt",
        line: 2,
        column: 54,
      },
      {
        from: "a$r",
        target: `${routing}.get()`,
        name: `${routing}.get`,
        package: routing,
        kind: "call",
        external: true,
        arguments: [{ name: "path", kind: "Regular", type: "kotlin.String", value: "/a" }],
        file: "src/A.kt",
        line: 2,
        column: 64,
      },
      {
        from: "example.second(^Application)",
        target: `${routing}.routing()`,
        name: `${routing}.routing`,
        package: routing,
        kind: "call",
        external: true,
        file: "src/B.kt",
        line: 2,
        column: 29,
      },
      {
        from: "b$r",
        target: `${routing}.get()`,
        name: `${routing}.get`,
        package: routing,
        kind: "call",
        external: true,
        arguments: [{ name: "path", kind: "Regular", type: "kotlin.String", value: "/b" }],
        file: "src/B.kt",
        line: 2,
        column: 39,
      },
      {
        from: "a$c",
        target: "example.audit()",
        name: "example.audit",
        package: "example",
        kind: "call",
        file: "src/A.kt",
        line: 2,
        column: 44,
      },
      {
        from: "a$h",
        target: "example.load()",
        name: "example.load",
        package: "example",
        kind: "call",
        file: "src/A.kt",
        line: 2,
        column: 75,
      },
      {
        from: "b$h",
        target: "example.load()",
        name: "example.load",
        package: "example",
        kind: "call",
        file: "src/B.kt",
        line: 2,
        column: 50,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }], [ktorRules])],
    resolvers: [],
  });
  /**
   * Labels of the application plugins a route runs.
   */
  const plugins = (label: string) => {
    const route = snapshot.nodes.find((node) => node.label === label)!;
    return snapshot.edges
      .filter((edge) => edge.from === route.id && edge.evidence === "ktor-application-plugin")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label);
  };
  assert.deepEqual(plugins("GET /a"), ["install Audit"]);
  assert.deepEqual(plugins("GET /b"), []);
});

test("Ktor client requests read URL templates and parameters and reach OpenAPI YAML operations across documents", async (t) => {
  const kotlin = {
    "src/Api.kt":
      'package example\nclass RecordsApi(val client: HttpClient, val baseUrl: String) {\n  suspend fun get(id: String) = client.get("${baseUrl}/records/${encode(id)}")\n}\n',
    "src/Send.kt":
      'package example\nsuspend fun send(client: HttpClient, path: String) = client.post(path)\nsuspend fun create(client: HttpClient) = send(client, "/records")\n',
    "src/Use.kt": 'package example\nsuspend fun useGenerated(api: GeneratedApi) = api.fetch("9")\n',
    "src/Remove.kt":
      'package example\nsuspend fun remove(client: HttpClient, base: String, id: String) = client.request { url("$base/records/$id"); method = HttpMethod.Delete }\nsuspend fun removeSeven(client: HttpClient, base: String) = remove(client, base, "7")\n',
  };
  const root = await sourceWorkspace({
    ...Object.fromEntries(Object.entries(kotlin).map(([path, text]) => [`client/${path}`, text])),
    "api/openapi.yaml": [
      "openapi: 3.1.0",
      "info: { title: records, version: '1' }",
      "paths:",
      "  /records:",
      "    $ref: './paths/records.yaml#/records'",
      "  /records/{id}:",
      "    $ref: './paths/records.yaml#/record'",
      "",
    ].join("\n"),
    "api/paths/records.yaml": [
      "records:",
      "  post:",
      "    operationId: createRecord",
      "    requestBody:",
      "      required: true",
      "      content:",
      "        application/json:",
      "          schema:",
      "            $ref: '../components.yaml#/Input'",
      "record:",
      "  parameters:",
      "    - { name: id, in: path, required: true, schema: { type: string } }",
      "  get:",
      "    operationId: getRecord",
      "    responses:",
      "      '200':",
      "        description: found",
      "        content:",
      "          application/json:",
      "            schema:",
      "              $ref: '../responses.yaml#/Record'",
      "  delete:",
      "    operationId: deleteRecord",
      "",
    ].join("\n"),
    "api/responses.yaml": ["Record:", "  type: object", ""].join("\n"),
    "api/components.yaml": [
      "Input:",
      "  type: object",
      "  required: [title]",
      "  properties:",
      "    title: { type: string }",
      "",
    ].join("\n"),
  });
  const request = "io.ktor.client.request";
  const module = evidence(
    kotlin,
    [
      {
        id: "example.RecordsApi.get(kotlin.String)",
        name: "get",
        kind: "function",
        owner: "example.RecordsApi",
        file: "src/Api.kt",
        line: 3,
      },
      {
        id: "example.send(HttpClient,kotlin.String)",
        name: "send",
        kind: "function",
        file: "src/Send.kt",
        line: 2,
      },
      {
        id: "example.create(HttpClient)",
        name: "create",
        kind: "function",
        file: "src/Send.kt",
        line: 3,
      },
      {
        id: "example.remove(HttpClient,kotlin.String,kotlin.String)",
        name: "remove",
        kind: "function",
        file: "src/Remove.kt",
        line: 2,
      },
      {
        id: "r$1",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.remove(HttpClient,kotlin.String,kotlin.String)",
        call: 2,
        parameter: "block",
        file: "src/Remove.kt",
        line: 2,
      },
      {
        id: "example.removeSeven(HttpClient,kotlin.String)",
        name: "removeSeven",
        kind: "function",
        file: "src/Remove.kt",
        line: 3,
      },
      {
        id: "example.useGenerated(GeneratedApi)",
        name: "useGenerated",
        kind: "function",
        file: "src/Use.kt",
        line: 2,
      },
      // Generated sources are compiled with the project but not captured.
      {
        id: "example.GeneratedApi.fetch(kotlin.String)",
        name: "fetch",
        kind: "function",
        owner: "example.GeneratedApi",
        file: "build/generated/GeneratedApi.kt",
        line: 5,
      },
    ],
    [
      {
        from: "example.RecordsApi.get(kotlin.String)",
        target: `${request}.get(HttpClient,kotlin.String,Function1)`,
        name: `${request}.get`,
        package: request,
        kind: "call",
        external: true,
        arguments: [
          { name: "<this>", kind: "ExtensionReceiver", type: "io.ktor.client.HttpClient" },
          {
            name: "urlString",
            kind: "Regular",
            type: "kotlin.String",
            template: [{ dynamic: true }, { text: "/records/" }, { dynamic: true }],
          },
        ],
        file: "src/Api.kt",
        line: 3,
        column: 38,
      },
      {
        from: "example.send(HttpClient,kotlin.String)",
        target: `${request}.post(HttpClient,kotlin.String,Function1)`,
        name: `${request}.post`,
        package: request,
        kind: "call",
        external: true,
        arguments: [
          {
            name: "<this>",
            kind: "ExtensionReceiver",
            type: "io.ktor.client.HttpClient",
            parameter: "client",
          },
          { name: "urlString", kind: "Regular", type: "kotlin.String", parameter: "path" },
        ],
        file: "src/Send.kt",
        line: 2,
        column: 58,
      },
      {
        from: "example.remove(HttpClient,kotlin.String,kotlin.String)",
        target: `${request}.request(HttpClient,Function1)`,
        name: `${request}.request`,
        package: request,
        kind: "call",
        external: true,
        arguments: [{ name: "block", kind: "Regular", type: "Function1", lambda: true }],
        file: "src/Remove.kt",
        line: 2,
        column: 70,
      },
      {
        from: "r$1",
        target: `${request}.url(HttpRequestBuilder,kotlin.String)`,
        name: `${request}.url`,
        package: request,
        kind: "call",
        external: true,
        arguments: [
          {
            name: "urlString",
            kind: "Regular",
            type: "kotlin.String",
            template: [{ parameter: "base" }, { text: "/records/" }, { parameter: "id" }],
          },
        ],
        file: "src/Remove.kt",
        line: 2,
        column: 81,
      },
      {
        from: "r$1",
        target: `${request}.HttpRequestBuilder.<set-method>(io.ktor.http.HttpMethod)`,
        name: `${request}.HttpRequestBuilder.method`,
        package: request,
        kind: "set",
        external: true,
        arguments: [
          {
            name: "<set-?>",
            kind: "Regular",
            type: "io.ktor.http.HttpMethod",
            references: ["io.ktor.http.HttpMethod.Companion.Delete"],
          },
        ],
        file: "src/Remove.kt",
        line: 2,
        column: 108,
      },
      {
        from: "example.useGenerated(GeneratedApi)",
        target: "example.GeneratedApi.fetch(kotlin.String)",
        name: "example.GeneratedApi.fetch",
        owner: "example.GeneratedApi",
        package: "example",
        kind: "call",
        targetFile: "build/generated/GeneratedApi.kt",
        arguments: [
          {
            name: "<this>",
            kind: "DispatchReceiver",
            type: "example.GeneratedApi",
            parameter: "api",
          },
          { name: "id", kind: "Regular", type: "kotlin.String", value: "9" },
        ],
        file: "src/Use.kt",
        line: 2,
        column: 54,
      },
      {
        from: "example.GeneratedApi.fetch(kotlin.String)",
        target: `${request}.get(HttpClient,kotlin.String,Function1)`,
        name: `${request}.get`,
        package: request,
        kind: "call",
        external: true,
        arguments: [
          {
            name: "urlString",
            kind: "Regular",
            type: "kotlin.String",
            template: [{ dynamic: true }, { text: "/records/" }, { parameter: "id" }],
          },
        ],
        file: "build/generated/GeneratedApi.kt",
        line: 6,
        column: 5,
      },
      {
        from: "example.create(HttpClient)",
        target: "example.send(HttpClient,kotlin.String)",
        name: "example.send",
        package: "example",
        kind: "call",
        arguments: [
          {
            name: "client",
            kind: "Regular",
            type: "io.ktor.client.HttpClient",
            parameter: "client",
          },
          { name: "path", kind: "Regular", type: "kotlin.String", value: "/records" },
        ],
        file: "src/Send.kt",
        line: 3,
        column: 46,
      },
      {
        from: "example.removeSeven(HttpClient,kotlin.String)",
        target: "example.remove(HttpClient,kotlin.String,kotlin.String)",
        name: "example.remove",
        package: "example",
        kind: "call",
        arguments: [
          {
            name: "client",
            kind: "Regular",
            type: "io.ktor.client.HttpClient",
            parameter: "client",
          },
          { name: "base", kind: "Regular", type: "kotlin.String", parameter: "base" },
          { name: "id", kind: "Regular", type: "kotlin.String", value: "7" },
        ],
        file: "src/Remove.kt",
        line: 3,
        column: 60,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter([{ root: "client", directory }], [ktorClientRules]),
      openapiAdapter,
    ],
    config: {
      services: [
        { root: "client", name: "client" },
        { root: "api", name: "records" },
      ],
    },
    resolvers: [
      createHttpResolver(
        [],
        [],
        [
          { from: "/records", to: "/records", service: "records" },
          { from: "/records/{rest*}", to: "/records/{rest*}", service: "records" },
        ],
      ),
    ],
  });
  /**
   * The contract operation with a label.
   */
  const operation = (label: string) => snapshot.nodes.find((node) => node.label === label)!;
  const create = operation("POST /records");
  assert.equal(create.file, "api/paths/records.yaml");
  assert.equal(create.line, 2);
  assert.deepEqual(create.endpoint?.inputs, [{ location: "body", name: "title", required: true }]);
  assert.deepEqual(operation("GET /records/{id}").endpoint?.inputs, [
    { location: "path", name: "id", required: true },
  ]);
  /**
   * Labels of the nodes that reach an operation.
   */
  const callers = (label: string) =>
    snapshot.edges
      .filter((edge) => edge.to === operation(label).id)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.from)?.label)
      .sort();
  // A call into a generated client sends the request made inside it.
  assert.deepEqual(callers("GET /records/{id}"), ["RecordsApi.get", "useGenerated"]);
  assert.deepEqual(callers("POST /records"), ["send"]);
  assert.deepEqual(callers("DELETE /records/{id}"), ["remove"]);
  assert.ok(!snapshot.edges.some((edge) => edge.confidence === "candidate"));
  assert.deepEqual(
    snapshot.diagnostics.filter(
      (item) => item.code === "NOT_ANALYZED" || item.code === "NO_ANALYZER",
    ),
    [],
  );
});

test("Ktor client requests reach the operation their generated client names, and configured functions reach named systems", async (t) => {
  const kotlin = {
    "src/Page.kt":
      "package example\nsuspend fun showPage(api: PagesApi, path: String) = api.getPage(path)\n",
    "src/Probe.kt":
      "package example\nclass ImageProbe(val client: HttpClient) { suspend fun probe(url: String) = client.head(url) }\nclass ImageProbeCache(val client: HttpClient) { suspend fun fetch(url: String) = client.get(url) }\n",
  };
  const root = await sourceWorkspace({
    ...Object.fromEntries(Object.entries(kotlin).map(([path, text]) => [`client/${path}`, text])),
    "api/openapi.yaml": [
      "openapi: 3.1.0",
      "info: { title: pages, version: '1' }",
      "paths:",
      "  /notify:",
      "    post: { operationId: notify }",
      "  /{page_path}:",
      "    parameters:",
      "      - { name: page_path, in: path, required: true, schema: { type: string } }",
      "    post: { $ref: './operations.yaml#/getPage' }",
      "",
    ].join("\n"),
    // The operation itself is declared in another document.
    "api/operations.yaml": ["getPage:", "  operationId: getPage", ""].join("\n"),
  });
  const request = "io.ktor.client.request";
  /**
   * A request call whose URL is the function's `url` parameter.
   */
  const probe = (from: string, verb: string, line: number) => ({
    from,
    target: `${request}.${verb}(HttpClient,kotlin.String,Function1)`,
    name: `${request}.${verb}`,
    package: request,
    kind: "call" as const,
    external: true,
    arguments: [{ name: "urlString", kind: "Regular", type: "kotlin.String", parameter: "url" }],
    file: "src/Probe.kt",
    line,
    column: 60,
  });
  const module = evidence(
    kotlin,
    [
      {
        id: "example.showPage(PagesApi,kotlin.String)",
        name: "showPage",
        kind: "function",
        file: "src/Page.kt",
        line: 2,
      },
      {
        id: "example.ImageProbe.probe(kotlin.String)",
        name: "probe",
        kind: "function",
        owner: "example.ImageProbe",
        file: "src/Probe.kt",
        line: 2,
      },
      {
        id: "example.ImageProbeCache.fetch(kotlin.String)",
        name: "fetch",
        kind: "function",
        owner: "example.ImageProbeCache",
        file: "src/Probe.kt",
        line: 3,
      },
      // Generated sources are compiled with the project but not captured.
      {
        id: "example.PagesApi.getPage(kotlin.String)",
        name: "getPage",
        kind: "function",
        owner: "example.PagesApi",
        file: "build/generated/PagesApi.kt",
        line: 5,
      },
    ],
    [
      {
        from: "example.showPage(PagesApi,kotlin.String)",
        target: "example.PagesApi.getPage(kotlin.String)",
        name: "example.PagesApi.getPage",
        owner: "example.PagesApi",
        package: "example",
        kind: "call",
        targetFile: "build/generated/PagesApi.kt",
        arguments: [
          { name: "pagePath", kind: "Regular", type: "kotlin.String", parameter: "path" },
        ],
        file: "src/Page.kt",
        line: 2,
        column: 60,
      },
      {
        from: "example.PagesApi.getPage(kotlin.String)",
        target: `${request}.post(HttpClient,kotlin.String,Function1)`,
        name: `${request}.post`,
        package: request,
        kind: "call",
        external: true,
        arguments: [
          {
            name: "urlString",
            kind: "Regular",
            type: "kotlin.String",
            // `"$baseUrl/${encode(pagePath)}"`: neither the origin nor the path is known.
            template: [{ dynamic: true }, { text: "/" }, { dynamic: true }],
          },
        ],
        file: "build/generated/PagesApi.kt",
        line: 6,
        column: 5,
      },
      probe("example.ImageProbe.probe(kotlin.String)", "head", 2),
      probe("example.ImageProbeCache.fetch(kotlin.String)", "get", 3),
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter(
        [{ root: "client", directory }],
        [
          (c) =>
            ktorClientRules(c, {
              destinations: [{ declaration: "example.ImageProbe", label: "Image host" }],
            }),
        ],
      ),
      openapiAdapter,
    ],
    config: {
      services: [
        { root: "client", name: "client" },
        { root: "api", name: "pages" },
      ],
    },
    resolvers: [httpResolver],
  });
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  /**
   * Labels of the nodes a function reaches with an edge kind.
   */
  const reached = (label: string, kind: string) =>
    snapshot.edges
      .filter((edge) => byId.get(edge.from)?.label === label && edge.kind === kind)
      .map((edge) => byId.get(edge.to)?.label);
  // The address fits both operations; the generated function names the one it calls.
  assert.deepEqual(reached("showPage", "http"), ["POST /{page_path}"]);
  assert.deepEqual(reached("ImageProbe.probe", "HEAD"), ["Image host"]);
  // A class whose name only starts with the configured one keeps its unknown address.
  assert.deepEqual(reached("ImageProbeCache.fetch", "http"), ["GET {param}"]);
  assert.ok(
    snapshot.unresolved.some(
      (item) =>
        byId.get(item.from)?.label === "ImageProbeCache.fetch" && item.reason === "dynamic-address",
    ),
  );
  assert.ok(
    !snapshot.unresolved.some((item) =>
      ["showPage", "ImageProbe.probe"].includes(byId.get(item.from)?.label ?? ""),
    ),
  );
});

test("SQLDelight tables belong to the source root's database, and named roots share one database", async (t) => {
  const sources = {
    "app/src/main/sqldelight/example/a/Item.sq": "CREATE TABLE items (id TEXT NOT NULL);\n",
    "app/src/main/sqldelight/example/b/Use.sq": "findItem:\nSELECT * FROM items WHERE id = :id;\n",
    "admin/src/main/sqldelight/example/admin/Item.sq":
      "CREATE TABLE items (id TEXT NOT NULL);\n\nlistItems:\nSELECT * FROM items;\n",
    "other/src/main/sqldelight/example/other/Item.sq": "CREATE TABLE items (id TEXT NOT NULL);\n",
    "other/src/main/sqldelight/example/reader/Read.sq": "readItems:\nSELECT * FROM items;\n",
    "app/src/main/kotlin/App.kt": 'package example\nfun find(q: UseQueries) = q.findItem("a")\n',
    "admin/src/main/kotlin/Admin.kt": "package example\nfun list(q: ItemQueries) = q.listItems()\n",
    "other/src/main/kotlin/Other.kt": "package example\nfun read(q: ItemQueries) = q.readItems()\n",
  };
  const root = await sourceWorkspace(sources);
  const kotlin = Object.fromEntries(
    Object.entries(sources).filter(([path]) => path.endsWith(".kt")),
  );
  /**
   * A call to a generated query method.
   */
  const queryCall = (from: string, owner: string, name: string, file: string) => ({
    from,
    target: `${owner}.${name}()`,
    name: `${owner}.${name}`,
    owner,
    package: owner.slice(0, owner.lastIndexOf(".")),
    kind: "call" as const,
    file,
    line: 2,
    column: 30,
  });
  const module = evidence(
    kotlin,
    [
      {
        id: "example.find(UseQueries)",
        name: "find",
        kind: "function",
        file: "app/src/main/kotlin/App.kt",
        line: 2,
      },
      {
        id: "example.list(ItemQueries)",
        name: "list",
        kind: "function",
        file: "admin/src/main/kotlin/Admin.kt",
        line: 2,
      },
      {
        id: "example.read(ItemQueries)",
        name: "read",
        kind: "function",
        file: "other/src/main/kotlin/Other.kt",
        line: 2,
      },
    ],
    [
      queryCall(
        "example.find(UseQueries)",
        "example.b.UseQueries",
        "findItem",
        "app/src/main/kotlin/App.kt",
      ),
      queryCall(
        "example.list(ItemQueries)",
        "example.admin.ItemQueries",
        "listItems",
        "admin/src/main/kotlin/Admin.kt",
      ),
      queryCall(
        "example.read(ItemQueries)",
        "example.reader.ReadQueries",
        "readItems",
        "other/src/main/kotlin/Other.kt",
      ),
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const databases = [
    { root: "app/src/main/sqldelight", name: "shared" },
    { root: "admin/src/main/sqldelight", name: "shared" },
  ];
  const snapshot = await analyze(root, {
    // The last matching rule wins: every table goes to "other", then the shared database to its own lane.
    config: {
      layers: [
        { id: "shared", name: "Shared database", depth: 1 },
        { id: "other", name: "Other database", depth: 1 },
      ],
      layerRules: [
        { kind: "store", layer: "other" },
        { kind: "store", properties: { database: "shared" }, layer: "shared" },
      ],
    },
    adapters: [
      createKotlinAdapter(
        [{ root: ".", directory }],
        [(c) => sqldelightRules(c, { databases })],
        [".kt", ".sq"],
      ),
    ],
    resolvers: [],
  });
  /**
   * Store nodes a function reaches.
   */
  const storesOf = (label: string) => {
    const start = snapshot.nodes.find((node) => node.label === label)!;
    const reached = trace(snapshot, start.id, "down").nodes;
    return snapshot.nodes.filter((node) => node.kind === "store" && reached.has(node.id));
  };
  const [shared] = storesOf("find");
  // Named source roots share one table, located at one of the statements that create it.
  assert.match(
    shared.file!,
    /^(?:app|admin)\/src\/main\/sqldelight\/example\/(?:a|admin)\/Item\.sq$/,
  );
  assert.equal(shared.line, 1);
  assert.equal(shared.properties?.database, "shared");
  assert.deepEqual(
    storesOf("list").map((node) => node.id),
    [shared.id],
  );
  const [other] = storesOf("read");
  assert.notEqual(other.id, shared.id);
  // A table declared in another package of the same source root is the same table.
  assert.equal(other.file, "other/src/main/sqldelight/example/other/Item.sq");
  assert.equal(other.properties?.database, "other/src/main/sqldelight");
  // Layer rules can place stores by their database.
  assert.equal(shared.layer, "shared");
  assert.equal(other.layer, "other");
});

test("SQLDelight queries reach the tables of their labeled statements, and Komapper metamodels reach entity tables", async (t) => {
  const sources = {
    "src/main/sqldelight/example/data/Item.sq":
      "CREATE TABLE items (id TEXT NOT NULL);\n\nfindItem:\nSELECT * FROM items WHERE id = :id;\n\nrecordView:\nINSERT INTO views SELECT id FROM items WHERE id = :id;\n",
    "src/main/kotlin/Repository.kt":
      'package example\nclass Repository(val queries: ItemQueries) { fun find() = queries.findItem("a") }\n',
    "src/main/kotlin/Mirror.kt":
      'package example\n@KomapperEntity @KomapperTable("ORDERS") data class Order(val id: String)\nfun orders() = QueryDsl.from(Meta.order)\n',
  };
  const root = await sourceWorkspace(sources);
  const kotlin = Object.fromEntries(
    Object.entries(sources).filter(([path]) => path.endsWith(".kt")),
  );
  const module = evidence(
    kotlin,
    [
      {
        id: "example.Repository.find()",
        name: "find",
        kind: "function",
        owner: "example.Repository",
        file: "src/main/kotlin/Repository.kt",
        line: 2,
      },
      {
        id: "example.orders()",
        name: "orders",
        kind: "function",
        file: "src/main/kotlin/Mirror.kt",
        line: 3,
      },
    ],
    [
      {
        from: "example.Repository.find()",
        target: "example.data.ItemQueries.findItem(kotlin.String)",
        name: "example.data.ItemQueries.findItem",
        owner: "example.data.ItemQueries",
        package: "example.data",
        kind: "call",
        targetFile: "build/generated/ItemQueries.kt",
        file: "src/main/kotlin/Repository.kt",
        line: 2,
        column: 64,
      },
      {
        from: "example.orders()",
        target: "example._Order.Companion.<get-order>()",
        name: "example._Order.Companion.order",
        owner: "example._Order.Companion",
        package: "example",
        kind: "get",
        type: "example._Order",
        targetFile: "build/generated/_Order.kt",
        file: "src/main/kotlin/Mirror.kt",
        line: 3,
        column: 30,
      },
      {
        from: "example.orders()",
        target: "org.komapper.core.dsl.QueryDsl.Companion.from(EntityMetamodel)",
        name: "org.komapper.core.dsl.QueryDsl.Companion.from",
        owner: "org.komapper.core.dsl.QueryDsl.Companion",
        package: "org.komapper.core.dsl",
        kind: "call",
        external: true,
        arguments: [{ name: "metamodel", kind: "Regular", type: "example._Order" }],
        file: "src/main/kotlin/Mirror.kt",
        line: 3,
        column: 16,
      },
    ],
    [
      {
        id: "example.Order",
        name: "Order",
        kind: "CLASS",
        file: "src/main/kotlin/Mirror.kt",
        line: 2,
        supertypes: [],
        annotations: [
          { type: "org.komapper.annotation.KomapperEntity", arguments: {} },
          { type: "org.komapper.annotation.KomapperTable", arguments: { name: "ORDERS" } },
        ],
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter(
        [{ root: ".", directory }],
        [sqldelightRules, (c) => komapperRules(c, { database: "mirror" })],
        [".kt", ".sq"],
      ),
    ],
    resolvers: [],
  });
  const find = snapshot.nodes.find((node) => node.label === "Repository.find")!;
  const query = snapshot.nodes.find((node) => node.label === "ItemQueries.findItem")!;
  assert.equal(query.file, "src/main/sqldelight/example/data/Item.sq");
  assert.equal(query.line, 3);
  assert.ok(trace(snapshot, find.id, "down").nodes.has(query.id));
  const items = snapshot.nodes.find((node) => node.kind === "store" && node.label === "items")!;
  assert.equal(items.line, 1);
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.from === query.id && edge.to === items.id && edge.kind === "read",
    ),
  );
  assert.ok(
    !snapshot.nodes.some((node) => node.label === "views"),
    "only the called statement is linked",
  );
  const orders = snapshot.nodes.find((node) => node.kind === "store" && node.label === "ORDERS")!;
  assert.equal(orders.properties?.database, "mirror");
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.to === orders.id && edge.kind === "read" && edge.evidence === "komapper-metamodel",
    ),
  );
  assert.ok(!snapshot.nodes.some((node) => node.label.includes("QueryDsl")));
});

test("Komapper SQL templates given as constants reach the tables their SQL uses", async (t) => {
  const sources = {
    "src/main/kotlin/OrderTemplate.kt":
      'package example.order\nconst val TOTALS = "SELECT PLAN_CODE, SUM(AMOUNT) FROM ORDER_TBL JOIN PLANS USING (PLAN_CODE)"\nfun totals() = QueryDsl.fromTemplate(TOTALS)\n',
  };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    sources,
    [
      {
        id: "example.order.totals()",
        name: "totals",
        kind: "function",
        file: "src/main/kotlin/OrderTemplate.kt",
        line: 3,
      },
    ],
    [
      {
        from: "example.order.totals()",
        target: "org.komapper.core.dsl.QueryDsl.fromTemplate(kotlin.String)",
        name: "org.komapper.core.dsl.QueryDsl.fromTemplate",
        owner: "org.komapper.core.dsl.QueryDsl",
        package: "org.komapper.core.dsl",
        kind: "call",
        external: true,
        arguments: [
          {
            name: "sql",
            kind: "Regular",
            type: "kotlin.String",
            value: "SELECT PLAN_CODE, SUM(AMOUNT) FROM ORDER_TBL JOIN PLANS USING (PLAN_CODE)",
          },
        ],
        file: "src/main/kotlin/OrderTemplate.kt",
        line: 3,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter(
        [{ root: ".", directory }],
        [(c) => komapperRules(c, { database: "mirror" })],
      ),
    ],
    resolvers: [],
  });
  const totals = snapshot.nodes.find((node) => node.label === "totals")!;
  const tables = snapshot.edges
    .filter((edge) => edge.from === totals.id && edge.evidence === "komapper-template")
    .map((edge) => `${edge.kind} ${snapshot.nodes.find((node) => node.id === edge.to)!.label}`)
    .sort();
  assert.deepEqual(tables, ["read ORDER_TBL", "read PLANS"]);
  assert.ok(!snapshot.nodes.some((node) => node.label.includes("fromTemplate")));
});

test("Configured library contracts turn SDK calls into external systems", async (t) => {
  const sources = {
    "src/Storage.kt": "package example\nfun upload(client: StorageClient) { client.putObject() }\n",
  };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    sources,
    [
      {
        id: "example.upload(StorageClient)",
        name: "upload",
        kind: "function",
        file: "src/Storage.kt",
        line: 2,
      },
    ],
    [
      {
        from: "example.upload(StorageClient)",
        target: "com.example.sdk.services.storage.StorageClient.putObject()",
        name: "com.example.sdk.services.storage.StorageClient.putObject",
        owner: "com.example.sdk.services.storage.StorageClient",
        package: "com.example.sdk.services.storage",
        kind: "call",
        external: true,
        file: "src/Storage.kt",
        line: 2,
        column: 37,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter(
        [{ root: ".", directory }],
        [
          (c) =>
            libraryContractRules(c, [
              { package: "com.example.sdk.services.{name}", label: "SDK {name}" },
            ]),
        ],
      ),
    ],
    resolvers: [],
  });
  const storage = snapshot.nodes.find((node) => node.label === "SDK storage")!;
  assert.equal(storage.kind, "external");
  const edge = snapshot.edges.find((item) => item.to === storage.id)!;
  assert.equal(edge.kind, "putObject");
  assert.equal(edge.evidence, "configured-library-contract");
  assert.ok(!snapshot.nodes.some((node) => node.runtime === "library"));
});

test("The compiler plugin records resolved calls, lambdas, callable references, generated members, properties, objects, enum entries, and constant arguments", async (t) => {
  let kotlinc: string;
  try {
    kotlinc = execFileSync("sh", ["-c", "command -v kotlinc"], { encoding: "utf8" }).trim();
  } catch {
    t.skip("kotlinc is not installed");
    return;
  }
  const jar = execFileSync("sh", ["addons/kotlin/plugin/build.sh"], { encoding: "utf8" })
    .trim()
    .split("\n")
    .at(-1)!;
  const root = await sourceWorkspace({
    "src/App.kt":
      'package example\nobject Paths { const val id = "id" }\ninterface Store { fun read(key: String): String }\nclass MemoryStore : Store { override fun read(key: String) = key }\nfun String.scope(path: String, build: String.() -> Unit) { build() }\nfun run(store: Store) { "root".scope("/items/{${Paths.id}}") { store.read(this) } }\nfun open(url: String) = url\nfun link(base: String, id: String) = open("$base/items/$id?n=${id.length}")\ndata class Point(val x: Int)\nclass Wrapped(store: Store) : Store by store\nfun upper(value: String) = value.uppercase()\nfun all(items: List<String>) = items.map(::upper)\nclass Counted { val n: Int\n init { n = open("x").length } }\nfun local(): String {\n fun inner() = "a"\n val cached by lazy { inner() }\n return cached\n}\ninterface Holder { val value: String }\nclass HolderImpl : Holder { override val value = open("x") }\nfun touch() = Paths\nenum class Kind(val label: String) { A(open("a")), B(open("b")) }\nfun pick() = Kind.A\n',
  });
  const output = join(root, "evidence");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  execFileSync(
    kotlinc,
    [
      join(root, "src/App.kt"),
      `-Xplugin=${jar}`,
      "-P",
      `plugin:flower:output=${output}`,
      "-P",
      `plugin:flower:root=${root}`,
      "-d",
      join(root, "classes"),
    ],
    { stdio: "pipe" },
  );
  const module = JSON.parse(await readFile(join(output, "main.json"), "utf8")) as ModuleEvidence;
  const scope = module.calls.find((call) => call.name === "example.scope")!;
  assert.equal(scope.arguments?.find((argument) => argument.name === "path")?.value, "/items/{id}");
  const lambda = module.declarations.find(
    (declaration) => declaration.kind === "lambda" && declaration.call === scope.id,
  )!;
  assert.equal(lambda.parameter, "build");
  const read = module.calls.find((call) => call.name === "example.Store.read")!;
  assert.equal(read.from, lambda.id);
  // The receiver passes the enclosing function's parameter on unchanged.
  assert.equal(
    read.arguments?.find((argument) => argument.kind === "DispatchReceiver")?.parameter,
    "store",
  );
  const override = module.declarations.find(
    (declaration) => declaration.id === "example.MemoryStore.read(kotlin.String)",
  )!;
  assert.deepEqual(override.overrides, ["example.Store.read(kotlin.String)"]);
  assert.equal(override.visibility, "public");
  assert.equal(
    module.declarations.find((declaration) => declaration.id === "example.Paths.id.<init>")?.value,
    "id",
  );
  // A template with unknown parts keeps its literal text and the parameters it reads.
  const open = module.calls.find((call) => call.name === "example.open")!;
  assert.deepEqual(open.arguments?.[0].template, [
    { parameter: "base" },
    { text: "/items/" },
    { parameter: "id" },
    { text: "?n=" },
    { dynamic: true },
  ]);
  assert.equal(scope.arguments?.find((argument) => argument.name === "path")?.template, undefined);
  assert.equal(module.files[0].path, "src/App.kt");
  // A callable reference names the function it runs, without a declaration for the adapter.
  assert.ok(
    module.calls.some(
      (call) =>
        call.kind === "reference" &&
        call.target === "example.upper(kotlin.String)" &&
        call.from === "example.all(kotlin.collections.List)",
    ),
  );
  assert.ok(!module.declarations.some((declaration) => declaration.id.includes("$upper@")));
  // Members the compiler writes are marked, and the ones the source writes are not.
  /**
   * Whether the member of a class the evidence records is marked as compiler-generated.
   */
  const generated = (owner: string, name: string) =>
    module.declarations.find(
      (declaration) => declaration.owner === owner && declaration.name === name,
    )?.generated;
  assert.equal(generated("example.Point", "component1"), true);
  assert.equal(generated("example.Wrapped", "read"), true);
  assert.equal(override.generated, undefined);
  // Calls to local functions and local delegated properties name the declarations recorded.
  for (const name of ["inner", "<get-cached>"]) {
    const local = module.declarations.find((declaration) => declaration.name === name)!;
    assert.ok(
      module.calls.some((call) => call.target === local.id),
      name,
    );
  }
  // Classes list their properties with what they override, and so do property initializers.
  assert.deepEqual(
    module.classes
      .find((type) => type.id === "example.HolderImpl")
      ?.properties?.map((property) => [property.id, property.overrides]),
    [["example.HolderImpl.value", ["example.Holder.value"]]],
  );
  assert.deepEqual(
    module.declarations.find((declaration) => declaration.id === "example.HolderImpl.value.<init>")
      ?.overriddenProperties,
    ["example.Holder.value"],
  );
  // Return types keep their type arguments.
  assert.equal(
    module.declarations.find(
      (declaration) => declaration.id === "example.all(kotlin.collections.List)",
    )?.returns,
    "kotlin.collections.List<kotlin.String>",
  );
  // An enum entry's constructor arguments belong to the entry, and reading the entry reaches it.
  const entry = module.declarations.find(
    (declaration) => declaration.id === "example.Kind.A.<init>",
  );
  assert.equal(entry?.enumEntry, true);
  assert.ok(module.calls.some((call) => call.from === entry!.id && call.name === "example.open"));
  assert.ok(
    module.calls.some((call) => call.from === "example.pick()" && call.target === entry!.id),
  );
  // Using an object constructs it.
  assert.ok(
    module.calls.some(
      (call) => call.from === "example.touch()" && call.target.startsWith("example.Paths.<init>"),
    ),
  );
  // An `init { }` block is marked as one.
  assert.ok(
    module.declarations.some(
      (declaration) => declaration.owner === "example.Counted" && declaration.block === true,
    ),
  );
});

test("Property overrides, lambdas held by initializers, Koin definitions, and Ktor modules are reached", async (t) => {
  const sources = {
    "src/Provider.kt":
      "package example\ninterface Provider { val database: String }\nclass ProviderImpl : Provider { override val database = open() }\nfun use(provider: Provider) = provider.database\n",
    "src/Serializer.kt":
      "package example\nclass Codec : KSerializer<String> { override val descriptor = describe() }\n",
    "src/Condition.kt": "package example\nval condition = { check() }\nfun apply() = condition\n",
    "src/Koin.kt":
      "package example\n@Single class Service(clock: Clock) { init { clock.now() } }\n@Module class AppModule { @Single fun clock() = makeClock() }\n",
    "src/Main.kt":
      'package example\nfun Application.module() { install(Audit) { audit() } }\nfun open() = ""\nfun describe() = ""\nfun check() {}\nfun makeClock() = Clock()\nfun audit() {}\n',
  };
  const root = await sourceWorkspace(sources);
  const application = "io.ktor.server.application.Application";
  /**
   * A top-level function declared on one line of a source.
   */
  const fn = (name: string, file: string, line: number, extra: Partial<EvidenceDeclaration> = {}) =>
    ({
      id: `example.${name}()`,
      name,
      kind: "function",
      file,
      line,
      ...extra,
    }) as EvidenceDeclaration;
  const module = evidence(
    sources,
    [
      fn("use", "src/Provider.kt", 4),
      {
        id: "example.ProviderImpl.database.<init>",
        name: "database",
        kind: "initializer",
        owner: "example.ProviderImpl",
        property: "example.ProviderImpl.database",
        overriddenProperties: ["example.Provider.database"],
        file: "src/Provider.kt",
        line: 3,
      },
      {
        id: "example.Codec.descriptor.<init>",
        name: "descriptor",
        kind: "initializer",
        owner: "example.Codec",
        property: "example.Codec.descriptor",
        overriddenProperties: ["kotlinx.serialization.KSerializer.descriptor"],
        file: "src/Serializer.kt",
        line: 2,
      },
      {
        id: "example.condition.<init>",
        name: "condition",
        kind: "initializer",
        property: "example.condition",
        file: "src/Condition.kt",
        line: 2,
      },
      {
        id: "example.condition.<init>$lambda@1",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.condition.<init>",
        file: "src/Condition.kt",
        line: 2,
      },
      fn("apply", "src/Condition.kt", 3),
      fn("origins", "src/Condition.kt", 3),
      {
        id: "example.Kind.A.<init>()",
        name: "<init>",
        kind: "constructor",
        owner: "example.Kind.A",
        file: "src/Condition.kt",
        line: 2,
      },
      {
        id: "example.Service.<init>(example.Clock)",
        name: "<init>",
        kind: "constructor",
        owner: "example.Service",
        file: "src/Koin.kt",
        line: 2,
      },
      fn("AppModule.clock", "src/Koin.kt", 3, {
        id: "example.AppModule.clock()",
        name: "clock",
        owner: "example.AppModule",
        annotations: [{ type: "org.koin.core.annotation.Single", arguments: {} }],
      }),
      fn("module", "src/Main.kt", 2, { id: "example.module(^Application)", receiver: application }),
      {
        id: "example.module(^Application)$lambda@1",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.module(^Application)",
        call: 0,
        parameter: "configure",
        file: "src/Main.kt",
        line: 2,
      },
      fn("open", "src/Main.kt", 3),
      fn("describe", "src/Main.kt", 4),
      fn("check", "src/Main.kt", 5),
      fn("makeClock", "src/Main.kt", 6),
      fn("audit", "src/Main.kt", 7),
      {
        id: "org.koin.plugin.hints.componentscan_example(example.Service)",
        name: "componentscan_example",
        kind: "function",
        file: "src/Koin.kt",
      },
    ],
    [
      {
        from: "example.module(^Application)",
        target:
          "io.ktor.server.application.install(^io.ktor.server.application.Application,io.ktor.server.application.Plugin,kotlin.Function1)",
        name: "io.ktor.server.application.install",
        package: "io.ktor.server.application",
        kind: "call",
        external: true,
        arguments: [{ name: "plugin", kind: "Regular", type: "example.Audit" }],
        file: "src/Main.kt",
        line: 2,
      },
      {
        from: "example.module(^Application)$lambda@1",
        target: "example.audit()",
        name: "example.audit",
        kind: "call",
        file: "src/Main.kt",
        line: 2,
      },
      {
        from: "example.use()",
        target: "example.Provider.<get-database>()",
        name: "example.Provider.database",
        kind: "get",
        property: "example.Provider.database",
        file: "src/Provider.kt",
        line: 4,
      },
      {
        from: "example.ProviderImpl.database.<init>",
        target: "example.open()",
        name: "example.open",
        kind: "call",
        file: "src/Provider.kt",
        line: 3,
      },
      {
        from: "example.Codec.descriptor.<init>",
        target: "example.describe()",
        name: "example.describe",
        kind: "call",
        file: "src/Serializer.kt",
        line: 2,
      },
      {
        from: "example.condition.<init>$lambda@1",
        target: "example.check()",
        name: "example.check",
        kind: "call",
        file: "src/Condition.kt",
        line: 2,
      },
      {
        from: "example.apply()",
        target: "example.<get-condition>()",
        name: "example.condition",
        kind: "get",
        property: "example.condition",
        file: "src/Condition.kt",
        line: 3,
      },
      {
        from: "example.origins()",
        target: "example.ProviderImpl.<get-database>()",
        name: "example.ProviderImpl.database",
        kind: "reference",
        property: "example.ProviderImpl.database",
        file: "src/Condition.kt",
        line: 3,
      },
      {
        from: "example.Kind.A.<init>()",
        target: "example.check()",
        name: "example.check",
        kind: "call",
        file: "src/Condition.kt",
        line: 2,
      },
      {
        from: "example.Service.<init>(example.Clock)",
        target: "example.Clock.now()",
        name: "example.Clock.now",
        kind: "call",
        file: "src/Koin.kt",
        line: 2,
      },
      {
        from: "example.AppModule.clock()",
        target: "example.makeClock()",
        name: "example.makeClock",
        kind: "call",
        file: "src/Koin.kt",
        line: 3,
      },
      {
        from: "org.koin.plugin.hints.componentscan_example(example.Service)",
        target: "example.makeClock()",
        name: "example.makeClock",
        kind: "call",
        file: "src/Koin.kt",
      },
    ],
    [
      {
        id: "example.Provider",
        name: "Provider",
        kind: "INTERFACE",
        file: "src/Provider.kt",
        line: 2,
        supertypes: [],
        annotations: [],
        properties: [{ id: "example.Provider.database", name: "database", type: "kotlin.String" }],
      },
      {
        id: "example.ProviderImpl",
        name: "ProviderImpl",
        kind: "CLASS",
        file: "src/Provider.kt",
        line: 3,
        supertypes: ["example.Provider"],
        annotations: [],
        properties: [
          {
            id: "example.ProviderImpl.database",
            name: "database",
            type: "kotlin.String",
            overrides: ["example.Provider.database"],
          },
        ],
      },
      {
        id: "example.Kind.A",
        name: "A",
        kind: "ENUM_ENTRY",
        file: "src/Condition.kt",
        line: 2,
        supertypes: [],
        annotations: [],
      },
      {
        id: "example.Service",
        name: "Service",
        kind: "CLASS",
        file: "src/Koin.kt",
        line: 2,
        supertypes: [],
        annotations: [{ type: "org.koin.core.annotation.Single", arguments: {} }],
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }], [ktorRules, koinRules])],
    resolvers: [],
  });
  /**
   * The node of a recorded declaration.
   */
  const node = (id: string) =>
    snapshot.nodes.find((item) => item.properties?.kotlinSignature === id)!;
  /**
   * Labels of the nodes a node links to.
   */
  const targets = (from: string) =>
    snapshot.edges
      .filter((edge) => edge.from === from)
      .map(
        (edge) => snapshot.nodes.find((item) => item.id === edge.to)!.properties?.kotlinSignature,
      )
      .sort();
  // Reading an overridden property reads the override, and a library's property override is
  // marked as one the library reads.
  assert.ok(targets(node("example.use()").id).includes("example.ProviderImpl.database.<init>"));
  assert.equal(node("example.Codec.descriptor.<init>").properties?.libraryOverride, true);
  // An initializer whose lambda calls something is a node that reading the property reaches.
  assert.ok(targets(node("example.apply()").id).includes("example.condition.<init>"));
  assert.ok(targets(node("example.condition.<init>").id).includes("example.check()"));
  // Referring to a property reads it, and an enum entry's own class is constructed with the enum.
  assert.ok(targets(node("example.origins()").id).includes("example.ProviderImpl.database.<init>"));
  assert.equal(node("example.Kind.A.<init>()").properties?.runsWithConstruction, true);
  // Koin builds annotated classes and calls annotated providers.
  const koin = snapshot.nodes.find((item) => item.properties?.entrypoint === "koin-definitions")!;
  assert.deepEqual(targets(koin.id), [
    "example.AppModule.clock()",
    "example.Service.<init>(example.Clock)",
  ]);
  // A compiler plugin's hint without a source position is compiler-generated.
  assert.equal(
    node("org.koin.plugin.hints.componentscan_example(example.Service)").properties
      ?.compilerGenerated,
    true,
  );
  // The server runs its application modules, and installing a plugin runs its configuration.
  const entry = snapshot.nodes.find(
    (item) => item.properties?.entrypoint === "ktor-application-module",
  )!;
  assert.deepEqual(targets(entry.id), ["example.module(^Application)"]);
  assert.ok(
    targets(node("example.module(^Application)").id).includes(
      "example.module(^Application)$lambda@1",
    ),
  );
});

test("Reading a source class's property reaches the class, whichever module compiled it", async (t) => {
  const sources = {
    "src/Money.kt": "package example\ndata class Money(val amount: Int, val currency: String)\n",
    "src/Price.kt":
      'package example\nclass Price { val label: String = format() }\nfun format() = ""\n',
    "src/Use.kt":
      "package example\nfun total(money: Money) = money.amount\nfun pick(items: List<Money>) = items.map(Money::currency)\nfun show(price: Price) = price.label\nfun open(box: Box) = box.let(Box::content)\n",
  };
  const root = await sourceWorkspace(sources);
  /**
   * A top-level function declared on one line of a source.
   */
  const fn = (id: string, name: string, line: number, file = "src/Use.kt") =>
    ({ id, name, kind: "function", file, line }) as EvidenceDeclaration;
  /**
   * A read of a property that another module compiled.
   */
  const read = (
    from: string,
    owner: string,
    name: string,
    line: number,
    kind: "get" | "reference",
  ) => ({
    from,
    target: `${owner}.<get-${name}>()`,
    name: `${owner}.${name}`,
    owner,
    package: owner.slice(0, owner.lastIndexOf(".")),
    property: `${owner}.${name}`,
    kind,
    external: true,
    file: "src/Use.kt",
    line,
  });
  const module = evidence(
    sources,
    [
      fn("example.total(example.Money)", "total", 2),
      fn("example.pick(kotlin.collections.List)", "pick", 3),
      fn("example.show(example.Price)", "show", 4),
      fn("example.open(com.vendor.Box)", "open", 5),
      fn("example.format()", "format", 3, "src/Price.kt"),
      {
        id: "example.Price.label.<init>",
        name: "label",
        kind: "initializer",
        owner: "example.Price",
        property: "example.Price.label",
        file: "src/Price.kt",
        line: 2,
      },
    ],
    [
      read("example.total(example.Money)", "example.Money", "amount", 2, "get"),
      read("example.pick(kotlin.collections.List)", "example.Money", "currency", 3, "reference"),
      read("example.show(example.Price)", "example.Price", "label", 4, "get"),
      read("example.open(com.vendor.Box)", "com.vendor.Box", "content", 5, "reference"),
      {
        from: "example.Price.label.<init>",
        target: "example.format()",
        name: "example.format",
        kind: "call",
        file: "src/Price.kt",
        line: 2,
      },
    ],
    [
      {
        id: "example.Money",
        name: "Money",
        kind: "CLASS",
        supertypes: [],
        annotations: [],
        properties: [
          { id: "example.Money.amount", name: "amount", type: "kotlin.Int" },
          { id: "example.Money.currency", name: "currency", type: "kotlin.String" },
        ],
        file: "src/Money.kt",
        line: 2,
      },
      {
        id: "example.Price",
        name: "Price",
        kind: "CLASS",
        supertypes: [],
        annotations: [],
        properties: [{ id: "example.Price.label", name: "label", type: "kotlin.String" }],
        file: "src/Price.kt",
        line: 2,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }])],
    resolvers: [],
  });
  /**
   * The nodes a recorded declaration links to, by their recorded signature or label.
   */
  const targets = (from: string) => {
    const source = snapshot.nodes.find((item) => item.properties?.kotlinSignature === from)!;
    return snapshot.edges
      .filter((edge) => edge.from === source.id)
      .map((edge) => snapshot.nodes.find((item) => item.id === edge.to)!)
      .map((node) => ({
        target: node.properties?.kotlinSignature ?? node.label,
        file: node.file,
        kind: node.kind,
      }));
  };
  // Reading a property of a source class, or referring to it, reaches a compiler-generated node
  // for the property at the declaring class instead of a library boundary.
  assert.deepEqual(targets("example.total(example.Money)"), [
    { target: "example.Money.amount", file: "src/Money.kt", kind: "function" },
  ]);
  assert.deepEqual(targets("example.pick(kotlin.collections.List)"), [
    { target: "example.Money.currency", file: "src/Money.kt", kind: "function" },
  ]);
  const amount = snapshot.nodes.find(
    (item) => item.properties?.kotlinSignature === "example.Money.amount",
  )!;
  assert.equal(amount.properties?.compilerGenerated, true);
  assert.equal(amount.label, "Money.amount (get)");
  // A property whose initializer is a node is read through the initializer alone.
  assert.deepEqual(targets("example.show(example.Price)"), [
    { target: "example.Price.label.<init>", file: "src/Price.kt", kind: "function" },
  ]);
  // A property of a class outside the sources stays a library boundary.
  assert.deepEqual(targets("example.open(com.vendor.Box)"), [
    { target: "com.vendor::Box.content", file: "src/Use.kt", kind: "external" },
  ]);
});

test("graphql-kotlin field resolvers are reached through property types, subtypes, and supertypes", async (t) => {
  const sources = {
    "src/Schema.kt":
      'package example\nclass Queries : Query { fun connection() = Connection(); fun node(): Node = Item() }\nclass Connection(val edges: List<Edge>)\nclass Edge { fun favorite() = true }\ninterface Node\nclass Item : Node, Owner { fun name() = "" }\ninterface Owner { fun image() = "" }\n',
  };
  const root = await sourceWorkspace(sources);
  /**
   * A member function declared on one line of the source.
   */
  const member = (owner: string, name: string, line: number, returns: string) =>
    ({
      id: `example.${owner}.${name}()`,
      name,
      kind: "function",
      owner: `example.${owner}`,
      visibility: "public",
      returns,
      file: "src/Schema.kt",
      line,
    }) as EvidenceDeclaration;
  /**
   * A class declared on one line of the source.
   */
  const type = (name: string, line: number, extra: object = {}) => ({
    id: `example.${name}`,
    name,
    kind: "CLASS",
    file: "src/Schema.kt",
    line,
    supertypes: [] as string[],
    annotations: [],
    ...extra,
  });
  const module = evidence(
    sources,
    [
      member("Queries", "connection", 2, "example.Connection"),
      member("Queries", "node", 2, "example.Node"),
      member("Edge", "favorite", 4, "kotlin.Boolean"),
      member("Item", "name", 6, "kotlin.String"),
      member("Owner", "image", 7, "kotlin.String"),
      { ...member("Edge", "copy", 4, "example.Edge"), generated: true },
    ],
    [],
    [
      type("Queries", 2, { supertypes: ["com.expediagroup.graphql.server.operations.Query"] }),
      type("Connection", 3, {
        properties: [
          {
            id: "example.Connection.edges",
            name: "edges",
            type: "kotlin.collections.List<example.Edge>",
            visibility: "public",
          },
        ],
      }),
      type("Edge", 4),
      type("Node", 5, { kind: "INTERFACE" }),
      type("Item", 6, { supertypes: ["example.Node", "example.Owner"] }),
      type("Owner", 7, { kind: "INTERFACE" }),
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }], [graphqlKotlinRules])],
    resolvers: [],
  });
  /**
   * Labels of the functions an endpoint reaches.
   */
  const reached = (label: string) => {
    const endpoint = snapshot.nodes.find((node) => node.label === label)!;
    const found = trace(snapshot, endpoint.id, "down").nodes;
    return snapshot.nodes
      .filter((node) => node.kind === "function" && found.has(node.id))
      .map((node) => node.label)
      .sort();
  };
  assert.deepEqual(reached("QUERY connection"), ["Edge.favorite", "Queries.connection"]);
  // An interface's default method serves the types implementing it.
  assert.deepEqual(reached("QUERY node"), ["Item.name", "Owner.image", "Queries.node"]);
  // A resolver reaches the resolvers of the type it returns, so the endpoint links only its own.
  const connection = snapshot.nodes.find((node) => node.label === "Queries.connection")!;
  const favorite = snapshot.nodes.find((node) => node.label === "Edge.favorite")!;
  assert.ok(snapshot.edges.some((edge) => edge.from === connection.id && edge.to === favorite.id));
});

test("The compiler plugin records how calls use their values and the branches, loops, and catch blocks around them", async (t) => {
  let kotlinc: string;
  try {
    kotlinc = execFileSync("sh", ["-c", "command -v kotlinc"], { encoding: "utf8" }).trim();
  } catch {
    t.skip("kotlinc is not installed");
    return;
  }
  const jar = execFileSync("sh", ["addons/kotlin/plugin/build.sh"], { encoding: "utf8" })
    .trim()
    .split("\n")
    .at(-1)!;
  const root = await sourceWorkspace({
    "src/App.kt": `package example
interface Store { fun read(key: String): String?
 fun write(key: String) }
fun sync(store: Store, keys: List<String>, force: Boolean): String? {
 for (key in keys) store.write(key)
 keys.map { store.read(it) }
 if (force) store.write("then") else store.read("else")
 when (keys.size) { 0 -> store.write("case")
  else -> store.read("default") }
 keys.isEmpty() && store.read("and") == null
 val value = store.read("left") ?: store.read("elvis")
 try { store.read("try") } catch (e: Exception) { store.write("catch") }
 build { store.read("once") }
 Store::class
 return value
}
data class Entry(val key: String, val note: String?)
fun build(block: () -> Unit) = block()
fun first(store: Store) = store.read("returned")
fun checked(store: Store, key: String?, allowed: Boolean): String? {
 if (!allowed) return null
 val present = key ?: return null
 require(present.isNotEmpty())
 present.toIntOrNull()?.let { return it.toString() }
 if (present == "x") store.write("branch") else store.write("both")
 return store.read("checked")
}
`,
  });
  const output = join(root, "evidence");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  execFileSync(
    kotlinc,
    [
      join(root, "src/App.kt"),
      `-Xplugin=${jar}`,
      "-P",
      `plugin:flower:output=${output}`,
      "-P",
      `plugin:flower:root=${root}`,
      "-d",
      join(root, "classes"),
    ],
    { stdio: "pipe" },
  );
  const module = JSON.parse(await readFile(join(output, "main.json"), "utf8")) as ModuleEvidence;
  /**
   * The store call passing a constant key.
   */
  const store = (key: string) =>
    module.calls.find(
      (call) =>
        call.name.startsWith("example.Store.") &&
        call.arguments?.some((argument) => argument.name === "key" && argument.value === key),
    )!;
  /**
   * The guards around a call, innermost last.
   */
  const branches = (call: EvidenceCall) => (call.conditions ?? []).map((item) => item.branch);
  // A `for` loop's body runs for each element.
  const loop = module.calls.find(
    (call) => call.name === "example.Store.write" && call.arguments?.some((a) => a.parameter),
  )!;
  assert.deepEqual(branches(loop), ["loop"]);
  assert.equal(loop.completion, "discarded");
  assert.equal(loop.conditions?.[0].expression, "for (key in keys) store.write(key)");
  assert.deepEqual(branches(store("then")), ["then"]);
  assert.equal(store("then").conditions?.[0].expression, "force");
  assert.deepEqual(branches(store("else")), ["else"]);
  assert.deepEqual(branches(store("case")), ["case"]);
  assert.deepEqual(branches(store("default")), ["default"]);
  assert.deepEqual(branches(store("and")), ["short-circuit-&&"]);
  assert.equal(store("and").conditions?.[0].expression, "keys.isEmpty()");
  assert.deepEqual(branches(store("elvis")), ["short-circuit-?:"]);
  assert.deepEqual(branches(store("left")), []);
  assert.equal(store("left").completion, "captured");
  assert.deepEqual(branches(store("try")), []);
  assert.deepEqual(branches(store("catch")), ["catch"]);
  assert.equal(store("returned").completion, "returned");
  // Statements after an early exit run only when the block was not left.
  assert.deepEqual(
    store("checked").conditions?.map((item) => [item.branch, item.expression]),
    [
      ["after-exit", "!allowed"],
      ["after-exit", "key"],
      ["after-exit", "present.isNotEmpty()"],
      ["after-exit", "present.toIntOrNull()"],
    ],
  );
  // An `if` whose branches both continue does not guard what follows.
  assert.deepEqual(branches(store("both")), [
    "after-exit",
    "after-exit",
    "after-exit",
    "after-exit",
    "else",
  ]);
  // A lambda that `map` runs for each element is passed under a loop; one run once is not.
  const each = module.calls.find(
    (call) =>
      call.name === "example.Store.read" &&
      call.arguments?.some((argument) => argument.name === "key" && !("value" in argument)),
  )!;
  const mapped = module.declarations.find((declaration) => declaration.id === each.from)!;
  assert.equal(mapped.kind, "lambda");
  assert.deepEqual(
    mapped.conditions?.map((item) => [item.branch, item.expression]),
    [["loop", "keys.map { store.read(it) }"]],
  );
  assert.equal(each.completion, "returned");
  // A class literal names its class.
  const literal = module.calls.find((call) => call.kind === "class")!;
  assert.equal(literal.target, "example.Store");
  const once = module.declarations.find((declaration) => declaration.id === store("once").from)!;
  assert.equal(once.conditions, undefined);
  // Members the compiler writes, such as a data class's `equals`, branch at the class's own span,
  // so their calls record no guards.
  const generated = new Set(
    module.declarations
      .filter((declaration) => declaration.generated)
      .map((declaration) => declaration.id),
  );
  assert.ok(module.calls.some((call) => generated.has(call.from)));
  assert.ok(
    module.calls.every((call) => !generated.has(call.from) || call.conditions === undefined),
  );
});

test("Calls inside lambdas carry the guards of the lambdas their owner's node holds", async (t) => {
  const sources = {
    "src/Main.kt":
      "package example\ninterface Store { fun read(key: String): String? }\nfun all(store: Store, keys: List<String>) = keys.map { if (it.isNotEmpty()) store.read(it) else null }\n",
  };
  const root = await sourceWorkspace(sources);
  const span = { file: "src/Main.kt", line: 3, endLine: 3 };
  const module = evidence(
    sources,
    [
      {
        id: "example.Store.read(kotlin.String)",
        name: "read",
        kind: "function",
        owner: "example.Store",
        abstract: true,
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "example.all(example.Store,kotlin.collections.List)",
        name: "all",
        kind: "function",
        file: "src/Main.kt",
        line: 3,
      },
      {
        id: "example.all(example.Store,kotlin.collections.List)$lambda@80",
        name: "<anonymous>",
        kind: "lambda",
        parent: "example.all(example.Store,kotlin.collections.List)",
        call: 0,
        parameter: "transform",
        conditions: [
          { ...span, column: 47, endColumn: 112, branch: "loop", expression: "keys.map { … }" },
        ],
        file: "src/Main.kt",
        line: 3,
        column: 56,
      },
    ],
    [
      {
        from: "example.all(example.Store,kotlin.collections.List)",
        target: "kotlin.collections.map(^kotlin.collections.Iterable,kotlin.Function1)",
        name: "kotlin.collections.map",
        package: "kotlin.collections",
        kind: "call",
        external: true,
        completion: "returned",
        file: "src/Main.kt",
        line: 3,
        column: 47,
      },
      {
        from: "example.all(example.Store,kotlin.collections.List)$lambda@80",
        target: "example.Store.read(kotlin.String)",
        name: "example.Store.read",
        owner: "example.Store",
        package: "example",
        kind: "call",
        completion: "returned",
        conditions: [
          { ...span, column: 62, endColumn: 78, branch: "then", expression: "it.isNotEmpty()" },
        ],
        file: "src/Main.kt",
        line: 3,
        column: 80,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }])],
    resolvers: [],
  });
  const read = snapshot.nodes.find((node) => node.label === "Store.read")!;
  const edge = snapshot.edges.find((item) => item.to === read.id)!;
  assert.equal(edge.from, snapshot.nodes.find((node) => node.label === "all")!.id);
  assert.equal(edge.invocation?.completion, "returned");
  assert.deepEqual(
    edge.invocation?.conditions.map((item) => item.branch),
    ["loop", "then"],
  );
});

test("Library contracts limited to client classes leave request models, builders, and factories as library calls", async (t) => {
  const sources = {
    "src/Storage.kt":
      'package example\nfun upload(client: StorageClient) { client.putObject(PutRequest.builder().key("k").build()) }\n',
  };
  const root = await sourceWorkspace(sources);
  const sdk = "com.example.sdk.services.storage";
  const receiver = [{ name: "<this>", kind: "DispatchReceiver", type: "?" }];
  /**
   * A call into the SDK at a column of the source line.
   */
  const call = (owner: string, member: string, column: number, instance: boolean) => ({
    from: "example.upload(StorageClient)",
    target: `${owner}.${member}()`,
    name: `${owner}.${member}`,
    owner,
    package: owner.slice(0, owner.lastIndexOf(".")),
    kind: "call" as const,
    external: true,
    arguments: instance ? receiver : [],
    file: "src/Storage.kt",
    line: 2,
    column,
  });
  const module = evidence(
    sources,
    [
      {
        id: "example.upload(StorageClient)",
        name: "upload",
        kind: "function",
        file: "src/Storage.kt",
        line: 2,
      },
    ],
    [
      call(`${sdk}.StorageClient`, "putObject", 37, true),
      call(`${sdk}.model.PutRequest`, "builder", 58, false),
      call(`${sdk}.model.PutRequest.Builder`, "key", 68, true),
      call(`${sdk}.model.PutRequest.Builder`, "build", 77, true),
      call(`${sdk}.StorageClient`, "builder", 80, false),
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter(
        [{ root: ".", directory }],
        [
          (c) =>
            libraryContractRules(c, [
              {
                package: "com.example.sdk.services.{name}",
                label: "SDK {name}",
                clients: ["*Client"],
              },
            ]),
        ],
      ),
    ],
    resolvers: [],
  });
  const storage = snapshot.nodes.find((node) => node.label === "SDK storage")!;
  assert.deepEqual(
    snapshot.edges.filter((edge) => edge.to === storage.id).map((edge) => edge.kind),
    ["putObject"],
  );
  assert.ok(snapshot.nodes.some((node) => node.runtime === "library"));
});

test("A library contract over analyzed sources is reported, and members kept for tests are not unreferenced", async (t) => {
  const sources = {
    "src/Llm.kt": "package example.llm\nclass LlmClient { fun ask() = 1 }\n",
    "src/Main.kt":
      "package example\nfun run(client: example.llm.LlmClient) = client.ask()\n@VisibleForTesting fun inspect() = 1\nfun unused() = 1\n",
  };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    sources,
    [
      {
        id: "example.llm.LlmClient.ask()",
        name: "ask",
        kind: "function",
        owner: "example.llm.LlmClient",
        file: "src/Llm.kt",
        line: 2,
      },
      {
        id: "example.run(example.llm.LlmClient)",
        name: "run",
        kind: "function",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "example.inspect()",
        name: "inspect",
        kind: "function",
        annotations: [{ type: "androidx.annotation.VisibleForTesting", arguments: {} }],
        file: "src/Main.kt",
        line: 3,
      },
      { id: "example.unused()", name: "unused", kind: "function", file: "src/Main.kt", line: 4 },
    ],
    [
      {
        from: "example.run(example.llm.LlmClient)",
        target: "example.llm.LlmClient.ask()",
        name: "example.llm.LlmClient.ask",
        owner: "example.llm.LlmClient",
        package: "example.llm",
        kind: "call",
        external: true,
        arguments: [{ name: "<this>", kind: "DispatchReceiver", type: "example.llm.LlmClient" }],
        file: "src/Main.kt",
        line: 2,
        column: 50,
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter(
        [{ root: ".", directory }],
        [(c) => libraryContractRules(c, [{ package: "example.llm", label: "LLM" }])],
      ),
    ],
    resolvers: [],
  });
  assert.deepEqual(
    snapshot.diagnostics
      .filter((item) => item.code === "LIBRARY_CONTRACT_COVERS_SOURCES")
      .map((item) => item.file),
    ["src/Main.kt"],
  );
  const unreferenced = reachability(snapshot).functions.unreferenced.map((node) => node.label);
  assert.ok(unreferenced.includes("unused"));
  assert.ok(!unreferenced.includes("inspect"));
});

test("Constructing a class reaches its init blocks and the methods a library calls on it", async (t) => {
  const sources = {
    "src/Main.kt":
      'package example\nclass Provider { val client: String\n init { client = connect() } }\nfun connect() = "c"\nclass Checker : Library.Callback { override fun check() = connect() }\nfun main() { Provider(); Library.register(Checker()) }\n',
  };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    sources,
    [
      {
        id: "example.Provider.<init>()",
        name: "<init>",
        kind: "constructor",
        owner: "example.Provider",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "example.Provider.<init>@40",
        name: "init",
        kind: "initializer",
        owner: "example.Provider",
        block: true,
        file: "src/Main.kt",
        line: 3,
      },
      { id: "example.connect()", name: "connect", kind: "function", file: "src/Main.kt", line: 4 },
      {
        id: "example.Checker.<init>()",
        name: "<init>",
        kind: "constructor",
        owner: "example.Checker",
        file: "src/Main.kt",
        line: 5,
      },
      {
        id: "example.Checker.check()",
        name: "check",
        kind: "function",
        owner: "example.Checker",
        overrides: ["vendor.Library.Callback.check()"],
        file: "src/Main.kt",
        line: 5,
        column: 53,
      },
      {
        id: "example.Checker.toString()",
        name: "toString",
        kind: "function",
        owner: "example.Checker",
        overrides: ["kotlin.Any.toString()"],
        file: "src/Main.kt",
        line: 5,
        column: 70,
      },
      { id: "example.main()", name: "main", kind: "function", file: "src/Main.kt", line: 6 },
    ],
    [
      {
        from: "example.Provider.<init>@40",
        target: "example.connect()",
        name: "example.connect",
        package: "example",
        kind: "call",
        file: "src/Main.kt",
        line: 3,
        column: 19,
      },
      {
        from: "example.Checker.check()",
        target: "example.connect()",
        name: "example.connect",
        package: "example",
        kind: "call",
        file: "src/Main.kt",
        line: 5,
        column: 74,
      },
      {
        from: "example.main()",
        target: "example.Provider.<init>()",
        name: "example.Provider.<init>",
        owner: "example.Provider",
        package: "example",
        kind: "constructor",
        file: "src/Main.kt",
        line: 6,
        column: 14,
      },
      {
        from: "example.main()",
        target: "example.Checker.<init>()",
        name: "example.Checker.<init>",
        owner: "example.Checker",
        package: "example",
        kind: "constructor",
        file: "src/Main.kt",
        line: 6,
        column: 42,
      },
    ],
    [
      {
        id: "example.Provider",
        name: "Provider",
        kind: "CLASS",
        file: "src/Main.kt",
        line: 2,
        supertypes: ["kotlin.Any"],
        annotations: [],
      },
      {
        id: "example.Checker",
        name: "Checker",
        kind: "CLASS",
        file: "src/Main.kt",
        line: 5,
        supertypes: ["vendor.Library.Callback"],
        annotations: [],
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }])],
    resolvers: [],
  });
  const main = snapshot.nodes.find((node) => node.label === "main")!;
  const reached = trace(snapshot, main.id, "down").nodes;
  const labels = snapshot.nodes.filter((node) => reached.has(node.id)).map((node) => node.label);
  // The constructor calls nothing itself, but runs the `init` block that connects.
  assert.ok(labels.includes("Provider.init"));
  assert.ok(labels.includes("Checker.check"));
  assert.ok(!labels.includes("Checker.toString"));
  assert.equal(
    snapshot.edges.find(
      (edge) => edge.to === snapshot.nodes.find((node) => node.label === "Checker.check")!.id,
    )?.evidence,
    "kotlin-library-callback",
  );
});

test("A library call naming a serializable class as a type argument reaches its generated serializer", async (t) => {
  const sources = {
    "src/Main.kt":
      "package example\n@Serializable data class Request(val name: String) { init { require(name.isNotBlank()) } }\nfun handle(call: Call) { call.receive<Request>() }\n",
  };
  const root = await sourceWorkspace(sources);
  const serializer = "example.Request.$serializer";
  const module = evidence(
    sources,
    [
      {
        id: "example.Request.<init>(kotlin.String)",
        name: "<init>",
        kind: "constructor",
        owner: "example.Request",
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: "example.Request.<init>@60",
        name: "init",
        kind: "initializer",
        owner: "example.Request",
        block: true,
        file: "src/Main.kt",
        line: 2,
        column: 50,
      },
      {
        id: `${serializer}.<init>()`,
        name: "<init>",
        kind: "constructor",
        owner: serializer,
        generated: true,
        file: "src/Main.kt",
        line: 2,
      },
      {
        id: `${serializer}.deserialize(kotlinx.serialization.encoding.Decoder)`,
        name: "deserialize",
        kind: "function",
        owner: serializer,
        generated: true,
        overrides: [
          "kotlinx.serialization.DeserializationStrategy.deserialize(kotlinx.serialization.encoding.Decoder)",
        ],
        file: "src/Main.kt",
        line: 2,
        column: 2,
      },
      {
        id: "example.Request.Companion.serializer()",
        name: "serializer",
        kind: "function",
        owner: "example.Request.Companion",
        generated: true,
        file: "src/Main.kt",
        line: 2,
        column: 3,
      },
      {
        id: "example.handle(Call)",
        name: "handle",
        kind: "function",
        file: "src/Main.kt",
        line: 3,
      },
    ],
    [
      {
        from: "example.Request.<init>@60",
        target: "kotlin.require(kotlin.Boolean)",
        name: "kotlin.require",
        package: "kotlin",
        kind: "call",
        external: true,
        file: "src/Main.kt",
        line: 2,
        column: 57,
      },
      {
        from: `${serializer}.deserialize(kotlinx.serialization.encoding.Decoder)`,
        target: "example.Request.<init>(kotlin.String)",
        name: "example.Request.<init>",
        owner: "example.Request",
        package: "example",
        kind: "constructor",
        file: "src/Main.kt",
        line: 2,
        column: 2,
      },
      {
        from: "example.handle(Call)",
        target: "io.ktor.server.request.receive(^Call)",
        name: "io.ktor.server.request.receive",
        package: "io.ktor.server.request",
        kind: "call",
        external: true,
        typeArguments: ["example.Request"],
        file: "src/Main.kt",
        line: 3,
        column: 31,
      },
      {
        from: "example.handle(Call)",
        target: "kotlin.collections.emptyList()",
        name: "kotlin.collections.emptyList",
        package: "kotlin.collections",
        kind: "call",
        external: true,
        typeArguments: ["example.Request"],
        file: "src/Main.kt",
        line: 3,
        column: 50,
      },
    ],
    [
      {
        id: "example.Request",
        name: "Request",
        kind: "CLASS",
        file: "src/Main.kt",
        line: 2,
        supertypes: ["kotlin.Any"],
        annotations: [],
      },
      {
        id: serializer,
        name: "$serializer",
        kind: "OBJECT",
        file: "src/Main.kt",
        line: 2,
        supertypes: ["kotlinx.serialization.internal.GeneratedSerializer"],
        annotations: [],
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }], [serializationRules])],
    resolvers: [],
  });
  const handle = snapshot.nodes.find((node) => node.label === "handle")!;
  const reached = trace(snapshot, handle.id, "down").nodes;
  const labels = snapshot.nodes.filter((node) => reached.has(node.id)).map((node) => node.label);
  assert.ok(labels.some((label) => label.endsWith("deserialize")));
  assert.ok(labels.includes("Request.init"));
  assert.ok(labels.some((label) => label.endsWith("serializer")));
  // The standard library does not serialize the values it builds.
  assert.deepEqual(
    [
      ...new Set(
        snapshot.edges
          .filter((edge) => edge.evidence === "kotlinx-serializer")
          .map((edge) => edge.column),
      ),
    ],
    [31],
  );
});

test("Ktor client requests supply their query parameters, body members, and path segments to contract checks", async (t) => {
  const kotlin = {
    "src/Order.kt":
      "package example\nsuspend fun order(api: OrdersApi, shop: String, body: OrderBody) = api.createOrder(shop, body)\n",
  };
  const root = await sourceWorkspace({
    ...Object.fromEntries(Object.entries(kotlin).map(([path, text]) => [`client/${path}`, text])),
    "api/openapi.yaml": [
      "openapi: 3.1.0",
      "info: { title: orders, version: '1' }",
      "paths:",
      "  /shops/{shop_code}/orders:",
      "    post:",
      "      operationId: createOrder",
      "      parameters:",
      "        - { name: shop_code, in: path, required: true, schema: { type: string } }",
      "        - { name: dry, in: query, schema: { type: boolean } }",
      "        - { name: lang, in: query, required: true, schema: { type: string } }",
      "        - { name: X-App, in: header, required: true, schema: { type: string } }",
      "      requestBody:",
      "        required: true",
      "        content:",
      "          application/json:",
      "            schema:",
      "              type: object",
      "              required: [order_no, amount]",
      "              properties:",
      "                order_no: { type: string }",
      "                amount: { type: integer }",
      "                items:",
      "                  type: array",
      "                  items: { type: object, properties: { code: { type: string } } }",
      "                note: { type: object }",
      "                choice:",
      "                  type: object",
      "                  required: [value]",
      "                  properties: { value: { type: string } }",
      "",
    ].join("\n"),
  });
  const request = "io.ktor.client.request";
  const api = "example.OrdersApi.createOrder(kotlin.String,example.OrderBody)";
  const builder = `${api}$lambda@90`;
  const generated = "build/generated/OrdersApi.kt";
  const module = evidence(
    kotlin,
    [
      {
        id: "example.order(OrdersApi,kotlin.String,OrderBody)",
        name: "order",
        kind: "function",
        file: "src/Order.kt",
        line: 2,
      },
      {
        id: api,
        name: "createOrder",
        kind: "function",
        owner: "example.OrdersApi",
        file: generated,
        line: 5,
      },
      {
        id: builder,
        name: "<anonymous>",
        kind: "lambda",
        parent: api,
        call: 1,
        parameter: "block",
        file: generated,
        line: 6,
      },
    ],
    [
      {
        from: "example.order(OrdersApi,kotlin.String,OrderBody)",
        target: api,
        name: "example.OrdersApi.createOrder",
        owner: "example.OrdersApi",
        package: "example",
        kind: "call",
        targetFile: generated,
        arguments: [
          { name: "shopCode", kind: "Regular", type: "kotlin.String", parameter: "shop" },
        ],
        file: "src/Order.kt",
        line: 2,
        column: 70,
      },
      {
        from: api,
        target: `${request}.post(HttpClient,kotlin.String,Function1)`,
        name: `${request}.post`,
        package: request,
        kind: "call",
        external: true,
        arguments: [
          {
            name: "urlString",
            kind: "Regular",
            type: "kotlin.String",
            template: [
              { dynamic: true },
              { text: "/shops/" },
              { parameter: "shopCode" },
              { text: "/orders" },
            ],
          },
          { name: "block", kind: "Regular", type: "kotlin.Function1", lambda: true },
        ],
        file: generated,
        line: 6,
        column: 5,
      },
      {
        from: builder,
        target: `${request}.parameter(^HttpRequestBuilder,kotlin.String,kotlin.Any)`,
        name: `${request}.parameter`,
        package: request,
        kind: "call",
        external: true,
        arguments: [{ name: "key", kind: "Regular", type: "kotlin.String", value: "dry" }],
        file: generated,
        line: 7,
        column: 7,
      },
      {
        from: builder,
        target: `${request}.setBody(^HttpRequestBuilder,T)`,
        name: `${request}.setBody`,
        package: request,
        kind: "call",
        external: true,
        typeArguments: ["example.OrderBody"],
        file: generated,
        line: 8,
        column: 7,
      },
    ],
    [
      {
        id: "example.OrderBody",
        name: "OrderBody",
        kind: "CLASS",
        file: generated,
        line: 20,
        supertypes: ["kotlin.Any"],
        annotations: [],
        properties: [
          {
            id: "example.OrderBody.orderNo",
            name: "orderNo",
            type: "kotlin.String",
            annotations: [
              { type: "kotlinx.serialization.SerialName", arguments: { value: "order_no" } },
            ],
          },
          {
            id: "example.OrderBody.items",
            name: "items",
            type: "kotlin.collections.List<example.OrderItem>?",
          },
          {
            id: "example.OrderBody.note",
            name: "note",
            type: "kotlinx.serialization.json.JsonObject?",
          },
          // A sealed type has no generated serializer of its own; each variant has one.
          { id: "example.OrderBody.choice", name: "choice", type: "example.Choice" },
        ],
      },
      {
        id: "example.OrderBody.$serializer",
        name: "$serializer",
        kind: "OBJECT",
        file: generated,
        line: 21,
        supertypes: [],
        annotations: [],
      },
      {
        id: "example.OrderItem",
        name: "OrderItem",
        kind: "CLASS",
        file: generated,
        line: 22,
        supertypes: ["kotlin.Any"],
        annotations: [],
        properties: [{ id: "example.OrderItem.code", name: "code", type: "kotlin.String" }],
      },
      {
        id: "example.OrderItem.$serializer",
        name: "$serializer",
        kind: "OBJECT",
        file: generated,
        line: 23,
        supertypes: [],
        annotations: [],
      },
      {
        id: "example.Choice",
        name: "Choice",
        kind: "INTERFACE",
        file: generated,
        line: 24,
        supertypes: [],
        annotations: [],
      },
      {
        id: "example.Choice.Fixed",
        name: "Fixed",
        kind: "CLASS",
        file: generated,
        line: 25,
        supertypes: ["example.Choice"],
        annotations: [],
        properties: [{ id: "example.Choice.Fixed.value", name: "value", type: "kotlin.String" }],
      },
      {
        id: "example.Choice.Fixed.$serializer",
        name: "$serializer",
        kind: "OBJECT",
        file: generated,
        line: 26,
        supertypes: [],
        annotations: [],
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [
      createKotlinAdapter([{ root: "client", directory }], [ktorClientRules]),
      openapiAdapter,
    ],
    config: {
      services: [
        { root: "client", name: "client" },
        { root: "api", name: "orders" },
      ],
    },
    resolvers: [httpResolver],
  });
  const endpoint = contractCoverage(snapshot).endpoints.find((item) =>
    item.label.includes("/orders"),
  )!;
  assert.equal(endpoint.callers, 1);
  assert.equal(endpoint.requestsWithoutInputEvidence, 0);
  /**
   * Inputs as `location:name`, sorted.
   */
  const names = (inputs: ProtocolInput[]) =>
    inputs.map((input) => `${input.location}:${input.name}`).sort();
  // The required query parameter and body member the client never sends.
  assert.deepEqual(names(endpoint.unusedInputs), ["body:amount", "query:lang"]);
  // Client plugins may add headers to every request, so a header is not known to be missing.
  assert.deepEqual(names(endpoint.uncertainInputs), ["header:X-App"]);
  assert.deepEqual(endpoint.undeclaredInputs, []);
});

test("A class a container builds reaches the functions a library calls on it", async (t) => {
  const sources = {
    "src/Hook.kt":
      'package example\n@Single class Hook : Library.Callback { override fun check() = connect() }\nfun connect() = "c"\n',
  };
  const root = await sourceWorkspace(sources);
  const module = evidence(
    sources,
    [
      {
        id: "example.Hook.<init>()",
        name: "<init>",
        kind: "constructor",
        owner: "example.Hook",
        file: "src/Hook.kt",
        line: 2,
      },
      {
        id: "example.Hook.check()",
        name: "check",
        kind: "function",
        owner: "example.Hook",
        overrides: ["vendor.Library.Callback.check()"],
        file: "src/Hook.kt",
        line: 2,
        column: 42,
      },
      { id: "example.connect()", name: "connect", kind: "function", file: "src/Hook.kt", line: 3 },
    ],
    [
      {
        from: "example.Hook.check()",
        target: "example.connect()",
        name: "example.connect",
        package: "example",
        kind: "call",
        file: "src/Hook.kt",
        line: 2,
        column: 63,
      },
    ],
    [
      {
        id: "example.Hook",
        name: "Hook",
        kind: "CLASS",
        file: "src/Hook.kt",
        line: 2,
        supertypes: ["vendor.Library.Callback"],
        annotations: [{ type: "org.koin.core.annotation.Single", arguments: {} }],
      },
    ],
  );
  const directory = await writeEvidence(root, module);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, {
    adapters: [createKotlinAdapter([{ root: ".", directory }], [koinRules])],
    resolvers: [],
  });
  const entry = snapshot.nodes.find((node) => node.label === "Koin definitions")!;
  const reached = trace(snapshot, entry.id, "down").nodes;
  // The constructor calls nothing, but Koin builds the class, and the library calls `check`.
  assert.ok(snapshot.nodes.some((node) => node.label === "Hook.check" && reached.has(node.id)));
  assert.ok(snapshot.nodes.some((node) => node.label === "connect" && reached.has(node.id)));
});
