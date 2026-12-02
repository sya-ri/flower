import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sourceWorkspace } from "./helpers.ts";
import { analyze } from "../src/analyze.ts";
import { trace } from "../src/graph.ts";
import {
  createDartAdapter,
  type DartCall,
  type DartClass,
  type DartConstant,
  type DartDeclaration,
  type DartEvidence,
} from "../addons/dart/src/index.ts";
import { gqlRules } from "../addons/gql/src/index.ts";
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
    classes: ["HomeQuery", "HomeLayout", "Section", "SectionLoader"].map((name, index) => ({
      id: `example.${name}`,
      name,
      kind: "CLASS",
      supertypes:
        name === "HomeQuery"
          ? ["com.expediagroup.graphql.server.operations.Query"]
          : name === "SectionLoader"
            ? ["com.expediagroup.graphql.dataloader.KotlinDataLoader"]
            : [],
      annotations: [],
      file: "src/HomeQuery.kt",
      line: index + 1,
    })),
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
});

test("The recorder writes analyzer-resolved declarations, calls, closures, overrides, and constants", async (t) => {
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
    ].join("\n"),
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
    recorded.files.map((file) => file.path),
    ["lib/main.dart"],
  );
  const each = recorded.calls.find((call) => call.name === "each")!;
  assert.equal(each.arguments?.[1]?.closure, true);
  const closure = recorded.declarations.find(
    (declaration) => declaration.kind === "closure" && declaration.call === each.id,
  )!;
  assert.equal(closure.parameter, "1");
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
