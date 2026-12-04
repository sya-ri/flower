# Investigation evidence

Use JSON for AI investigations and standalone HTML for human exploration. Definitions and relationship occurrences have separate source spans. No command executes the analyzed application.

```sh
flower explore snapshot.json --branch loop --completion awaited
flower explore snapshot.json --path src/jobs --limit 10
flower investigate snapshot.json node-id --depth 4 --max-nodes 80 --max-edges 160
flower investigate snapshot.json node-id --target destination-id
flower investigate snapshot.json node-id --direction up --root /path/to/source
flower freshness snapshot.json /path/to/source --config analysis-config.json
```

`explore` finds starting points without a node ID. It groups captured communication and storage paths by caller and innermost recorded loop. When a branch is selected, its innermost occurrence defines the group instead. The first path edge gives the call site, direct result handling, and lexical guards. Later edges give one shortest captured route through up to three local calls to a boundary. Other destination paths may exist. Copy the group's `seed` and, optionally, a call's `target.id` into `investigate`.

Groups with more distinct source call sites appear first. Calls within a group appear in source order. Use `--branch`, `--completion`, or a workspace-relative `--path` to focus the list. Branch and completion filters match the labels recorded by the analyzer. `--condition` keeps calls under a guard whose tested expression mentions the given text, such as a flag key or a predicate name; the innermost such guard defines the group. `explore` lists only calls whose paths reach a captured communication or storage boundary within its bounded route, and its result carries a `note` when a condition matches none. Use `flower inspect snapshot.json --condition <text>` to list every guarded call instead. Each guard and branch whose expression or references mention the text lists its calls, navigations, and requests with their targets. It also lists the `apis`, `screens`, boundary `operations`, and `stores` their dependencies reach, with `counts` and the reached `services`. Navigation handoffs list their screens without following them. `--path`, `--limit`, and `--offset` page the guards in source order.

`flower inspect snapshot.json --reachability` follows every edge, handoffs included, from screens, module initialization, and routes that configured outside callers request. A route counts as `called` only when code reached this way requests it, so a request made by a function nothing calls does not count. The report lists `uncalled` routes with the requests that unreached code makes to them, and counts the requests made by unreached code. Missing evidence, such as an unresolved callback, can leave code unreached that does run. `functions.unreferenced` lists the functions nothing else links to: no call, registration, dispatch, or value read reaches them. These are candidates for unused code. Declarations the compiler writes (`compilerGenerated`) and those in files a code generator wrote (`generatedSource`), functions a library calls through a type it declares (`libraryOverride`), blocks that run with construction (`runsWithConstruction`), and stand-ins for values are not listed. A function that only excluded files such as tests use is listed, and one reached only through a gap, such as a dynamic call, may be listed although it runs. Each group's `completions` counts distinct call sites for each recorded result-handling label. `--in-loop` and `--awaited` remain shorthands for `--branch loop` and `--completion awaited`. `nextOffset` supplies the next page. Each group returns up to eight paths and eight timing facts and reports omitted counts.

Timing facts identify their owner and how they relate to the group. A `caller` fact belongs to the caller's definition. An `enclosing` fact belongs to a definition whose source span contains the caller. A `supplied` fact has a `suppliedAt` call site on a displayed path. Check how these values are used before inferring a deadline for a specific operation.

The command uses existing snapshot evidence without inspecting or returning source bodies. Old snapshots can still provide direct boundaries. Branch and completion filters require invocation metadata. Indirect paths require explicit invocation edges. Branches, repeated iterations, and results handled outside the captured expression may change execution order.

`investigate` writes bounded JSON to stdout: definitions, call sites, witness paths, inference, uncertainties, and relevant input fingerprints. Choose exact IDs from the snapshot or `inspect --node`. A target restricts one traversal direction to paths reaching that destination. Upstream and downstream traversal stay independent. Caller-bound callbacks and HTTP inputs retain separate IDs; a shared formal input does not select every caller's value.

Defaults are four edges of depth, 80 nodes, and 160 edges. Check `truncation` before treating an absent dependency as evidence. `--details` adds at most 20 lines and 1,200 characters per selected definition, from bodies already captured with `analyze --details`. Default bundles contain no bodies and never fetch current source.

## Execution and communication

`executionContexts` holds positive source witnesses independently of visual lanes and legacy `runtime` labels. Absent context means unknown. Multiple contexts can reach shared code. The core follows only explicit source invocations and never propagates a caller's environment through protocol edges or registrations.

TanStack distinguishes complete isomorphic builders' server/client branches and route options that can run in both environments. Server filenames supply inferred convention evidence. React Effects supply browser context. Hono, Express, FastAPI, and configured Cloudflare handlers supply server context. Missing evidence does not prove that code cannot execute elsewhere.

`inspect.serviceDependencies` counts explicit protocol traffic between services. `inspect.codeDependencies` separately counts source references crossing project ownership. A shared utility reference is not a network request. SDK boundaries keep `implementationCaptured: false` when bodies were not analyzed.

## Invocation and storage

TypeScript and Python calls retain direct await/return/discard/capture syntax and local branch spans. TypeScript guards also keep the tested `expression` on one line, with `expressionTruncated: true` when it is shortened, and the `references` it reads as written, such as `flags[Keys.Name]`, `Keys.Name`, and `isEnabled`. `sources` follows those references back up to two steps: a const's initializer, a value flowing in from a selector or prop, and the returns of a predicate the guard calls. A function passed to a call, such as `call(load)` or `run(ready ? a : b)`, shares that call's handling and guards, and each choice of a conditional is connected with its branch. A rendered JSX element records its guards with a `rendered` completion. A guard whose outcome the compiler's literal types decide records `constant: true` or `constant: false`; for example, `brand === "a" || brand === "b"` always holds when the brand's type is `"a" | "b"`, so its `else` branch never runs. The graph keeps such branches, so filter them when counting what can run. An earlier `if (test) return;` in an enclosing block adds an `after-exit` guard, since the call runs only when the test fails. When a helper returns one member of an object argument by testing another argument, as `pick(useMock)({ mock: a(), live: b() })` does with `on ? input.mock : input.live`, calls made for each member carry that argument as their guard. A call made by a generator's `yield` records `step.yield`, its position among the generator's yields, and `step.combined`, such as `all`, when one yield combines several effects. This does not prove eventual promise handling, response criticality, transaction order, or cancellation. Callback conditions exclude guards around their registration.

The Web platform add-on records standard `AbortSignal.timeout`, timer delays, and supported `Date.now() + duration` constructions. Finite caller-supplied values stay separate, with supplying locations. Dynamic values remain unknown. These facts do not prove that a request uses a signal or stops on expiry. Local methods with matching names are excluded.

SQL add-ons distinguish read sources and write destinations, quoted text, supported CTE scopes, and upserts, including `MERGE INTO target USING source`. They do not implement every SQL dialect. `databaseScope` separates source receivers; `databaseIdentityKnown: false` explicitly avoids claiming physical database identity. Equivalent sessions may remain separate resources.

Cloudflare R2 operations require configured ownership plus runtime or selected generated-binding provenance. The latter remains inferred. Captured helper calls can retain a forwarded bucket when all supplied origins agree; reassigned or opaque inputs remain uncertain. Bucket identities are scoped by deployment root. Duplicate bindings and captured binding writes do not select an arbitrary resource. Named deployment environments require explicit selection. Multipart acquisition is a possible write; individual part operations are not reconstructed.

## Freshness and reproduction

New snapshots record source and coordinator revisions, capture time, effective configuration/source selection, analyzer identities, and SHA-256 input fingerprints. Command arguments are fingerprinted, not serialized. Provenance contains no local roots, remotes, credentials, or source bodies.

TypeScript reports compiler configuration, project manifests, lockfiles, and selected generated declarations inside the root. Cloudflare reports configuration it reads. External installed dependencies and custom analyzer implementation files are outside file-freshness coverage: pin them separately. Adapters can supply implementation versions.

`freshness` reads saved inputs without running analyzers. It reports changed/added/removed inputs, optional explicit configuration comparison, and revision changes separately. Exit codes: 0 unchanged captured inputs, 2 changed evidence, 3 old snapshot without provenance. Unchanged covers recorded inputs, not every deployment or dependency. Capture rejects recorded inputs changed during analysis. Old version-1 snapshots remain readable.

Semantics follow the official [TanStack environment documentation](https://tanstack.com/start/latest/docs/framework/react/guide/environment-functions), [React Effect reference](https://react.dev/reference/react/useEffect), and [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).
