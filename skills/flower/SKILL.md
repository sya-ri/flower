---
name: flower
description: Analyze application flows across screens, entry points, APIs, storage, and external systems with FLOWer. Use its source-backed JSON graph to investigate architectural boundaries and prepare refactoring proposals.
metadata:
  github-repo: sya-ri/flower
  github-path: skills/flower
  github-ref: refs/heads/main
---

# FLOWer

Use FLOWer to collect code evidence across application boundaries. Read JSON output for analysis; HTML reports are for human exploration. Make refactoring decisions using the evidence, source code, and the project's requirements.

## Select the installation and add-ons

Find an installed `flower` command, a checkout supplied by the caller, or `FLOWER_HOME`. A sibling FLOWer checkout can be used after verifying its Git origin. Run commands through that checkout's `mise.toml`; build it with `mise exec -- pnpm run build` when needed. FLOWer is not yet published to the npm registry, so do not substitute an unrelated registry package with a similar name.

For a linked Git worktree, use the absolute Git common directory to locate the original checkout before looking for a sibling FLOWer repository. Verify its origin before executing it.

The core has no built-in language or framework analyzers. Select optional add-ons from the target's manifests and imports:

| Evidence needed                                                | Add-on          |
| -------------------------------------------------------------- | --------------- |
| JavaScript / TypeScript symbols and source scopes              | `typescript`    |
| Python symbols and syntax metrics                              | `python`        |
| JSX / TSX component and callback references                    | `jsx`           |
| React hooks, state updates, callback paths, and router screens | `react`         |
| FastAPI routes, prefixes, and dependency injection             | `fastapi`       |
| SQLModel tables and model operations                           | `sqlmodel`      |
| SQLAlchemy tables and query references                         | `sqlalchemy`    |
| Python HTTP clients                                            | `python-http`   |
| Literal SQL in Python                                          | `python-sql`    |
| Hono routes, middleware, and typed RPC                         | `hono`          |
| Express routes and middleware                                  | `express`       |
| TanStack Router screens and server handlers                    | `tanstack`      |
| TanStack Query option factories and callbacks                  | `react-query`   |
| redux-saga workers and the actions dispatched to them          | `redux-saga`    |
| Generated Hey API HTTP operations                              | `hey-api`       |
| Platform fetch calls                                           | `fetch`         |
| Axios requests and instance defaults                           | `axios`         |
| Shared Web runtime values and standard API boundaries          | `web-platform`  |
| Node.js globals and typed runtime API boundaries               | `node`          |
| Selected installed dependency types and SDK method boundaries  | `npm-types`     |
| Cloudflare service bindings and RPC                            | `cloudflare`    |
| Drizzle schemas and table references                           | `drizzle`       |
| Literal SQL references                                         | `sql`           |
| HTTP destination matching after analysis                       | `http` resolver |

Run the language add-on before framework overlays, using the same source files and checkout. Run protocol resolvers after all analyzers. Executable commands belong in `addons` or `resolvers` in a temporary FLOWer configuration. Use trusted, installed executables; `--allow-addons` authorizes those commands to run. See the [add-on contract](https://github.com/sya-ri/flower/blob/main/docs/addons.md) when writing a configuration or another analyzer.

With separate executables, run `cloudflare` before `hono` so configured bound HTTP transports are available when client calls are analyzed. Composed TypeScript rules share preparation evidence. Include `react` for hook and state-update paths independently of `jsx` syntax analysis.

React callback props keep their captured JSX caller context. When investigating a shared function, include nodes with `callbackBinding: true` and a matching `callOwnerId`; trace those bindings to inspect the supplied callbacks. Formal callback input nodes alone do not select a caller's value. SDK callback types are not proof that a callback's implementation belongs to that SDK.

Match the Python interpreter to the syntax used by the target. `FLOWER_PYTHON` can select an interpreter explicitly. No target imports, build scripts, or application code need to execute for static analysis.

## Collect and query evidence

Keep generated artifacts outside the source checkout. Configure source projects and deployed services separately; supply public addresses and binding names only when supported by the target's configuration.

```sh
flower analyze /path/to/project --config /path/to/analysis-config.json --allow-addons --out /path/to/results/report.html --json /path/to/results/snapshot.json
flower inspect /path/to/results/snapshot.json
flower inspect /path/to/results/snapshot.json --unresolved
flower trace /path/to/results/snapshot.json node-id --direction down
flower trace /path/to/results/snapshot.json node-id --direction up
flower inspect /path/to/results/snapshot.json --node node-id
flower explore /path/to/results/snapshot.json --path src --limit 10
flower investigate /path/to/results/snapshot.json node-id --depth 4 --max-nodes 80 --max-edges 160
flower investigate /path/to/results/snapshot.json node-id --target destination-id
flower freshness /path/to/results/snapshot.json /path/to/project --config /path/to/analysis-config.json
```

From a source checkout, replace `flower` with `node /path/to/flower/dist/cli.js`. Add-on command arrays can similarly use `node /path/to/flower/addons/<name>/dist/cli.js`.

Read the relevant JSON subgraph rather than loading every node into the conversation. Start with `inspect` for data transformations and service coupling, then trace the entry point or API under investigation. `dataProcessing` includes each symbol's configured layer. Definitions and call sites have independent source locations. Verify important relationships against both locations.

Use `explore` when the caller is unknown. Review communication or storage paths grouped by caller and loop, then pass a `seed` to `investigate`. Source order and nearby timing facts are leads for review. Check the code before relating a timer to a particular call or claiming that calls execute in sequence.

Use `inspect --unresolved` to rank missing evidence by reason and affected files before choosing a source example to investigate. Uncaptured library handlers and dynamic application calls are different gaps. Cloudflare RPC uses caller-owned static binding metadata; verify environment selection and do not infer a target from a binding's spelling alone.

Define architectural lane names and depths separately from languages and runtimes. Assign projects to lanes, and use ordered `layerRules` for resource or project-specific placement. See [architectural lanes](https://github.com/sya-ri/flower/blob/main/docs/architecture.md#architectural-lanes). Report summaries and isolation settings do not remove evidence from JSON.

Use `--details` only when embedded source is needed. The default JSON and HTML omit source bodies. Read original files with the available source tools when investigating a particular implementation.

## Interpret the results

Prefer bounded `investigate` output before a full trace. Check `truncation`, freshness, and unknown execution contexts. `serviceDependencies` represents protocol traffic; `codeDependencies` represents source references. Placement lanes do not establish execution context. Timing facts do not prove request cancellation; SQL scopes do not establish physical database identity. See [investigation semantics](https://github.com/sya-ri/flower/blob/main/docs/investigation.md).

- `coverage` measures files processed, not execution paths proved. Inspect `diagnostics` and `unresolved` before making coverage claims.
- Dependency traversals do not cross `relation: "handoff"` edges, such as screen navigation or an Express `next()`. Query handoffs separately when the question is where execution moves next rather than what an entry point depends on.
- An edge's `invocation.conditions` keep each guard's `expression` and `references`. Use `inspect --condition <text>` to list every call a flag or predicate guards, with the APIs, screens, operations, and stores each branch reaches; `explore --condition` keeps only leads that reach a boundary. The graph itself still holds every branch.
- Preserve each edge's `evidence`, source span, and `confidence`. A callback registration, generated client URL, or configured default can support an inferred relationship without proving runtime behavior.
- Configuration defaults can be overridden. Check effective settings before treating a default address or route prefix as deployed behavior.
- An unresolved call means the selected analyzers could not establish the destination. Inspect the source and relevant configuration; add a general rule or an add-on when static evidence permits resolution.
- Client transformations and dependency counts are investigation leads. Check ownership, authorization, data availability, and performance requirements before proposing a server move or a new architecture.

Support proposals with paths, line numbers, the observed dependency, and the reason for the proposed boundary change. Distinguish code facts from architectural judgments. Read project documentation directly; do not expect the HTML to serve as an AI knowledge source.

Reanalyze after relevant edits and verify the checkout and configuration before comparing results. Use precise symbol tools for definition, reference, rename, and editing tasks. Avoid retrieving the same evidence through FLOWer, codegraph, and Serena when it adds no new information. Validate changes with the project's type checks and relevant tests.

Publish only reports from explicitly selected public sources. Keep private snapshots, captured source, and credentials out of repositories and public example sites.
