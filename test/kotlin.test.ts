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
import { httpResolver } from "../addons/http/src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import {
  createKotlinAdapter,
  libraryContractRules,
  type EvidenceCall,
  type EvidenceDeclaration,
  type ModuleEvidence,
} from "../addons/kotlin/src/index.ts";
import { ktorRules } from "../addons/ktor/src/index.ts";
import { sqldelightRules } from "../addons/sqldelight/src/index.ts";
import { komapperRules } from "../addons/komapper/src/index.ts";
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

test("The compiler plugin records resolved calls, lambdas, and constant arguments", async (t) => {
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
      'package example\nobject Paths { const val id = "id" }\ninterface Store { fun read(key: String): String }\nclass MemoryStore : Store { override fun read(key: String) = key }\nfun String.scope(path: String, build: String.() -> Unit) { build() }\nfun run(store: Store) { "root".scope("/items/{${Paths.id}}") { store.read(this) } }\n',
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
  assert.equal(module.files[0].path, "src/App.kt");
});
