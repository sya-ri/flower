# Architecture

FLOWer separates source input, analyzer execution, graph traversal, and report rendering. The core contains no programming-language or framework rules. Optional packages own parsers, ecosystem discovery, framework registrations, storage extraction, and protocol matching.

```text
Source inputs + configured ownership
    |
Optional language and framework add-ons
    | portable JSON evidence
Common graph <---- optional protocol resolvers
    |-- JSON, trace, inspect --> AI agents and developers
    `-- Standalone HTML ------> Human readers
```

Source projects and deployed services are independent scopes. Node identities refer to source definitions; edges retain the individual call-site span, extraction rule, and confidence. Entry points include screens, events, commands, jobs, and initialization code. Storage resources can include databases, files, and other persistent resources.

The coordinator discovers generic input paths using Git's ignore handling or directory traversal. Analyzers select extensions and may provide ecosystem-specific ownership and exclusion hints. Explicit configuration overrides hints. Input capture rejects files outside the root and files larger than 1 MiB. `coverage` measures processed input files, not complete execution-path coverage.

Language add-ons run first. Overlays can reference earlier node identities without duplicating definitions. Protocol resolvers run after all languages and overlays, allowing callers and destinations from different languages to share one graph. Unsupported protocols and ambiguous destinations retain unresolved evidence.

The viewer groups by source project or deployed service and traverses the same graph as the CLI. Collapsed display edges retain their original source-edge IDs. Definitions and call sites are independent. Source is displayed literally; the core has no syntax grammars. Reports omit source bodies unless explicitly requested and embed their assets for offline use.

## Interpreting evidence

Resolved symbol references identify known source definitions. Framework callbacks, generated clients, configured defaults, and protocol matching can support inferred relationships. Retain that distinction when investigating or making proposals. Settings defaults can be overridden at runtime; runtime behavior is not established by a static candidate edge.

`inspect` reports syntax metrics, incoming and outgoing dependencies, client data transformations, and service coupling. A transformation count does not establish that work belongs on a server. Architectural changes also require requirements, ownership, authorization rules, and performance constraints.

When a pattern is missing, inspect the source and add an appropriate rule or another analyzer when sufficient static evidence exists. Dynamic dispatch and runtime registration can require additional configuration or other evidence. Do not invent connections to make a graph appear complete.

## Design references

- [Joern's CPG](https://docs.joern.io/code-property-graph/) informs the separation of common graph representation and analysis layers. FLOWer does not implement the full CPG specification.
- [SCIP](https://sourcegraph.com/docs/code-navigation/writing-an-indexer) informs source-occurrence and definition identity. References must not all be treated as calls.
- [Semgrep's dataflow design](https://docs.semgrep.dev/writing-rules/data-flow/data-flow-overview) informs retaining extraction limits and uncertainty.
- [CodeGraph](https://colbymchenry.github.io/codegraph/reference/cli/) can supply existing analysis through an add-on. Dedicated CodeGraph, SCIP, and Joern importers are not bundled.

Preserve the originating tool, extraction rule, source location, and confidence when importing other indexes. Check that indexes and source refer to the same checkout.
