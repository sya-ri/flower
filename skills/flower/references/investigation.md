# Investigation evidence

Use JSON for AI investigations and standalone HTML for human exploration. Definitions and relationship occurrences have separate source spans. No command executes the analyzed application.

## Save and reuse split snapshots

Use `--json report.json` for a single file or `--json .flower/snapshot` for a split directory. An existing directory, a new extensionless path, or a path with a trailing separator selects directory output. In that mode, supply `--out` only when you also need an HTML report.

```sh
flower analyze /path/to/source --config analysis-config.json --allow-addons --json .flower/snapshot
flower freshness .flower/snapshot /path/to/source --config analysis-config.json
flower investigate .flower/snapshot "node-id"
flower convert snapshot.json --json .flower/snapshot
flower convert .flower/snapshot --json snapshot.json
```

Use a dedicated directory and exclude it from source discovery when it lives inside the target workspace. The manifest maps source files to content-addressed parts. Updating the same directory reuses unchanged parts and removes parts that are no longer referenced. Compare the manifest entries to see which files' graph evidence or input fingerprints changed. A normal analysis still runs the selected analyzers across their configured inputs, so it can capture changes that affect callers in other files. Conversion and queries only read saved analysis.

## Trace a screen or API to storage

Start here when investigating a known screen, endpoint, function, or store. Select [add-ons](addons.md#available-packages) for the source roots and the framework, transport, and storage relationships you want to follow. For example, use TypeScript, Hono, and Drizzle for an API implemented with those libraries.

```sh
flower analyze /path/to/source --config analysis-config.json --allow-addons --out /path/to/results/report.html
flower inspect /path/to/results/report.json --search "GET /api/servers" --path apps/api --limit 5
flower investigate /path/to/results/report.json "node-id" --direction down --depth 4
flower investigate /path/to/results/report.json "node-id" --direction up --depth 4
```

Use an exact ID from `matches` in place of `node-id`. Search matches captured labels without regard to case and lists exact matches first. When routes share a label, compare their source files and entry points. Public and admin routes can also share a service ID. Pass `nextOffset` as `--offset` for another page. Use `--target "destination-id"` to inspect the evidence between two known definitions. Use downstream traversal to find dependencies and upstream traversal to find captured callers affected by a change.

Read the definitions and the call sites along each relevant path. If `targetReached` is false, check the selected direction, depth, `truncation`, and unresolved calls. If the graph stops at a platform boundary, search for the downstream handler and confirm its registration in source or configuration. Report that boundary as a source-verified connection. Inspect navigation and redirect handoffs separately.

## Find performance improvements

Start with a directory if the caller is unknown. For example, inspect job processing for calls awaited inside a loop, then follow a lead to its destination. Omit the loop filter to look for repeated calls from a screen or handler.

```sh
flower explore snapshot.json --path src/jobs --branch loop --completion awaited --limit 10
flower investigate snapshot.json "seed-id" --target "destination-id"
```

Take the IDs from a lead's `seed` and a call's `target.id`. Use the call site and invocation metadata to verify how results are handled. Check request counts and timing in the running application to assess changes such as batching, caching, or moving work off the response path.

## Find unused code, classes, and API candidates

Check captured reachability and missing evidence together before removing a legacy class or route.

```sh
flower inspect snapshot.json --reachability
flower inspect snapshot.json --unresolved
flower inspect snapshot.json --search "LegacyExporter" --path src
flower freshness snapshot.json /path/to/source --config analysis-config.json
```

Check `functions.unreferenced` for captured functions, methods, and constructors with no incoming reference. For a class, also check its construction sites, static members, inheritance, and framework registrations in source. A class with implicit or uncaptured members needs direct source review.

Check `routes.uncalled` for APIs with no request from a reached caller. Review its listed requests from unreached code and check public clients, webhooks, or other external callers. Declare known outside callers in the [analysis configuration](addons.md#configure-analyzers). Before removing any candidate, check excluded tests, unresolved callbacks, and configured registrations. If the captured inputs changed, rebuild the snapshot.

## Find API improvements from front-end processing

Start from a screen that fetches a large list and then filters, sorts, or makes a second request per row. Look for a missing server operation, a missing query parameter, or response fields that could remove a follow-up request.

```sh
flower inspect snapshot.json --search "ServerList" --path apps/web --limit 5
flower investigate snapshot.json "screen-id" --target "api-id"
flower inspect snapshot.json --node "api-id"
flower inspect snapshot.json --contracts
```

Use the screen and API IDs from search or from the graph. If the API link is unresolved, check the client call, service address, and registered route in source. To discover transformation sites, filter `inspect` output to the front-end project before reading it. For example, with `jq` available:

```sh
flower inspect snapshot.json | jq '[.dataProcessing[] | select(.file | startswith("apps/web/")) | {id, file, line, dataTransforms}][:10]'
```

Read those source locations to see whether the code transforms fetched data or formats it for display.

Compare the requested inputs and current endpoint contract. Check `node.endpoint.inputs` in the route detail and the input evidence on its incoming request edges. `--contracts` compares those names when the endpoint has captured declarations and the caller supplies captured request evidence. An empty `endpoints` array means no input contracts were captured. If the endpoint is missing from `endpoints`, inspect the request construction and the route's validator or [OpenAPI contract](addons.md#api-contracts) directly. If it is present, check `undeclaredInputs`, `uncertainInputs`, and requests without input evidence. For a response change, read the response schema or handler alongside the fields the client consumes.

For each candidate, record the current call sites, the processing or request the change would remove, and where authorization and pagination should apply. For example, propose a server-side category filter when the client filters rows across paginated results, or return a summary field when each row currently needs a detail request. Check other consumers before changing an existing contract.

## Trace the effects of a feature flag

Before removing a flag such as `ENABLE_EXPORT`, find the calls and entry points each branch can reach.

```sh
flower inspect snapshot.json --condition ENABLE_EXPORT --path src --limit 10
flower explore snapshot.json --condition ENABLE_EXPORT --path src --limit 10
```

Compare the guard branches and their reached APIs, screens, operations, and stores in `inspect`. Use `explore` to focus on branches that reach communication or storage. Each lead shows one shortest path. Check the relevant edge kinds and source before identifying reads, writes, or deletion. On a snapshot with the `CLOUDFLARE_ENVIRONMENT` diagnostic, FLOWer used top-level settings without applying named Wrangler environment overrides. Read the flag's definition and effective environment settings before deciding which branch runs in production.

For work scheduled by a guarded call, look up the scheduled handler independently with `inspect --search` and investigate it as a second entry point. For example, trace a Durable Object's call to set an alarm and then trace the object's `alarm` handler. Check the call and handler in source even if there is no captured graph path between them. Check configuration, timing, and already scheduled work before reporting the effects of disabling a flag.

## Check where shared code executes

Before moving a helper or adding an environment-specific dependency, check whether there are captured browser and server callers. For example, start at a shared `loadCatalog` helper.

```sh
flower inspect snapshot.json --search "loadCatalog" --limit 5
flower inspect snapshot.json --node "node-id"
flower investigate snapshot.json "node-id" --direction up
```

Select the helper's ID. Read `executionContexts` and trace its incoming calls to the source evidence, such as a React Effect or an API handler. A shared helper can have several contexts. An absent context is unknown. Verify framework registrations and server/client boundaries in source when the graph ends early.

## Query behavior

`explore` finds starting points without a node ID. It groups captured communication and storage paths by caller and innermost recorded loop. When a branch is selected, its innermost occurrence defines the group instead. The first path edge gives the call site, direct result handling, and lexical guards. Later edges give one shortest captured route through up to three local calls to a boundary. Other destination paths may exist. Copy the group's `seed` and, optionally, a call's `target.id` into `investigate`.

Groups with more distinct source call sites appear first. Calls within a group appear in source order. Use `--branch`, `--completion`, or a workspace-relative `--path` to focus the list. Branch and completion filters match the labels recorded by the analyzer. `--condition` keeps calls under a guard whose tested expression mentions the given text, such as a flag key or a predicate name; the innermost such guard defines the group. `explore` lists only calls whose paths reach a captured communication or storage boundary within its bounded route, and its result carries a `note` when a condition matches none. Use `flower inspect snapshot.json --condition <text>` to list every guarded call instead. Each guard and branch whose expression or references mention the text lists its calls, navigations, and requests with their targets. It also lists the `apis`, `screens`, boundary `operations`, and `stores` their dependencies reach, with `counts` and the reached `services`. Navigation handoffs list their screens without following them. `--path`, `--limit`, and `--offset` page the guards in source order.

`flower inspect snapshot.json --reachability` follows every edge, handoffs included, from screens, module initialization, and routes that configured outside callers request. A request that names the fields it selects, such as a GraphQL operation, follows the field edges (`fieldPaths`) of what resolves it only along the selected fields; a type condition matches the type that has the field or a supertype of it. `fields.unselected` lists the field resolvers that do not run though what resolves a value they serve does, with the resolver and the path of fields leading to each: fields the schema serves that no reached request selects. A route counts as `called` only when code reached this way requests it, so a request made by a function nothing calls does not count. The report lists `uncalled` routes with the requests that unreached code makes to them, and counts the requests made by unreached code. Missing evidence, such as an unresolved callback, can leave code unreached that does run. `functions.unreferenced` lists the functions nothing else links to: no call, registration, dispatch, or value read reaches them. These are candidates for unused code. Declarations the compiler writes (`compilerGenerated`) and those in files a code generator wrote (`generatedSource`), functions a library calls through a type it declares (`libraryOverride`), constructors of classes such a library may build (`libraryImplementation`), blocks that run with construction (`runsWithConstruction`), members kept for tests to inspect, as `@visibleForTesting` or `@VisibleForTesting` marks them (`visibleForTesting`), private constructors that take and do nothing only to keep a class of static members from being instantiated (`preventsInstances`), and stand-ins for values are not listed. A function that only excluded files such as tests use is listed, and one reached only through a gap, such as a dynamic call, may be listed although it runs. Each group's `completions` counts distinct call sites for each recorded result-handling label. `--in-loop` and `--awaited` remain shorthands for `--branch loop` and `--completion awaited`. `nextOffset` supplies the next page. Each group returns up to eight paths and eight timing facts and reports omitted counts.

Timing facts identify their owner and how they relate to the group. A `caller` fact belongs to the caller's definition. An `enclosing` fact belongs to a definition whose source span contains the caller. A `supplied` fact has a `suppliedAt` call site on a displayed path. Check how these values are used before inferring a deadline for a specific operation.

The command uses existing snapshot evidence without inspecting or returning source bodies. Old snapshots can still provide direct boundaries. Branch and completion filters require invocation metadata. Indirect paths require explicit invocation edges. Branches, repeated iterations, and results handled outside the captured expression may change execution order.

`investigate` writes bounded JSON to stdout: definitions, call sites, witness paths, inference, uncertainties, and relevant input fingerprints. Choose exact IDs from the snapshot or `inspect --node`. A target restricts one traversal direction to paths reaching that destination. Upstream and downstream traversal stay independent. Caller-bound callbacks and HTTP inputs retain separate IDs; a shared formal input does not select every caller's value.

Defaults are four edges of depth, 80 nodes, and 160 edges. Check `truncation` before treating an absent dependency as evidence. `--details` adds at most 20 lines and 1,200 characters per selected definition, from bodies already captured with `analyze --details`. Default bundles contain no bodies and never fetch current source.

## Execution and communication

`executionContexts` holds positive source witnesses independently of visual lanes and legacy `runtime` labels. Absent context means unknown. Multiple contexts can reach shared code. The core follows only explicit source invocations and never propagates a caller's environment through protocol edges or registrations.

TanStack distinguishes complete isomorphic builders' server/client branches and route options that can run in both environments. Server filenames supply inferred convention evidence. React Effects supply browser context. Hono, Express, FastAPI, and configured Cloudflare handlers supply server context. Missing evidence does not prove that code cannot execute elsewhere.

`inspect.serviceDependencies` counts explicit protocol traffic between services. `inspect.codeDependencies` separately counts source references crossing project ownership. A shared utility reference is not a network request. SDK boundaries keep `implementationCaptured: false` when bodies were not analyzed.

## Invocation and storage

TypeScript, Python, Kotlin, and Dart calls retain direct await/return/discard/capture syntax and local branch spans, and Kotlin and Dart calls inside a lambda or closure that a collection function runs for each element sit in a `loop`. TypeScript guards also keep the tested `expression` on one line, with `expressionTruncated: true` when it is shortened, and the `references` it reads as written, such as `flags[Keys.Name]`, `Keys.Name`, and `isEnabled`. `sources` follows those references back up to two steps: a const's initializer, a value flowing in from a selector or prop, and the returns of a predicate the guard calls. A function passed to a call, such as `call(load)` or `run(ready ? a : b)`, shares that call's handling and guards, and each choice of a conditional is connected with its branch. A rendered JSX element records its guards with a `rendered` completion. A guard whose outcome the compiler's literal types decide records `constant: true` or `constant: false`; for example, `brand === "a" || brand === "b"` always holds when the brand's type is `"a" | "b"`, so its `else` branch never runs. The graph keeps such branches, so filter them when counting what can run. An earlier `if (test) return;` in an enclosing block adds an `after-exit` guard, since the call runs only when the test fails. When a helper returns one member of an object argument by testing another argument, as `pick(useMock)({ mock: a(), live: b() })` does with `on ? input.mock : input.live`, calls made for each member carry that argument as their guard. A call made by a generator's `yield` records `step.yield`, its position among the generator's yields, and `step.combined`, such as `all`, when one yield combines several effects. This does not prove eventual promise handling, response criticality, transaction order, or cancellation. Callback conditions exclude guards around their registration.

The Web platform add-on records standard `AbortSignal.timeout`, timer delays, and supported `Date.now() + duration` constructions. Finite caller-supplied values stay separate, with supplying locations. Dynamic values remain unknown. These facts do not prove that a request uses a signal or stops on expiry. Local methods with matching names are excluded.

SQL add-ons distinguish read sources and write destinations, quoted text, supported CTE scopes, and upserts, including `MERGE INTO target USING source`. They do not implement every SQL dialect. `databaseScope` separates source receivers; `databaseIdentityKnown: false` explicitly avoids claiming physical database identity. Equivalent sessions may remain separate resources.

Cloudflare R2 operations require configured ownership plus runtime or selected generated-binding provenance. The latter remains inferred. Captured helper calls can retain a forwarded bucket when all supplied origins agree; reassigned or opaque inputs remain uncertain. Bucket identities are scoped by deployment root. Duplicate bindings and captured binding writes do not select an arbitrary resource. Check named deployment environments independently when Wrangler applies overrides. Multipart acquisition is a possible write; individual part operations are not reconstructed.

## Freshness and reproduction

New snapshots record source and coordinator revisions, capture time, effective configuration/source selection, analyzer identities, and SHA-256 input fingerprints. Command arguments are fingerprinted, not serialized. Provenance contains no local roots, remotes, credentials, or source bodies.

TypeScript reports compiler configuration, project manifests, lockfiles, and selected generated declarations inside the root. Cloudflare reports configuration it reads. External installed dependencies and custom analyzer implementation files are outside file-freshness coverage: pin them separately. Adapters can supply implementation versions.

`freshness` reads saved inputs without running analyzers. It reports changed/added/removed inputs, optional explicit configuration comparison, and revision changes separately. Exit codes: 0 unchanged captured inputs, 2 changed evidence, 3 old snapshot without provenance. Unchanged covers recorded inputs, not every deployment or dependency. Capture rejects recorded inputs changed during analysis. Old version-1 snapshots remain readable.

Semantics follow the official [TanStack environment documentation](https://tanstack.com/start/latest/docs/framework/react/guide/environment-functions), [React Effect reference](https://react.dev/reference/react/useEffect), and [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).
