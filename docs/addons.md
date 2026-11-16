# Adding analyzers and connection rules

The core handles a graph of entry points, functions, APIs, data stores, and external connections. Knowledge of Web, iOS, Android, JVM, and other environments belongs in analyzers. HTTP route matching is also a resolver separate from the common graph.

## Executable add-ons

Specify an executable and its file extensions in `flower.config.json`. Command arrays run without a shell. Because these commands come from repository configuration, FLOWer runs them only when you explicitly pass `--allow-addons` after reviewing the configuration.

```json
{
  "projects": [{ "root": "app", "runtime": "android", "layer": "client" }],
  "addons": [{ "id": "kotlin", "command": ["my-kotlin-analyzer"], "extensions": [".kt"] }]
}
```

The process receives one JSON object on standard input:

```ts
const request = { protocolVersion: 1, root, projects, services, files, previous };
// files: { path, absolute, text, projectId, serviceId }[]
// previous: { nodes, edges } from analyzers that have already run
```

Write exactly one JSON response to standard output. Send logs to standard error.

```ts
const response = {
  protocolVersion: 1,
  analysis: {
    nodes,
    edges,
    requests,
    diagnostics,
    unresolved,
    analyzedFiles: ["app/Main.kt"],
  },
};
```

Responses follow [AnalysisFragment](../src/adapters/types.ts) and the [common model](../src/model.ts). Node IDs must be unique across the combined graph. Source locations use paths relative to the analyzed root and one-based line numbers. Optional columns are one-based UTF-16 code units, with exclusive end positions. Distinguish multiple calls on the same line. Standard input and output use UTF-8.

`kind` is one of `screen`, `entrypoint`, `api`, `function`, `store`, or `external`. `runtime` is a free-form string. Use `entrypoint` for events, commands, and lifecycle hooks. Describe relationship types with `edges[].kind` and record the extraction rule in `evidence`.

Add-ons that enrich existing analysis can use node IDs from `previous` as edge sources or targets. Return only new nodes and edges; do not repeat existing nodes. To replace a built-in analyzer, set `disabledAnalyzers: ["typescript"]` or `["python"]` and give the replacement add-on a different ID.

Namespace node and edge IDs with the add-on ID or another unique prefix to avoid collisions. Reusing an ID for different evidence raises an error instead of silently overwriting the result.

Record connections to other languages or services in `requests`. Supply `protocol`, `method`, `address`, `from`, `serviceId`, `file`, `line`, and `evidence`. Add `targetServiceId` when the destination service is known. Requests are linked after all analyzers finish. Unsupported protocols and ambiguous destinations remain external nodes with an unresolved reason.

Each analyzer process has a 120-second timeout and a 64 MiB response limit. Analyzers do not need to execute the target code. Add-ons run as trusted programs; design them to avoid executing code or build configuration read from the analyzed project.

## In-process TypeScript integration

Implement `LanguageAdapter` and pass it to `analyze(root, { adapters: [...] })`. Pass a `RequestResolver` in `resolvers` to connect addresses from custom RPC, IPC, or messaging protocols to the common graph. If a destination cannot be determined uniquely, return a `reason` rather than choosing a candidate as a confirmed edge.

Generated clients, GraphQL, and gRPC may require more than the caller's syntax to identify an implementation. Their analyzers should use evidence linking generated definitions or schemas to implementations, and distinguish resolved references from inferred relationships.
