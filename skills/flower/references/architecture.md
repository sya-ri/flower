# Architecture

FLOWer separates source input, analyzer execution, graph traversal, and report rendering. The core contains no programming-language or framework rules. Optional packages own parsers, ecosystem discovery, framework registrations, storage extraction, and protocol matching.

For bounded evidence extraction, execution contexts, invocation facts, storage scope, and freshness, see [investigation semantics](investigation.md). These optional version-1 fields remain compatible with older snapshots.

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

An edge's `relation` states how its source relates to the destination. A dependency, the default, means the source uses the destination's behavior. A `handoff` means execution moves on to the destination without the source using its result, such as a screen opening another screen, a redirect, or a middleware passing a request on with `next()`. `trace`, `investigate`, `explore`, `inspect`, and viewer highlighting follow dependencies only, so an entry point never acquires the dependencies of the entry points it hands off to.

The coordinator discovers generic input paths using Git's ignore handling or directory traversal. Analyzers select extensions and may provide ecosystem-specific ownership and exclusion hints. Explicit configuration overrides hints. Input capture rejects files outside the root and files larger than `maxFileBytes` (1 MiB by default). `coverage` measures processed input files, not complete execution-path coverage.

Language add-ons run first. Overlays can reference earlier node identities without duplicating definitions. Protocol resolvers run after all languages and overlays, allowing callers and destinations from different languages to share one graph. Analyzer-provided destination scopes constrain resolver matches. Unsupported protocols, unmapped origins, and ambiguous destinations produce unresolved boundary nodes; only confirmed integrations are classified as external.

The viewer groups by source project or deployed service and traverses the same graph as the CLI. Collapsed display edges retain their original source-edge IDs. Unresolved destinations are drawn in the lane of the code that calls them, in a quiet frame below the owner whose calls reach them most often, so every caller does not point at one shared lane. Handoffs are hidden until the display settings show them; they are then drawn as separate arrows from the visible node whose dependencies reach the handing-off definition, and listed apart from callers and callees in the details. Definitions and call sites are independent. Source is displayed literally; the core has no syntax grammars. Reports omit source bodies unless explicitly requested and embed their assets for offline use.

## Architectural lanes

Define lane names and depths in configuration rather than assigning a fixed position to clients, servers, databases, or external systems. Equal depths share a horizontal position. Project placement applies first; matching `layerRules` apply in order, with the last match taking precedence. A rule may restrict itself to a project root, a graph kind, and node properties that must all be equal, such as `{ "kind": "store", "properties": { "database": "orders" } }` to give one database its own lane.

```json
{
  "layers": [
    { "id": "presentation", "name": "Frontend", "depth": 0 },
    { "id": "application", "name": "Backend", "depth": 1 },
    { "id": "persistence", "name": "Data", "depth": 2 },
    { "id": "integration", "name": "External systems", "depth": 2 }
  ],
  "projects": [
    { "root": "apps/client", "layer": "presentation" },
    { "root": "apps/service", "layer": "application" }
  ],
  "layerRules": [
    { "kind": "store", "layer": "persistence" },
    { "kind": "external", "layer": "integration" }
  ]
}
```

These names are examples, not reserved identifiers. Without lane definitions, the report orders observed layer labels by their dependencies. Unconfigured lanes follow configured lanes. Syntax metrics in `inspect.dataProcessing` retain each node's lane without assuming that a particular lane name means frontend work.

Large reports initially summarize each owner within a lane. Sidebar disclosure opens an owner's entry list without changing graph geometry or its viewport. Selecting an entry or search result reveals its own dependency paths and related resources; other owners remain summaries. The reset button restores the overview's saved position and scale. Hover highlights original dependencies across summaries and source entries. The isolation option hides nodes with neither incoming nor outgoing source edges, counting relationships through hidden methods. Self references alone do not count as a connection. Package and platform call boundaries (`runtime: "library"`) start hidden, and a settings option shows them; a boundary that names a network destination, such as an SDK's remote API, stays visible as an integration. These options change only the report; JSON evidence remains complete.

Analyzers can mark implementation bookkeeping with `properties.display: "detail"` so it appears with method detail rather than as a primary entrance.

## Interpreting evidence

Resolved symbol references identify known source definitions. Framework callbacks, generated clients, configured defaults, and protocol matching can support inferred relationships. Retain that distinction when investigating or making proposals. Settings defaults can be overridden at runtime; runtime behavior is not established by a static candidate edge.

Unresolved references include unsupported platform operations and external library calls as well as unknown application destinations. Inspect their reasons before treating the count as missing network or database paths. An overlay can replace generic fallback records, but explicit framework failures survive partial evidence.

`inspect.unresolvedByReason` ranks these reasons by occurrence count and includes the number of affected files and up to three source examples. `flower inspect snapshot.json --unresolved` returns this compact view without the full symbol inventory. Use an example's node ID with `inspect --node` or `trace` to investigate the surrounding paths; the snapshot retains every unresolved occurrence.

`inspect` reports syntax metrics, incoming and outgoing dependencies, client data transformations, and service coupling. A transformation count does not establish that work belongs on a server. Architectural changes also require requirements, ownership, authorization rules, and performance constraints.

When a pattern is missing, inspect the source and add an appropriate rule or another analyzer when sufficient static evidence exists. Dynamic dispatch and runtime registration can require additional configuration or other evidence. Do not invent connections to make a graph appear complete.

## Design references

- [Joern's CPG](https://docs.joern.io/code-property-graph/) informs the separation of common graph representation and analysis layers. FLOWer does not implement the full CPG specification.
- [SCIP](https://sourcegraph.com/docs/code-navigation/writing-an-indexer) informs source-occurrence and definition identity. References must not all be treated as calls.
- [Semgrep's dataflow design](https://docs.semgrep.dev/writing-rules/data-flow/data-flow-overview) informs retaining extraction limits and uncertainty.
- [CodeGraph](https://colbymchenry.github.io/codegraph/reference/cli/) can supply existing analysis through an add-on. Dedicated CodeGraph, SCIP, and Joern importers are not bundled.

Preserve the originating tool, extraction rule, source location, and confidence when importing other indexes. Check that indexes and source refer to the same checkout.
