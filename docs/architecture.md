# Architecture

FLOWer separates source discovery, language analyzers, framework extraction rules, protocol resolution, graph traversal, and HTML output. The core does not require a browser application or HTTP.

```text
Source files
    |
Language analyzers + framework extraction rules
    | JSON
Common graph <---- protocol resolvers
    |-- JSON, trace, inspect --> AI agents and developers
    `-- Standalone HTML ------> Human readers
```

An analyzer can be written in any language. Choose its implementation language to suit the parser or existing tool output it uses. The built-in TypeScript analyzer uses the Compiler API; the Python analyzer uses `ast`. Executable analyzers connect through the same JSON protocol.

Entry points can represent screens, events, commands, jobs, or initialization code. Data stores are not limited to databases: analyzers can represent files and other storage resources as `store` nodes. API destinations carry a protocol, allowing additional matching rules for RPC, IPC, and messaging beyond HTTP.

## Design references

- [Joern's CPG](https://docs.joern.io/code-property-graph/) represents analysis from multiple languages in a common graph and adds analysis layers. FLOWer similarly separates language analysis, framework semantics, and connection resolution. It does not implement the entire CPG specification or include every AST and control-flow element in HTML reports.
- [SCIP](https://sourcegraph.com/docs/code-navigation/writing-an-indexer) connects symbols to source occurrences. FLOWer keeps definitions separate from call sites and uses columns to distinguish multiple calls on a line. Importers should not treat every reference as an actual call.
- [Semgrep's dataflow design](https://docs.semgrep.dev/writing-rules/data-flow/data-flow-overview) documents analysis trade-offs and missed results caused by unsupported constructs. FLOWer retains unsupported, ambiguous, and dynamic calls as unresolved and attaches evidence to inferred connections. Its results do not establish coverage of every execution path.
- [CodeGraph's CLI](https://colbymchenry.github.io/codegraph/reference/cli/) provides JSON output for symbols, callers, and callees. Existing indexes can be reused through an add-on that converts their output to the FLOWer format. Dedicated CodeGraph, SCIP, and Joern importers are not currently bundled.

When importing existing analysis, preserve the originating tool, extraction rule, confidence, and source location. Combining results must not conceal stale indexes or differences between analyzed checkouts.

## Current analysis coverage

| Analyzer or rule         | Supported patterns                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript / JavaScript  | Functions, methods, references through imports within the analyzed source, callback and JSX references, and syntax metrics                                                                          |
| Web rules for TypeScript | TanStack screens, loaders, and server handlers; static Hono / Express routes, mounts, factories returning a single router, and middleware; fetch; Hono RPC; service bindings; Drizzle; SQL literals |
| Python                   | Functions, methods, references through imports; static FastAPI routes, include_router, and Depends; httpx / requests; SQLAlchemy model references; SQL literals                                     |
| HTTP resolver            | Matching by configured service addresses, methods, paths, and path parameters                                                                                                                       |

GraphQL operations and resolvers, gRPC stubs and implementations, generated clients, reflection, dependency injection containers, and routes assembled at runtime need dedicated rules or analyzers. When static evidence cannot identify a unique destination, FLOWer does not connect an edge to a candidate implementation.

TypeScript uses each file's tsconfig for import resolution and loads only the selected source files into one compiler program. Dependency implementations and the full standard library are not added to the analyzed graph. This does not replace the project's type checks. Python uses its standard AST for static analysis; it does not provide name resolution equivalent to a type inference engine or language server.

`inspect` reports syntax metrics, incoming and outgoing dependency counts, client-side data transformations, and service dependencies. The presence of a data transformation alone does not establish that it belongs on a server. Refactoring proposals also require specifications, authorization rules, and performance requirements.
