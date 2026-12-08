import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sourceWorkspace } from "./helpers.ts";
import { analyze } from "../src/analyze.ts";
import { trace } from "../src/graph.ts";
import { reach, reachability } from "../src/reachability.ts";
import type { BoundaryRequest } from "../src/analysis-types.ts";
import {
  createDartAdapter,
  type DartCall,
  type DartClass,
  type DartConstant,
  type DartDeclaration,
  type DartEvidence,
  libraryContractRules,
} from "../addons/dart/src/index.ts";
import { gqlRules } from "../addons/gql/src/index.ts";
import { autoRouteRules } from "../addons/auto-route/src/index.ts";
import { dartHttpRules } from "../addons/dart-http/src/index.ts";
import { httpResolver } from "../addons/http/src/index.ts";
import { graphqlResolver } from "../addons/graphql/src/index.ts";
import {
  createKotlinAdapter,
  type EvidenceCall,
  type EvidenceDeclaration,
  type ModuleEvidence,
} from "../addons/kotlin/src/index.ts";
import { graphqlKotlinRules } from "../addons/graphql-kotlin/src/index.ts";

/**
 * Build Dart evidence for synthetic sources, filling digests from the source text.
 */
function evidence(
  sources: Record<string, string>,
  declarations: DartDeclaration[],
  calls: Omit<DartCall, "id">[],
  classes: DartClass[] = [],
): DartEvidence {
  return {
    schema: "flower-dart/1",
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      sha256: createHash("sha256").update(text).digest("hex"),
      library: `package:app/${path.replace(/^lib\//, "")}`,
    })),
    classes,
    declarations,
    calls: calls.map((call, id) => ({ id, ...call })),
  };
}

/**
 * Write evidence to a directory beside the workspace and return its path.
 */
async function writeEvidence(root: string, name: string, content: unknown): Promise<string> {
  const directory = `${root}-evidence`;
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  await writeFile(path, JSON.stringify(content));
  return path;
}

/**
 * A constant gql AST object of a class with the given fields.
 */
function ast(type: string, fields: Record<string, DartConstant>): DartConstant {
  return { type: `package:gql/src/ast/ast.dart#${type}`, fields };
}

/**
 * A constant `NameNode`.
 */
const named = (value: string) => ast("NameNode", { value });

test("Dart evidence becomes functions, resolved calls, override dispatch, framework callbacks, and library boundaries", async (t) => {
  const sources = {
    "lib/main.dart":
      "void main() { runApp(const HomePage()); }\nfinal greeting = format('hi');\nString format(String text) => text;\n",
    "lib/home.dart":
      "class HomePage extends StatelessWidget { const HomePage(); @override Widget build(BuildContext context) { return Text(greeting); } }\nabstract class Store { String read(); }\nclass MemoryStore implements Store { @override String read() => ''; }\n",
  };
  const root = await sourceWorkspace(sources);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const library = "package:app";
  const declarations: DartDeclaration[] = [
    {
      id: `${library}/main.dart#main`,
      name: "main",
      kind: "function",
      file: "lib/main.dart",
      line: 1,
    },
    {
      id: `init:${library}/main.dart.greeting`,
      name: "greeting",
      kind: "initializer",
      property: `get:${library}/main.dart.greeting`,
      static: true,
      file: "lib/main.dart",
      line: 2,
    },
    {
      id: `${library}/main.dart#format`,
      name: "format",
      kind: "function",
      file: "lib/main.dart",
      line: 3,
    },
    {
      id: `new:${library}/home.dart#HomePage.`,
      name: "",
      kind: "constructor",
      owner: `${library}/home.dart#HomePage`,
      file: "lib/home.dart",
      line: 1,
    },
    {
      id: `${library}/home.dart#HomePage.build`,
      name: "build",
      kind: "method",
      owner: `${library}/home.dart#HomePage`,
      overrides: ["package:flutter/src/widgets/framework.dart#StatelessWidget.build"],
      file: "lib/home.dart",
      line: 1,
    },
    {
      id: `${library}/home.dart#Store.read`,
      name: "read",
      kind: "method",
      owner: `${library}/home.dart#Store`,
      abstract: true,
      file: "lib/home.dart",
      line: 2,
    },
    {
      id: `${library}/home.dart#MemoryStore.read`,
      name: "read",
      kind: "method",
      owner: `${library}/home.dart#MemoryStore`,
      overrides: [`${library}/home.dart#Store.read`],
      file: "lib/home.dart",
      line: 3,
    },
  ];
  const calls: Omit<DartCall, "id">[] = [
    {
      from: `${library}/main.dart#main`,
      target: "package:flutter/src/widgets/binding.dart#runApp",
      name: "runApp",
      library: "package:flutter/src/widgets/binding.dart",
      kind: "call",
      external: true,
      file: "lib/main.dart",
      line: 1,
    },
    {
      from: `${library}/main.dart#main`,
      target: `new:${library}/home.dart#HomePage.`,
      name: "",
      owner: `${library}/home.dart#HomePage`,
      library: `${library}/home.dart`,
      kind: "constructor",
      file: "lib/main.dart",
      line: 1,
    },
    {
      from: `init:${library}/main.dart.greeting`,
      target: `${library}/main.dart#format`,
      name: "format",
      library: `${library}/main.dart`,
      kind: "call",
      file: "lib/main.dart",
      line: 2,
    },
    {
      from: `${library}/home.dart#HomePage.build`,
      target: `get:${library}/main.dart.greeting`,
      name: "greeting",
      library: `${library}/main.dart`,
      kind: "get",
      file: "lib/home.dart",
      line: 1,
    },
    {
      from: `${library}/home.dart#HomePage.build`,
      target: "dart:core#String.toUpperCase",
      name: "toUpperCase",
      owner: "dart:core#String",
      library: "dart:core",
      kind: "call",
      external: true,
      file: "lib/home.dart",
      line: 1,
    },
  ];
  const classes: DartClass[] = [
    {
      id: `${library}/home.dart#HomePage`,
      name: "HomePage",
      kind: "class",
      supertypes: ["package:flutter/src/widgets/framework.dart#StatelessWidget"],
      annotations: [],
      file: "lib/home.dart",
      line: 1,
    },
  ];
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(sources, declarations, calls, classes),
  );
  const snapshot = await analyze(root, {
    adapters: [createDartAdapter([{ root: ".", path }])],
  });
  /**
   * Labels of the nodes an edge with the given evidence connects.
   */
  const edges = (kind: string) =>
    snapshot.edges
      .filter((edge) => edge.evidence === kind)
      .map(
        (edge) =>
          `${snapshot.nodes.find((node) => node.id === edge.from)!.label} -> ${snapshot.nodes.find((node) => node.id === edge.to)!.label}`,
      )
      .sort();
  assert.equal(snapshot.nodes.find((node) => node.label === "main")?.kind, "entrypoint");
  // Constructing a widget hands its overridden build method to the framework.
  assert.deepEqual(edges("dart-framework-override"), ["main -> HomePage.build"]);
  assert.deepEqual(edges("dart-override"), ["Store.read -> MemoryStore.read"]);
  assert.deepEqual(edges("dart-variable-initializer"), ["HomePage.build -> greeting"]);
  assert.ok(edges("dart-analyzer").includes("greeting -> format"));
  assert.ok(
    snapshot.nodes.some((node) => node.label === "flutter::runApp" && node.kind === "external"),
  );
  assert.ok(
    snapshot.callBoundaries?.some(
      (boundary) => boundary.target === "dart:core::String.toUpperCase",
    ),
  );
  const reached = trace(snapshot, snapshot.nodes.find((node) => node.label === "main")!.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "format" && reached.nodes.has(node.id)));
});

test("Dart evidence for an edited source is reported stale and ignored", async (t) => {
  const sources = { "lib/main.dart": "void main() {}\n" };
  const root = await sourceWorkspace({ "lib/main.dart": "void main() { edited(); }\n" });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(
      sources,
      [
        {
          id: "package:app/main.dart#main",
          name: "main",
          kind: "function",
          file: "lib/main.dart",
          line: 1,
        },
      ],
      [],
    ),
  );
  const snapshot = await analyze(root, { adapters: [createDartAdapter([{ root: ".", path }])] });
  assert.ok(snapshot.diagnostics.some((item) => item.code === "DART_EVIDENCE_STALE"));
  assert.ok(!snapshot.nodes.some((node) => node.label === "main"));
});

test("gql documents request their root fields from graphql-kotlin operations and the resolvers of the types they return", async (t) => {
  const app = {
    "app/lib/home.dart":
      "Future<void> load(GraphQLClient client) => client.query(QueryOptions(document: documentNodeQueryHome));\n",
    "app/lib/home.graphql.dart":
      "const documentNodeQueryHome = DocumentNode(definitions: [OperationDefinitionNode(type: OperationType.query, name: NameNode(value: 'Home'), selectionSet: SelectionSetNode(selections: [FieldNode(name: NameNode(value: 'homeLayout')), FieldNode(alias: NameNode(value: 'me'), name: NameNode(value: 'member'))]))]);\n",
  };
  const server = {
    "server/src/HomeQuery.kt":
      'class HomeQuery : Query { fun homeLayout(): HomeLayout = HomeLayout()\n fun member(): String = "" }\nclass HomeLayout { fun sections(): List<Section> = listOf() }\nclass Section { fun items(): List<String> = listOf() }\n',
  };
  const root = await sourceWorkspace({ ...app, ...server });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const document = ast("DocumentNode", {
    definitions: [
      ast("OperationDefinitionNode", {
        type: { type: "package:gql/src/ast/ast.dart#OperationType", enum: "query" },
        name: named("Home"),
        selectionSet: ast("SelectionSetNode", {
          selections: [
            ast("FieldNode", { name: named("homeLayout"), alias: null }),
            ast("FieldNode", { name: named("member"), alias: named("me") }),
            ast("FieldNode", { name: named("__typename"), alias: null }),
          ],
        }),
      }),
    ],
  });
  const dartPath = await writeEvidence(
    root,
    "app.json",
    evidence(
      {
        "lib/home.dart": app["app/lib/home.dart"],
        "lib/home.graphql.dart": app["app/lib/home.graphql.dart"],
      },
      [
        {
          id: "package:app/home.dart#load",
          name: "load",
          kind: "function",
          file: "lib/home.dart",
          line: 1,
        },
        {
          id: "init:package:app/home.graphql.dart.documentNodeQueryHome",
          name: "documentNodeQueryHome",
          kind: "initializer",
          property: "get:package:app/home.graphql.dart.documentNodeQueryHome",
          static: true,
          constant: document,
          file: "lib/home.graphql.dart",
          line: 1,
        },
      ],
      [
        {
          from: "package:app/home.dart#load",
          target: "get:package:app/home.graphql.dart.documentNodeQueryHome",
          name: "documentNodeQueryHome",
          library: "package:app/home.graphql.dart",
          kind: "get",
          file: "lib/home.dart",
          line: 1,
        },
      ],
    ),
  );
  /**
   * A Kotlin function declaration in the server source.
   */
  const fun = (
    owner: string,
    name: string,
    line: number,
    returns: string,
  ): EvidenceDeclaration => ({
    id: `example.${owner}.${name}()`,
    name,
    kind: "function",
    owner: `example.${owner}`,
    returns,
    file: "src/HomeQuery.kt",
    line,
  });
  const kotlin: ModuleEvidence = {
    schema: "flower-kotlin-ir/1",
    module: "<main>",
    files: [
      {
        path: "src/HomeQuery.kt",
        sha256: createHash("sha256").update(server["server/src/HomeQuery.kt"]).digest("hex"),
        package: "example",
      },
    ],
    classes: ["HomeQuery", "HomeLayout", "Section", "SectionLoader", "ItemLoader"].map(
      (name, index) => ({
        id: `example.${name}`,
        name,
        kind: "CLASS",
        supertypes:
          name === "HomeQuery"
            ? ["com.expediagroup.graphql.server.operations.Query"]
            : name.endsWith("Loader")
              ? ["com.expediagroup.graphql.dataloader.KotlinDataLoader"]
              : [],
        annotations: [],
        file: "src/HomeQuery.kt",
        line: index + 1,
      }),
    ),
    declarations: [
      fun("HomeQuery", "homeLayout", 1, "example.HomeLayout"),
      fun("HomeQuery", "member", 2, "kotlin.String"),
      { ...fun("HomeQuery", "helper", 2, "kotlin.String"), visibility: "private" },
      fun("HomeLayout", "sections", 3, "kotlin.collections.List<example.Section>"),
      fun("Section", "items", 4, "kotlin.collections.List<kotlin.String>"),
      {
        id: "example.SectionLoader.dataLoaderName.<init>",
        name: "dataLoaderName",
        kind: "initializer",
        owner: "example.SectionLoader",
        value: "Sections",
        file: "src/HomeQuery.kt",
        line: 5,
      },
      fun("SectionLoader", "getDataLoader", 5, "org.dataloader.DataLoader"),
      {
        id: "example.ItemLoader.dataLoaderName.<init>",
        name: "dataLoaderName",
        kind: "initializer",
        owner: "example.ItemLoader",
        value: "Items",
        file: "src/HomeQuery.kt",
        line: 6,
      },
      fun("ItemLoader", "getDataLoader", 6, "org.dataloader.DataLoader"),
      {
        id: "example.load(kotlin.String)",
        name: "load",
        kind: "function",
        file: "src/HomeQuery.kt",
        line: 7,
      },
    ],
    calls: [
      {
        id: 0,
        from: "example.HomeLayout.sections()",
        target:
          "com.expediagroup.graphql.server.extensions.getValueFromDataLoader(^graphql.schema.DataFetchingEnvironment,kotlin.String,K)",
        name: "com.expediagroup.graphql.server.extensions.getValueFromDataLoader",
        kind: "call",
        external: true,
        arguments: [
          { name: "dataLoaderName", kind: "Regular", type: "kotlin.String", value: "Sections" },
        ],
        file: "src/HomeQuery.kt",
        line: 3,
      },
      // A helper passes its parameter on as the loader name, and a field calls it with a constant.
      {
        id: 1,
        from: "example.load(kotlin.String)",
        target:
          "com.expediagroup.graphql.server.extensions.getValueFromDataLoader(^graphql.schema.DataFetchingEnvironment,kotlin.String,K)",
        name: "com.expediagroup.graphql.server.extensions.getValueFromDataLoader",
        kind: "call",
        external: true,
        arguments: [
          { name: "dataLoaderName", kind: "Regular", type: "kotlin.String", parameter: "name" },
        ],
        file: "src/HomeQuery.kt",
        line: 7,
      },
      {
        id: 2,
        from: "example.Section.items()",
        target: "example.load(kotlin.String)",
        name: "example.load",
        kind: "call",
        arguments: [{ name: "name", kind: "Regular", type: "kotlin.String", value: "Items" }],
        file: "src/HomeQuery.kt",
        line: 4,
      },
    ] as EvidenceCall[],
  };
  const kotlinDirectory = `${root}-evidence/kotlin`;
  await mkdir(kotlinDirectory, { recursive: true });
  await writeFile(join(kotlinDirectory, "main.json"), JSON.stringify(kotlin));
  const snapshot = await analyze(root, {
    adapters: [
      createDartAdapter([{ root: "app", path: dartPath }], [gqlRules]),
      createKotlinAdapter([{ root: "server", directory: kotlinDirectory }], [graphqlKotlinRules]),
    ],
    resolvers: [graphqlResolver],
  });
  const endpoints = snapshot.nodes
    .filter((node) => node.endpoint?.protocol === "graphql")
    .map((node) => node.label)
    .sort();
  assert.deepEqual(endpoints, ["QUERY homeLayout", "QUERY member"]);
  assert.deepEqual(snapshot.unresolved, []);
  const load = snapshot.nodes.find((node) => node.label === "load")!;
  const reached = trace(snapshot, load.id, "down");
  /**
   * Whether the trace from `load` reaches a node with the given label.
   */
  const reaches = (label: string) =>
    snapshot.nodes.some((node) => node.label === label && reached.nodes.has(node.id));
  assert.ok(reaches("query Home"));
  assert.ok(reaches("QUERY homeLayout"));
  assert.ok(reaches("QUERY member"));
  // Field resolvers of the returned types run for the fields the query selects.
  assert.ok(reaches("HomeLayout.sections"));
  assert.ok(reaches("Section.items"));
  // Loading through a DataLoader by its constant name reaches the loader.
  assert.ok(reaches("SectionLoader.getDataLoader"));
  assert.ok(reaches("ItemLoader.getDataLoader"));
});

test("auto_route configurations become screens with nested paths that render their pages and that routes, paths, and parents open", async (t) => {
  const sources = {
    "lib/router.dart": [
      "List<AutoRoute> get routes => [",
      "  AutoRoute(page: MainRoute.page, path: '/', children: [",
      "    AutoRoute(page: ItemRoute.page, path: 'items/:id', initial: true),",
      "  ]),",
      "];",
      "class MainRoute { static PageInfo page = PageInfo('main', builder: (data) => MainPage()); }",
      "class ItemRoute { static PageInfo page = PageInfo('item', builder: (data) => ItemPage()); }",
    ].join("\n"),
  };
  const root = await sourceWorkspace(sources);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const library = "package:app/router.dart";
  const controller = "package:auto_route/src/router/controller/routing_controller.dart";
  /**
   * The initializer of a generated route's `page` field.
   */
  const page = (route: string, line: number): DartDeclaration => ({
    id: `init:${library}#${route}.page`,
    name: "page",
    kind: "initializer",
    owner: `${library}#${route}`,
    property: `get:${library}#${route}.page`,
    static: true,
    file: "lib/router.dart",
    line,
  });
  /**
   * A route configuration call spanning the given lines.
   */
  const route = (
    target: string,
    path: string,
    line: number,
    endLine: number,
  ): Omit<DartCall, "id"> => ({
    from: `get:${library}#routes`,
    target: "new:package:auto_route/src/route/auto_route_config.dart#AutoRoute.new",
    name: "new",
    owner: "package:auto_route/src/route/auto_route_config.dart#AutoRoute",
    library: "package:auto_route/src/route/auto_route_config.dart",
    kind: "constructor",
    external: true,
    arguments: [
      { name: "page", references: [`get:${library}#${target}.page`] },
      { name: "path", value: path },
    ],
    file: "lib/router.dart",
    line,
    column: line === 2 ? 3 : 5,
    endLine,
    endColumn: line === 2 ? 5 : 54,
  });
  /**
   * A page widget constructed by a route's builder.
   */
  const build = (route: string, widget: string, line: number): Omit<DartCall, "id"> => ({
    from: `init:${library}#${route}.page`,
    target: `${library}#${widget}.build`,
    name: "build",
    library,
    kind: "call",
    file: "lib/router.dart",
    line,
  });
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(
      sources,
      [
        {
          id: `get:${library}#routes`,
          name: "routes",
          kind: "getter",
          file: "lib/router.dart",
          line: 1,
        },
        page("MainRoute", 6),
        page("ItemRoute", 7),
        {
          id: `${library}#MainPage.build`,
          name: "build",
          kind: "method",
          owner: `${library}#MainPage`,
          file: "lib/router.dart",
          line: 6,
        },
        {
          id: `${library}#ItemPage.build`,
          name: "build",
          kind: "method",
          owner: `${library}#ItemPage`,
          file: "lib/router.dart",
          line: 7,
        },
      ],
      [
        route("MainRoute", "/", 2, 4),
        {
          ...route("ItemRoute", "items/:id", 3, 3),
          arguments: [
            { name: "page", references: [`get:${library}#ItemRoute.page`] },
            { name: "path", value: "items/:id" },
            { name: "initial", value: true },
          ],
        },
        build("MainRoute", "MainPage", 6),
        build("ItemRoute", "ItemPage", 7),
        // Building a generated route, as code does to push it, opens its screen.
        {
          from: `${library}#MainPage.build`,
          target: `new:${library}#ItemRoute.new`,
          name: "new",
          owner: `${library}#ItemRoute`,
          library,
          kind: "constructor",
          file: "lib/router.dart",
          line: 6,
        },
        // A static path opens the screen whose route path it matches.
        {
          from: `${library}#ItemPage.build`,
          target: `${controller}#RoutingController.navigatePath`,
          name: "navigatePath",
          owner: `${controller}#RoutingController`,
          library: controller,
          kind: "call",
          external: true,
          arguments: [{ name: "path", value: "/items/7" }],
          file: "lib/router.dart",
          line: 7,
        },
      ],
    ),
  );
  const snapshot = await analyze(root, {
    adapters: [createDartAdapter([{ root: ".", path }], [autoRouteRules])],
  });
  const screens = snapshot.nodes.filter((node) => node.kind === "screen");
  assert.deepEqual(screens.map((node) => node.label).sort(), ["/", "/items/{id}"]);
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.kind === "navigation")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)} ${edge.relation}`)
      .sort(),
    [
      "/ -> /items/{id} handoff",
      "ItemPage.build -> /items/{id} handoff",
      "MainPage.build -> /items/{id} handoff",
    ],
  );
  const item = screens.find((node) => node.label === "/items/{id}")!;
  const reached = trace(snapshot, item.id, "down");
  assert.ok(
    snapshot.nodes.some((node) => node.label === "ItemPage.build" && reached.nodes.has(node.id)),
  );
  assert.ok(
    !snapshot.nodes.some((node) => node.label === "MainPage.build" && reached.nodes.has(node.id)),
  );
});

test("package:http requests read their URLs through Uri.parse in source helpers and the values callers pass", async (t) => {
  const sources = {
    "app/lib/api.dart": [
      "class Api { Api(this.client, this.base); final Client client; final String base;",
      "  Uri _scoped(String shop, String path) => Uri.parse('$base/api/shops/$shop$path');",
      "  Future<void> register(String shop) => client.post(_scoped(shop, '/registration/options'));",
      "  Future<void> remove(String shop, String id) { final uri = _scoped(shop, '/credentials/$id'); return client.delete(uri); }",
      "}",
    ].join("\n"),
  };
  const root = await sourceWorkspace(sources);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const library = "package:app/api.dart";
  /**
   * A method of the API class.
   */
  const method = (name: string, line: number): DartDeclaration => ({
    id: `${library}#Api.${name}`,
    name,
    kind: "method",
    owner: `${library}#Api`,
    file: "lib/api.dart",
    line,
  });
  const parse: Omit<DartCall, "id"> = {
    from: `${library}#Api._scoped`,
    target: "dart:core#Uri.parse",
    name: "parse",
    owner: "dart:core#Uri",
    library: "dart:core",
    kind: "call",
    external: true,
    type: { display: "Uri", mentions: ["dart:core#Uri"] },
    arguments: [
      {
        name: "uri",
        template: [
          { dynamic: true },
          { text: "/api/shops/" },
          { parameter: "shop" },
          { parameter: "path" },
        ],
      },
    ],
    file: "lib/api.dart",
    line: 2,
  };
  /**
   * A call of the scoped URI helper.
   */
  const scoped = (
    from: string,
    path: DartCall["arguments"],
    line: number,
  ): Omit<DartCall, "id"> => ({
    from: `${library}#Api.${from}`,
    target: `${library}#Api._scoped`,
    name: "_scoped",
    owner: `${library}#Api`,
    library,
    kind: "call",
    type: { display: "Uri", mentions: ["dart:core#Uri"] },
    arguments: [{ name: "shop", parameter: "shop" }, ...(path ?? [])],
    file: "lib/api.dart",
    line,
  });
  /**
   * A request through the HTTP client, given the recorded call its URL is.
   */
  const request = (
    from: string,
    name: string,
    url: number,
    line: number,
  ): Omit<DartCall, "id"> => ({
    from: `${library}#Api.${from}`,
    target: `package:http/src/client.dart#Client.${name}`,
    name,
    owner: "package:http/src/client.dart#Client",
    library: "package:http/src/client.dart",
    kind: "call",
    external: true,
    arguments: [{ name: "url", call: url }],
    completion: "returned",
    ...(from === "remove"
      ? {
          conditions: [
            { file: "lib/api.dart", line, column: 60, branch: "then", expression: "id.isNotEmpty" },
          ],
        }
      : {}),
    file: "lib/api.dart",
    line,
  });
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(
      { "lib/api.dart": sources["app/lib/api.dart"] },
      [method("_scoped", 2), method("register", 3), method("remove", 4)],
      [
        parse,
        scoped("register", [{ name: "path", value: "/registration/options" }], 3),
        request("register", "post", 1, 3),
        scoped(
          "remove",
          [{ name: "path", template: [{ text: "/credentials/" }, { parameter: "id" }] }],
          4,
        ),
        request("remove", "delete", 3, 4),
      ],
    ),
  );
  const made: BoundaryRequest[] = [];
  const snapshot = await analyze(root, {
    adapters: [createDartAdapter([{ root: "app", path }], [dartHttpRules])],
    resolvers: [
      {
        protocol: "http",
        /**
         * Keep each request as made, then resolve it as usual.
         */
        resolve(request, current) {
          made.push(request);
          return httpResolver.resolve(request, current);
        },
      },
    ],
  });
  // A request is made as the call making it is: returned, under the guards around it.
  assert.deepEqual(
    made
      .map((item) => [
        item.method,
        item.invocation?.completion,
        item.invocation?.conditions.map((guard) => guard.branch),
      ])
      .sort(),
    [
      ["DELETE", "returned", ["then"]],
      ["POST", "returned", []],
    ],
  );
  const requests = snapshot.unresolved
    .filter((item) => item.expression.startsWith("http:"))
    .map((item) => item.expression)
    .sort();
  assert.deepEqual(requests, [
    "http:DELETE {origin}/api/shops/{param}/credentials/{param}",
    "http:POST {origin}/api/shops/{param}/registration/options",
  ]);
  assert.ok(!snapshot.nodes.some((node) => node.label.includes("Client.post")));
});

test("Calls into a configured package reach its system, and data-supplied URLs reach a named destination", async (t) => {
  const sources = {
    "app/lib/home.dart": "class Home { void open(Sdk sdk) => sdk.recommend(); }\n",
    "app/lib/image.dart":
      "class Loader { Loader(this.url); final String url; Future<void> fetch() => http.get(Uri.parse(url)); }\n",
  };
  const root = await sourceWorkspace(sources);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(
      {
        "lib/home.dart": sources["app/lib/home.dart"],
        "lib/image.dart": sources["app/lib/image.dart"],
      },
      [
        {
          id: "package:app/home.dart#Home.open",
          name: "open",
          kind: "method",
          owner: "package:app/home.dart#Home",
          file: "lib/home.dart",
          line: 1,
        },
        {
          id: "package:app/image.dart#Loader.fetch",
          name: "fetch",
          kind: "method",
          owner: "package:app/image.dart#Loader",
          file: "lib/image.dart",
          line: 1,
        },
      ],
      [
        {
          from: "package:app/home.dart#Home.open",
          target: "package:vendor_sdk/src/client.dart#Sdk.recommend",
          name: "recommend",
          owner: "package:vendor_sdk/src/client.dart#Sdk",
          library: "package:vendor_sdk/src/client.dart",
          kind: "call",
          external: true,
          file: "lib/home.dart",
          line: 1,
        },
        {
          from: "package:app/image.dart#Loader.fetch",
          target: "dart:core#Uri.parse",
          name: "parse",
          owner: "dart:core#Uri",
          library: "dart:core",
          kind: "call",
          external: true,
          arguments: [{ name: "uri", references: ["get:package:app/image.dart#Loader.url"] }],
          file: "lib/image.dart",
          line: 1,
        },
        {
          from: "package:app/image.dart#Loader.fetch",
          target: "package:http/http.dart#get",
          name: "get",
          library: "package:http/http.dart",
          kind: "call",
          external: true,
          arguments: [{ name: "url", call: 1 }],
          file: "lib/image.dart",
          line: 1,
        },
      ],
    ),
  );
  const snapshot = await analyze(root, {
    adapters: [
      createDartAdapter(
        [{ root: "app", path }],
        [
          (c) => libraryContractRules(c, [{ library: "package:vendor_sdk", label: "Vendor API" }]),
          (c) =>
            dartHttpRules(c, {
              destinations: [{ declaration: "package:app/image.dart#Loader", label: "Image host" }],
            }),
        ],
      ),
    ],
    resolvers: [httpResolver],
  });
  /**
   * The edge from a function to a named system.
   */
  const edgeTo = (from: string, to: string) => {
    const source = snapshot.nodes.find((node) => node.label === from)!;
    const target = snapshot.nodes.find((node) => node.label === to && node.kind === "external")!;
    return snapshot.edges.find((edge) => edge.from === source.id && edge.to === target.id);
  };
  assert.equal(edgeTo("Home.open", "Vendor API")?.kind, "recommend");
  assert.equal(edgeTo("Loader.fetch", "Image host")?.kind, "GET");
  assert.deepEqual(snapshot.unresolved, []);
  assert.ok(!snapshot.nodes.some((node) => node.label.includes("vendor_sdk")));
});

test("The recorder writes analyzer-resolved declarations, calls, closures, overrides, pattern reads, tear-offs, implicit super calls, generated files, and constants", async (t) => {
  const dart = "dart";
  try {
    execFileSync(dart, ["--version"], { stdio: "pipe" });
  } catch {
    t.skip("dart is not installed");
    return;
  }
  const recorder = resolve("addons/dart/recorder");
  execFileSync(dart, ["pub", "get"], { cwd: recorder, stdio: "pipe" });
  const root = await sourceWorkspace({
    "pubspec.yaml": "name: sample\nenvironment:\n  sdk: ^3.9.0\n",
    "lib/main.dart": [
      "class Name { const Name(this.value); final String value; }",
      "enum Kind { query, mutation }",
      "class Document { const Document(this.kind, this.names); final Kind kind; final List<Name> names; }",
      "const document = Document(Kind.query, [Name('home')]);",
      "abstract class Store { String read(String key); }",
      "class MemoryStore implements Store { @override String read(String key) => key; }",
      "void each(List<String> items, void Function(String) action) { items.forEach(action); }",
      "void run(Store store) { each(['a'], (item) { store.read(item); }); print(document); }",
      "Uri api(String path) => Uri.parse('https://api.example.com/v1$path');",
      "void send(Store store) { final uri = api('/items'); store.read(uri.path); print(uri); }",
      "class Menu { const Menu(this.path); final String path; String? get route => path; }",
      "String? open(Menu menu) => switch (menu) { Menu(:final route?) => route, _ => null };",
      "class Item { Item(this.name); factory Item.fromJson(Map<String, Object?> json) => Item(json['name'] as String); final String name; }",
      "List<Item> parse(List<Map<String, Object?>> rows, Item Function(Map<String, Object?>) build) => rows.map(build).toList();",
      "List<Item> items(List<Map<String, Object?>> rows) => parse(rows, Item.fromJson);",
      "sealed class Shape { const Shape(); }",
      "class Square extends Shape { const Square(); }",
      "abstract class Edge { const Edge(); const factory Edge.start() = _Start; }",
      "class _Start extends Edge { const _Start(); }",
      "class Tab { int _index = 0; int get index => _index; set index(int value) => _index = value; }",
      "void select(Tab tab) { tab.index = 1; tab.index += 1; tab.index++; }",
    ].join("\n"),
    "lib/flow.dart": [
      "abstract class Api { Future<int> load(String key); void log(String message); }",
      "class Button { Button(this.onTap); final void Function() onTap; }",
      "enum Mode { quick('q'), full('f'); const Mode(this.code); final String code; }",
      "class Util { const Util._(); static int one() => 1; }",
      "class Lazy { Lazy.builder({required String Function(int) itemBuilder}); }",
      "void items(Api api, bool force) { if (force) Lazy.builder(itemBuilder: (index) { api.log('item'); return ''; }); }",
      "String quickCode() => Mode.quick.code;",
      "Future<int> flow(Api api, List<String> keys, bool force) async {",
      "  if (keys.isEmpty) return 0;",
      "  for (final key in keys) api.log(key);",
      "  for (final key in keys) Button(() => api.log('tap'));",
      "  keys.forEach((key) { if (force) api.log('each'); });",
      "  final first = force ? await api.load('awaited') : 0;",
      "  try { api.log('try'); } catch (e) { api.log('caught'); }",
      "  if (force && keys.length > 1) api.log('and');",
      "  switch (first) { case 1: api.log('one'); default: api.log('other'); }",
      "  api.load('dropped');",
      "  return api.load('last');",
      "}",
    ].join("\n"),
    "lib/main.g.dart": "// GENERATED CODE - DO NOT MODIFY BY HAND\nint generatedValue() => 1;\n",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync(dart, ["pub", "get"], { cwd: root, stdio: "pipe" });
  const output = join(root, "evidence.json");
  execFileSync(
    dart,
    ["run", "bin/record.dart", "--root", root, "--out", output, "--include", "lib"],
    {
      cwd: recorder,
      stdio: "pipe",
    },
  );
  const recorded = JSON.parse(await readFile(output, "utf8")) as DartEvidence;
  assert.deepEqual(
    recorded.files.map((file) => [file.path, file.generated]),
    [
      ["lib/flow.dart", undefined],
      ["lib/main.dart", undefined],
      ["lib/main.g.dart", true],
    ],
  );
  // Calls record how their value is used and the guards around them inside their declaration.
  /**
   * The call in the flow sample whose first argument is a literal.
   */
  const flow = (value: string) =>
    recorded.calls.find(
      (call) => call.file === "lib/flow.dart" && call.arguments?.[0]?.value === value,
    )!;
  /**
   * Branch and tested text of each guard, outermost first.
   */
  const guards = (call: Pick<DartCall, "conditions">) =>
    (call.conditions ?? []).map((item) => [item.branch, item.expression]);
  const exit = ["after-exit", "keys.isEmpty"];
  const looped = recorded.calls.find(
    (call) => call.name === "log" && call.arguments?.[0]?.references?.length,
  )!;
  assert.equal(looped.completion, "discarded");
  assert.deepEqual(guards(looped), [exit, ["loop", "for (final key in keys)"]]);
  const forEach = recorded.calls.find(
    (call) => call.name === "forEach" && call.file === "lib/flow.dart",
  )!;
  const body = recorded.declarations.find(
    (item) => item.kind === "closure" && item.call === forEach.id,
  )!;
  assert.deepEqual(
    guards(body).map(([branch]) => branch),
    ["after-exit", "loop"],
  );
  assert.deepEqual(guards(flow("each")), [["then", "force"]]);
  // A callback a constructor keeps runs later, outside the loop that registers it.
  assert.deepEqual(guards(flow("tap")), []);
  assert.equal(flow("awaited").completion, "awaited");
  assert.deepEqual(guards(flow("awaited")), [exit, ["then", "force"]]);
  assert.deepEqual(guards(flow("try")), [exit]);
  assert.deepEqual(guards(flow("caught")), [exit, ["catch", undefined]]);
  assert.deepEqual(guards(flow("and")), [exit, ["then", "force && keys.length > 1"]]);
  const length = recorded.calls.find(
    (call) => call.name === "length" && call.file === "lib/flow.dart",
  )!;
  assert.deepEqual(guards(length), [exit, ["short-circuit-&&", "force"]]);
  assert.deepEqual(guards(flow("one")), [exit, ["case", "1"]]);
  assert.deepEqual(guards(flow("other")), [exit, ["default", undefined]]);
  assert.equal(flow("dropped").completion, "discarded");
  assert.equal(flow("last").completion, "returned");
  // A private constructor that takes and does nothing is recorded as empty.
  assert.equal(
    recorded.declarations.find((item) => item.id === "new:package:sample/flow.dart#Util._")?.empty,
    true,
  );
  // An item builder is a callback run once for each item, whatever guards its registration.
  const builder = recorded.declarations.find(
    (item) => item.kind === "closure" && item.parameter === "itemBuilder",
  )!;
  assert.deepEqual(
    guards(builder).map(([branch]) => branch),
    ["loop"],
  );
  // An enum value is an initializer calling the enum's constructor, and `values` reads each value.
  const modes = "package:sample/flow.dart#Mode";
  const quick = recorded.declarations.find((item) => item.id === `init:${modes}.quick`)!;
  assert.equal(quick.kind, "initializer");
  assert.equal(quick.property, `get:${modes}.quick`);
  assert.ok(
    recorded.calls.some(
      (call) =>
        call.from === quick.id && call.kind === "constructor" && call.target === `new:${modes}.new`,
    ),
  );
  assert.equal(
    recorded.declarations.find((item) => item.id === `init:${modes}.values`)?.generated,
    true,
  );
  assert.deepEqual(
    recorded.calls
      .filter((call) => call.from === `init:${modes}.values`)
      .map((call) => [call.kind, call.target]),
    [
      ["get", `get:${modes}.quick`],
      ["get", `get:${modes}.full`],
    ],
  );
  const each = recorded.calls.find((call) => call.name === "each")!;
  assert.equal(each.arguments?.[1]?.closure, true);
  const closure = recorded.declarations.find(
    (declaration) => declaration.kind === "closure" && declaration.call === each.id,
  )!;
  assert.equal(closure.parameter, "action");
  const read = recorded.calls.find((call) => call.name === "read")!;
  assert.equal(read.from, closure.id);
  assert.equal(read.target, "package:sample/main.dart#Store.read");
  assert.deepEqual(
    recorded.declarations.find(
      (declaration) => declaration.id === "package:sample/main.dart#MemoryStore.read",
    )?.overrides,
    ["package:sample/main.dart#Store.read"],
  );
  assert.ok(recorded.calls.some((call) => call.name === "print" && call.external));
  // Interpolations keep their parts, and parameters passed on are named.
  const parse = recorded.calls.find((call) => call.name === "parse")!;
  assert.deepEqual(parse.arguments?.[0]?.template, [
    { text: "https://api.example.com/v1" },
    { parameter: "path" },
  ]);
  // A final local variable stands for the call that initialized it.
  const api = recorded.calls.find((call) => call.name === "api")!;
  const printed = recorded.calls.filter((call) => call.name === "print").at(-1)!;
  assert.equal(printed.arguments?.[0]?.call, api.id);
  // A torn-off constructor is referenced, and an index operator is a call.
  assert.ok(
    recorded.calls.some(
      (call) =>
        call.kind === "reference" &&
        call.target.endsWith("#Item.fromJson") &&
        call.from === "package:sample/main.dart#items",
    ),
  );
  assert.ok(
    recorded.calls.some((call) => call.name === "[]" && call.from.includes("Item.fromJson")),
  );
  // A constructor without `super(…)` calls its superclass's constructor.
  assert.ok(
    recorded.calls.some(
      (call) =>
        call.kind === "constructor" &&
        call.target.endsWith("#Shape.new") &&
        call.from.endsWith("#Square.new"),
    ),
  );
  // Assignments call the setters they write.
  assert.equal(
    recorded.calls.filter(
      (call) =>
        call.kind === "set" &&
        call.target === "set:package:sample/main.dart#Tab.index" &&
        call.from === "package:sample/main.dart#select",
    ).length,
    3,
  );
  // A redirecting factory calls the constructor it names.
  assert.ok(
    recorded.calls.some(
      (call) =>
        call.kind === "constructor" &&
        call.target.endsWith("#_Start.new") &&
        call.from.endsWith("#Edge.start"),
    ),
  );
  // An object pattern reads the getter its field names.
  assert.ok(
    recorded.calls.some(
      (call) =>
        call.name === "route" &&
        call.kind === "get" &&
        call.from === "package:sample/main.dart#open",
    ),
  );
  assert.deepEqual(
    recorded.declarations.find((declaration) => declaration.name === "document")?.constant,
    {
      type: "package:sample/main.dart#Document",
      fields: {
        kind: { type: "package:sample/main.dart#Kind", enum: "query" },
        names: [{ type: "package:sample/main.dart#Name", fields: { value: "home" } }],
      },
    },
  );
});

test("GraphQL field resolvers run only for the fields an operation selects, through fragments and type conditions", async (t) => {
  const app = {
    "app/lib/main.dart": "void main() => documentNodeQueryHome;\n",
    "app/lib/home.graphql.dart": "const documentNodeQueryHome = DocumentNode(definitions: []);\n",
  };
  const server = {
    "server/src/HomeQuery.kt":
      'class HomeQuery : Query { fun homeLayout() = HomeLayout() }\nclass HomeLayout(val banner: Banner) { fun sections(): List<Section> = listOf()\n fun footer() = "" }\nclass Banner { fun text() = "" }\nclass Section { fun items() = ""\n fun title() = "" }\n',
  };
  const root = await sourceWorkspace({ ...app, ...server });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  /**
   * A selection set of the given selections.
   */
  const set = (...selections: DartConstant[]) => ast("SelectionSetNode", { selections });
  /**
   * A field selection, with the fields it selects below.
   */
  const field = (name: string, ...below: DartConstant[]) =>
    ast("FieldNode", {
      name: named(name),
      alias: null,
      ...(below.length ? { selectionSet: set(...below) } : {}),
    });
  /**
   * A type condition naming a type.
   */
  const on = (type: string) =>
    ast("TypeConditionNode", { on: ast("NamedTypeNode", { name: named(type) }) });
  // query Home { homeLayout { sections { ...SectionItems ... on Other { title } } banner { text } } }
  // fragment SectionItems on Section { items }
  const document = ast("DocumentNode", {
    definitions: [
      ast("OperationDefinitionNode", {
        type: { type: "package:gql/src/ast/ast.dart#OperationType", enum: "query" },
        name: named("Home"),
        selectionSet: set(
          field(
            "homeLayout",
            field(
              "sections",
              ast("FragmentSpreadNode", { name: named("SectionItems") }),
              ast("InlineFragmentNode", {
                typeCondition: on("Other"),
                selectionSet: set(field("title")),
              }),
            ),
            field("banner", field("text")),
          ),
        ),
      }),
      ast("FragmentDefinitionNode", {
        name: named("SectionItems"),
        typeCondition: on("Section"),
        selectionSet: set(field("items")),
      }),
    ],
  });
  const dartPath = await writeEvidence(
    root,
    "app.json",
    evidence(
      {
        "lib/main.dart": app["app/lib/main.dart"],
        "lib/home.graphql.dart": app["app/lib/home.graphql.dart"],
      },
      [
        {
          id: "package:app/main.dart#main",
          name: "main",
          kind: "function",
          file: "lib/main.dart",
          line: 1,
        },
        {
          id: "init:package:app/home.graphql.dart.documentNodeQueryHome",
          name: "documentNodeQueryHome",
          kind: "initializer",
          property: "get:package:app/home.graphql.dart.documentNodeQueryHome",
          static: true,
          constant: document,
          file: "lib/home.graphql.dart",
          line: 1,
        },
      ],
      [
        {
          from: "package:app/main.dart#main",
          target: "get:package:app/home.graphql.dart.documentNodeQueryHome",
          name: "documentNodeQueryHome",
          library: "package:app/home.graphql.dart",
          kind: "get",
          file: "lib/main.dart",
          line: 1,
        },
      ],
    ),
  );
  /**
   * A Kotlin function declaration in the server source.
   */
  const fun = (
    owner: string,
    name: string,
    line: number,
    returns: string,
  ): EvidenceDeclaration => ({
    id: `example.${owner}.${name}()`,
    name,
    kind: "function",
    owner: `example.${owner}`,
    returns,
    file: "src/HomeQuery.kt",
    line,
  });
  const kotlin: ModuleEvidence = {
    schema: "flower-kotlin-ir/1",
    module: "<main>",
    files: [
      {
        path: "src/HomeQuery.kt",
        sha256: createHash("sha256").update(server["server/src/HomeQuery.kt"]).digest("hex"),
        package: "example",
      },
    ],
    classes: ["HomeQuery", "HomeLayout", "Banner", "Section", "Store", "Code", "Hooks"].map(
      (name, index) => ({
        id: `example.${name}`,
        name,
        kind: "CLASS",
        supertypes:
          name === "HomeQuery" ? ["com.expediagroup.graphql.server.operations.Query"] : [],
        annotations: [],
        ...(name === "HomeLayout"
          ? {
              properties: [
                { id: "example.HomeLayout.banner", name: "banner", type: "example.Banner" },
                // A schema hook serves this type as a custom scalar.
                { id: "example.HomeLayout.code", name: "code", type: "example.Code" },
                // A property the schema leaves out holds what the resolvers use, not a field.
                {
                  id: "example.HomeLayout.store",
                  name: "store",
                  type: "example.Store",
                  annotations: [
                    {
                      type: "com.expediagroup.graphql.generator.annotations.GraphQLIgnore",
                      arguments: {},
                    },
                  ],
                },
              ],
            }
          : {}),
        file: "src/HomeQuery.kt",
        line: index + 1,
      }),
    ),
    declarations: [
      fun("HomeQuery", "homeLayout", 1, "example.HomeLayout"),
      fun("HomeLayout", "sections", 2, "kotlin.collections.List<example.Section>"),
      fun("HomeLayout", "footer", 3, "kotlin.String"),
      fun("Banner", "text", 4, "kotlin.String"),
      fun("Section", "items", 5, "kotlin.String"),
      fun("Section", "title", 6, "kotlin.String"),
      fun("Store", "load", 7, "kotlin.String"),
      fun("Code", "isSpecial", 8, "kotlin.Boolean"),
      {
        ...fun("Hooks", "willGenerateGraphQLType", 9, "graphql.schema.GraphQLType"),
        overrides: [
          "com.expediagroup.graphql.generator.hooks.SchemaGeneratorHooks.willGenerateGraphQLType(kotlin.reflect.KType)",
        ],
      },
    ],
    calls: [
      {
        id: 0,
        from: "example.Hooks.willGenerateGraphQLType()",
        target: "example.Code",
        name: "example.Code",
        kind: "class",
        file: "src/HomeQuery.kt",
        line: 9,
      },
    ] as EvidenceCall[],
  };
  const kotlinDirectory = `${root}-evidence/kotlin`;
  await mkdir(kotlinDirectory, { recursive: true });
  await writeFile(join(kotlinDirectory, "main.json"), JSON.stringify(kotlin));
  const snapshot = await analyze(root, {
    adapters: [
      createDartAdapter([{ root: "app", path: dartPath }], [gqlRules]),
      createKotlinAdapter([{ root: "server", directory: kotlinDirectory }], [graphqlKotlinRules]),
    ],
    resolvers: [graphqlResolver],
  });
  const main = snapshot.nodes.find((node) => node.label === "main")!;
  const { reached } = reach(snapshot, [main]);
  /**
   * Whether the node with the given label runs from `main`.
   */
  const runs = (label: string) =>
    snapshot.nodes.some((node) => node.label === label && reached.has(node.id));
  assert.ok(runs("HomeLayout.sections"));
  // The fragment SectionItems spreads `items` on Section, and a property's type is followed into.
  assert.ok(runs("Section.items"));
  assert.ok(runs("Banner.text"));
  // Nothing selects `footer`, and `title` is selected only on another type.
  assert.ok(!runs("HomeLayout.footer"));
  assert.ok(!runs("Section.title"));
  // An ignored property, and a type a schema hook maps, are not followed into their functions.
  for (const label of ["Store.load", "Code.isSpecial"]) {
    const node = snapshot.nodes.find((item) => item.label === label)!;
    assert.ok(!snapshot.edges.some((edge) => edge.to === node.id && edge.fieldPaths), label);
  }
  // A trace still follows every edge.
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.label === "Section.title" && trace(snapshot, main.id, "down").nodes.has(node.id),
    ),
  );
  assert.deepEqual(
    reachability(snapshot)
      .fields.unselected.map((item) => `${item.label} ${item.paths.join(" ")}`)
      .sort(),
    [
      "HomeLayout.footer HomeQuery.homeLayout → footer",
      "Section.title HomeLayout.sections → title",
    ],
  );
});

test("Dart edges carry how the call's value is used and the guards of the closures holding it", async (t) => {
  const sources = {
    "lib/main.dart":
      "abstract class Store { String? read(String key); }\nList<String?> all(Store store, List<String> keys) => keys.map((key) => key.isNotEmpty ? store.read(key) : null).toList();\n",
  };
  const root = await sourceWorkspace(sources);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const library = "package:app/main.dart";
  const span = { file: "lib/main.dart", line: 2, endLine: 2 };
  const all = `${library}#all`;
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(
      sources,
      [
        {
          id: `${library}#Store.read`,
          name: "read",
          kind: "method",
          owner: `${library}#Store`,
          abstract: true,
          file: "lib/main.dart",
          line: 1,
        },
        { id: all, name: "all", kind: "function", file: "lib/main.dart", line: 2 },
        {
          id: `${all}@70`,
          name: "<closure>",
          kind: "closure",
          parent: all,
          call: 0,
          parameter: "toElement",
          conditions: [
            { ...span, column: 53, endColumn: 117, branch: "loop", expression: "keys.map(…)" },
          ],
          file: "lib/main.dart",
          line: 2,
          column: 62,
        },
      ],
      [
        {
          from: all,
          target: "dart:core#Iterable.map",
          name: "map",
          owner: "dart:core#Iterable",
          library: "dart:core",
          kind: "call",
          external: true,
          completion: "captured",
          file: "lib/main.dart",
          line: 2,
          column: 53,
        },
        {
          from: `${all}@70`,
          target: `${library}#Store.read`,
          name: "read",
          owner: `${library}#Store`,
          library,
          kind: "call",
          completion: "captured",
          conditions: [
            { ...span, column: 71, endColumn: 85, branch: "then", expression: "key.isNotEmpty" },
          ],
          file: "lib/main.dart",
          line: 2,
          column: 88,
        },
      ],
    ),
  );
  const snapshot = await analyze(root, {
    adapters: [createDartAdapter([{ root: ".", path }])],
    resolvers: [],
  });
  const read = snapshot.nodes.find((node) => node.label === "Store.read")!;
  const edge = snapshot.edges.find((item) => item.to === read.id)!;
  assert.equal(edge.from, snapshot.nodes.find((node) => node.label === "all")!.id);
  assert.equal(edge.invocation?.completion, "captured");
  assert.deepEqual(
    edge.invocation?.conditions.map((item) => [item.branch, item.expression, item.column]),
    [
      ["loop", "keys.map(…)", 53],
      ["then", "key.isNotEmpty", 71],
    ],
  );
});

test("Dart members kept for tests and private constructors that block instances are not unreferenced, and a contract over sources is reported", async (t) => {
  const sources = {
    "lib/main.dart":
      "class Util { const Util._(); static int one() => 1; @visibleForTesting int inspect() => 1; int unused() => 1; }\nvoid main() { Sdk().send(); }\nclass Sdk { void send() {} }\n",
  };
  const root = await sourceWorkspace(sources);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-evidence`, { recursive: true, force: true });
  });
  const library = "package:app/main.dart";
  /**
   * A member of the utility class on the first line.
   */
  const member = (name: string, extra: Partial<DartDeclaration> = {}): DartDeclaration => ({
    id: `${library}#Util.${name}`,
    name,
    kind: "method",
    owner: `${library}#Util`,
    file: "lib/main.dart",
    line: 1,
    ...extra,
  });
  const path = await writeEvidence(
    root,
    "app.json",
    evidence(
      sources,
      [
        member("_", { id: `new:${library}#Util._`, kind: "constructor", empty: true }),
        member("one", { static: true }),
        member("inspect", {
          annotations: [
            {
              type: "dart:core#Object",
              value: { type: "package:meta/meta.dart#_VisibleForTesting", fields: {} },
            },
          ],
        }),
        member("unused"),
        { id: `${library}#main`, name: "main", kind: "function", file: "lib/main.dart", line: 2 },
        {
          id: `${library}#Sdk.send`,
          name: "send",
          kind: "method",
          owner: `${library}#Sdk`,
          file: "lib/main.dart",
          line: 3,
        },
      ],
      [
        {
          from: `${library}#main`,
          target: `${library}#Sdk.send`,
          name: "send",
          owner: `${library}#Sdk`,
          library,
          kind: "call",
          file: "lib/main.dart",
          line: 2,
          column: 22,
        },
      ],
    ),
  );
  const snapshot = await analyze(root, {
    adapters: [
      createDartAdapter(
        [{ root: ".", path }],
        [(context) => libraryContractRules(context, [{ library: "package:app", label: "SDK" }])],
      ),
    ],
    resolvers: [],
  });
  assert.deepEqual(
    snapshot.diagnostics
      .filter((item) => item.code === "LIBRARY_CONTRACT_COVERS_SOURCES")
      .map((item) => item.file),
    ["lib/main.dart"],
  );
  const unreferenced = reachability(snapshot).functions.unreferenced.map((node) => node.label);
  assert.ok(unreferenced.includes("Util.unused"));
  assert.ok(!unreferenced.includes("Util.inspect"));
  assert.ok(!unreferenced.includes("Util._"));
});

test("The recorder identifies files outside every package by their path below the recorded root", async (t) => {
  const dart = "dart";
  try {
    execFileSync(dart, ["--version"], { stdio: "pipe" });
  } catch {
    t.skip("dart is not installed");
    return;
  }
  const recorder = resolve("addons/dart/recorder");
  execFileSync(dart, ["pub", "get"], { cwd: recorder, stdio: "pipe" });
  const root = await sourceWorkspace({
    "pubspec.yaml": "name: sample\nenvironment:\n  sdk: ^3.9.0\n",
    "lib/greeting.dart": "String greet(String name) => 'Hello, $name';\n",
    "test/greeting_test.dart": [
      "import 'package:sample/greeting.dart';",
      "String expected() => 'Hello, test';",
      "void main() { print(greet('test') == expected()); }",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync(dart, ["pub", "get"], { cwd: root, stdio: "pipe" });
  const output = join(root, "evidence.json");
  execFileSync(
    dart,
    [
      "run",
      "bin/record.dart",
      "--root",
      root,
      "--out",
      output,
      "--include",
      "lib",
      "--include",
      "test",
    ],
    { cwd: recorder, stdio: "pipe" },
  );
  const recorded = JSON.parse(await readFile(output, "utf8")) as DartEvidence;
  // A test file has no package URI; its identity must not depend on where the project is checked out.
  assert.deepEqual(
    recorded.files.map((file) => [file.path, file.library]),
    [
      ["lib/greeting.dart", "package:sample/greeting.dart"],
      ["test/greeting_test.dart", "test/greeting_test.dart"],
    ],
  );
  assert.ok(recorded.declarations.some((item) => item.id === "test/greeting_test.dart#expected"));
  const local = recorded.calls.find((call) => call.name === "expected")!;
  assert.equal(local.target, "test/greeting_test.dart#expected");
  assert.equal(local.library, "test/greeting_test.dart");
  assert.equal(
    recorded.calls.find((call) => call.name === "greet")?.target,
    "package:sample/greeting.dart#greet",
  );
  const identities = JSON.stringify([recorded.files, recorded.declarations, recorded.classes]);
  assert.ok(!identities.includes(root), "recorded identities contain the absolute root");
});
