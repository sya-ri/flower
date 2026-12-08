# Add-ons

FLOWer's core has no language parsers, framework rules, package-marker heuristics, or default protocol resolvers. Add-ons contribute portable evidence through a versioned JSON protocol. Their implementation language is independent of the analyzed language.

- [Available packages](#available-packages) lists what each bundled analyzer or resolver captures.
- [Configure analyzers](#configure-analyzers) and [compose TypeScript rules](#compose-typescript-rules) show how to run them.
- [Analyzer protocol](#analyzer-protocol) and [resolver protocol](#resolver-protocol) describe interfaces for add-on authors.

## Configure analyzers

Install the required add-ons and put their executables on PATH. From a source checkout, replace an executable name with a command array such as `node /path/to/flower/addons/typescript/dist/cli.js`.

```json
{
  "addons": [
    {
      "id": "typescript",
      "command": ["flower-typescript"],
      "extensions": [".ts", ".js", ".mts", ".mjs"],
      "discovery": true
    },
    { "id": "jsx", "command": ["flower-jsx"], "extensions": [".ts", ".tsx", ".js", ".jsx"] },
    { "id": "react", "command": ["flower-react"], "extensions": [".ts", ".tsx", ".js", ".jsx"] },
    { "id": "hono", "command": ["flower-hono"], "extensions": [".ts", ".tsx"] },
    { "id": "drizzle", "command": ["flower-drizzle"], "extensions": [".ts"] },
    { "id": "fetch", "command": ["flower-fetch"], "extensions": [".ts", ".tsx", ".js"] }
  ],
  "resolvers": [{ "protocol": "http", "command": ["flower-http"] }],
  "projects": [{ "root": "app", "runtime": "browser", "layer": "client" }],
  "services": [
    { "name": "api", "root": "service", "addresses": { "http": ["https://api.example"] } }
  ],
  "exclude": ["generated/**"]
}
```

Run language and syntax analyzers before framework overlays. The TypeScript executable selects plain script inputs; the JSX executable adds JSX / TSX support through the shared compiler backend. JSX inputs also include imported plain scripts so symbol references remain connected. Run protocol resolvers after every analyzer; the coordinator handles this ordering. Declare callers outside the analyzed sources, such as a native app or a payment provider's callback, with `externalCallers: [{ "name": "native app", "routes": ["GET /native/**", "/callbacks/**"] }]`. A pattern with a method matches `METHOD path`; one without matches the path alone. Each matching route records the callers' names in `properties.externalCallers`, and `inspect --reachability` treats it as an entry point. Explicit project roots override discovery hints. Set `discoverProjects: false` to keep only the configured project roots; discovery hints still supply their exclusions and test patterns. Files belong to their deepest configured service root. A service can cover multiple projects, and projects outside every configured service receive a default service.

Use `includeFiles: ["generated/routes.ts", ".flower/helpers.ts"]` to select exact source files that Git ignores or that live under a dot directory. Generate files with the target project's matching tool version before analysis. Exclusions, extension selection, file-size limits, and workspace boundaries still apply. Missing files remain visible as source-read diagnostics. TypeScript discovers metadata such as `.flower/tsconfig.emit.json` independently of source selection. Explicit `exclude` globs apply to package manifests and compiler configuration in Git and non-Git workspaces.

Discovery skips source files larger than 1 MiB and reports them as `FILE_TOO_LARGE` diagnostics. Set `maxFileBytes` to a larger byte count when generated inputs, such as API contracts, exceed this limit. The snapshot records a raised limit so `freshness` rediscovers the same inputs.

Use `generated: ["**/*.gql.dart"]` to name files a code generator writes but that stay analyzed, such as GraphQL operation bindings. Their nodes carry `generatedSource: true`, so `inspect --reachability` does not list their unused members as unused code. A file whose first lines say it is generated may be marked by its add-on without this setting.

An add-on's discovery hints can supply `testPatterns` for its ecosystem. Add workspace-specific test globs with the same configuration key. Set `includeTests: true` to disable test exclusions while retaining ordinary `exclude` globs. The snapshot records the effective selection for `freshness`.

A `replace` or `replaceAll` callback on a string with a regular expression literal receives the match and its capture groups as strings, although the standard declarations type them as `any`; other callback inputs keep their declared types. TypeScript uses each source scope's `tsconfig` compiler libraries, including explicit `lib` and `noLib` settings. Calls resolved to these declarations appear as `STANDARD_LIBRARY_CALLS` diagnostics rather than unknown application calls. Library implementations are not captured, and framework rules still extract HTTP or storage evidence before this classification. Dependency implementation files are never loaded through this mechanism.

Declared external imports and Node built-ins appear as library boundary nodes with `implementationCaptured: false`. These edges identify a dependency, not its internal behavior. Workspace packages, missing relative imports, computed members, and opaque factory returns remain unresolved. Middleware registration also retains source callbacks as separate inferred paths. Framework overlays take precedence when they can extract a more specific API or storage relationship. A function that returns a function literal, as a curried function does, has a `typescript-returned-function` reference to it, so tracing from the outer function reaches what the returned function does. Type arguments given to a function value, as in `make(env)<Item>(input)`, do not break the chain. A function exported under another name, as in `export { implementation as publicName }`, keeps its declared name as its label and records the exported names in `properties.exportedAs`. A library boundary for the same function uses the exported name, so compare the two through that property.

Callable SDK values can retain their selected declaration owner and an immutable factory's source occurrence. A function literal passed straight to a library call receives the library's own callbacks when the parameter's function type comes from the same declaration package, as with `Future((reject, resolve) => …)`. These calls reach `runtimeProvidedInput` boundaries named by the parameter position. Parameters typed by the application, and standard library calls other than the native Promise executor, keep their gaps. A library function typed to return its function argument's own type, such as `debounce<F>(fn: F): F & { clear(): void }`, returns a wrapper of that argument. Calls through the wrapper reach a `returned callable` boundary of the library, also when a class field holds the wrapper and every assignment to the field is visible. Writes to `this` inside another class count only when that class directly extends the field's class. A framework rule that resolves the call to the wrapped function, as React does for `useCallback`, keeps the source implementation instead. An application callback field does not become a library implementation just because its type comes from a dependency. Such inputs still need source value-flow evidence.

A function that nothing calls, registers, or otherwise links may still be read as a value, as an option a library calls (`retry: shouldRetry`) or a member of an object a hook returns (`{ onSave: save }`) is. Such a read adds an inferred `reference` edge with evidence `typescript-value-reference` from the code reading it: a function written in place is read by the function holding it, and a named one wherever its name is read. Importing, exporting, and naming a function in a type do not read it. Functions that already have a link get no such edge.

Reflective access to a verified SDK receiver can retain a method capability. A computed member stays marked `memberNameKnown: false`, with reference edges to candidate SDK methods; it does not claim an exact method name. Binding creates a reference, while an invocation creates a call edge. SDK-typed callback fields, shadowed intrinsics, and receivers with captured method overrides remain unresolved.

Declaration providers may restrict ambient types to workspace project roots with `projects`. This prevents separate Workers with the same `Env` interface name from merging their bindings. The Cloudflare executable reads existing `worker-configuration.d.ts` files beside Wrangler configurations; generate these with the target project's normal `wrangler types` command before analysis. FLOWer does not run generators or capture declaration bodies in the graph.

An object rest element, such as `rest` in `({ label, ...rest })`, supplies each member the pattern did not take out by name. Array destructuring reads the positions of an array literal, including one a source function returns, as in `const [value, setValue] = useCustom()`. A hole or a position past the end reads `undefined`, and a spread hides the positions after it. A call that spreads a fixed-length tuple, such as `field(...args)` with `args: [string, string]`, supplies exactly that many arguments, so later parameters read the arguments after the spread or are omitted. An element access whose key is typed as at most eight string or number literals selects each corresponding member. `a ?? b` and `a || b` resolve to the left operand's values, with an absent left value falling through to the right operand. A call through `const schedule = requestAnimationFrame || function (callback) { … }` is also a caller of the source fallback, whose parameters receive its arguments. A `switch` with a `default` clause returns only from its clauses when each one returns or falls through and no `break` leaves it. A static member name also selects a member declared under a computed key that evaluates to it. Neither computed-member fallback applies when captured writes may replace the member. A write through a key that is not static, such as `acc[key] = [item]`, may replace any one member at that depth. It does not replace the methods of the value stored there, so `acc[key].push(item)` still reaches the array method. A numeric key, or a key typed as a number, names an array position, so `parts[index] = value` leaves `parts.join` intact. An element access whose key is not a static string still selects a computed member when both keys are built from the same inputs by the same source helpers and string builtins, such as `base[setter]` reading `[setter]: fn` from a factory called with the same key. Unbound inputs stay symbolic for this comparison; keys that differ or cannot be followed leave the gap. When a call's return value is resolved, the callee's formal inputs bind to that call's arguments, so a shared helper that returns or forwards its input does not mix values supplied by other callers. Source callback inputs follow captured call arguments, defaults, immutable object members, forwarding functions, and source factories. Bindings retain their supplying caller so shared functions do not join unrelated callers. Unknown arguments, opaque spreads, and reassigned aliases retain unresolved evidence.

Runtime discriminant guards narrow captured object alternatives. Direct property assignments retain callback candidates, while unknown overrides remain gaps. Private native Set registrations connect possible listener callbacks to iteration; escaping collections do not establish a complete registration set.

Commands run without a shell. Because configuration can name executables, execution requires `--allow-addons`. Inspect the configured commands before enabling them. The core never executes analyzed application code or build configuration.

Each executable analyzer invocation has a 120-second limit. Set `timeoutMs` in its `addons` entry to change the limit for discovery and analysis requests. Use `flower analyze --progress` to follow phases and add-on progress on stderr while stdout retains the JSON summary. Library callers can pass `onProgress(message)` to `analyze`. Synchronous in-process work runs on the caller's thread, so use an executable add-on for a process-level time limit.

Set `addons[].maxResponseBytes` to raise the default 64 MiB response limit for large snapshots. Progress output includes a warning at 80% of this limit. For a TypeScript workspace that exceeds Node's heap, start the add-on with Node directly and put `--max-old-space-size=<MiB>` before its script. Choose a limit that fits the machine's available memory.

## Compose TypeScript rules

Select installed rules, declaration providers, and compiler libraries inside a single TypeScript adapter to share compiler programs and source analysis. Each repeatable `--rules`, `--declarations`, or `--libraries` argument selects a `module#export`. Use an absolute JavaScript filename or a filename relative to the analyzed workspace when package resolution is unavailable. To run from a checkout on Windows, invoke `node` and pass the absolute path of `addons/typescript/dist/cli.js` before those arguments.

Use the exact name exported by the add-on's built `dist/index.js`. For a React and TanStack Router front end calling a Hono API on Cloudflare, common rule selections are `jsx/dist/index.js#jsxRules`, `react/dist/index.js#reactRules`, `tanstack/dist/index.js#tanstackRules`, `cloudflare/dist/index.js#cloudflareRules`, `hono/dist/index.js#honoRules`, and `fetch/dist/index.js#fetchRules`, each under the FLOWer checkout's `addons/` directory. Add `drizzle/dist/index.js#drizzleRules` when tracing into Drizzle. Include `.ts` and `.tsx` in the adapter's extensions and keep the shared workspace packages that the two applications import in scope.

```json
{
  "addons": [
    {
      "id": "typescript",
      "command": [
        "flower-typescript",
        "--rules",
        "/tools/flower/addons/express/dist/index.js#expressRules",
        "--rules",
        "/tools/flower/addons/axios/dist/index.js#axiosRules",
        "--rules",
        "/tools/flower/addons/fetch/dist/index.js#serverHttpRules",
        "--declarations",
        "/tools/flower/addons/node/dist/index.js#nodeDeclarations",
        "--rule-options",
        ".flower/http.json"
      ],
      "extensions": [".ts", ".tsx", ".js", ".jsx"],
      "discovery": true,
      "timeoutMs": 300000
    }
  ],
  "resolvers": [{ "protocol": "http", "command": ["flower-http"] }],
  "services": [{ "name": "inventory", "root": "services/inventory" }]
}
```

The rule selections load trusted analyzer modules. `--rule-options` reads JSON keyed by the exact `module#export` string and passes each selected value to that rule factory. Omit this flag when the rules use their defaults.

## Python type evidence

The Python adapter uses parameter and variable annotations, concrete return signatures, and supported container element types to identify receiver methods. Source-owned methods contribute inferred call edges. Standard interfaces and stub-declared classes, functions, and methods contribute boundary evidence with the declaration location. Dynamic dispatch, ambiguous types, and missing declarations can still leave calls unclassified. The HTTP and storage rules identify their resources independently.

Pass `--stub-root <directory>` to `flower-python`, or pass `{ stubRoots: [directory] }` as the second argument to `createPythonAdapter`. Each path is absolute or relative to the analyzed checkout. Use a Python import root, such as the directory containing `example_sdk/__init__.pyi`. Repeat the option for additional roots. FLOWer reads the declarations as text without installing packages or executing them. Put one definition per import module across the roots to avoid ambiguous declarations.

Stub-backed evidence includes the declaration's SHA-256 and line number. Stubs inside the checkout also appear among the snapshot's freshness inputs. Pin external stub roots separately when reproducing an analysis.

## Server HTTP clients

The `fetch` executable includes recognition of Got calls, verb shortcuts, and `extend({ prefixUrl })`, as well as Undici's `request` and `Client` or `Pool` requests. A composed adapter can select `serverHttpRules` for these server clients, `fetchRules` for global `fetch`, and `axiosRules` for Axios. Select the HTTP resolver and configure service addresses to link known HTTP origins to captured routes. Opaque options and destinations remain visible as boundary evidence.

To model a request through a client SDK, supply an array of contracts to `serverHttpRules` in the rule options file. This example models the imported `client.post({ service, path })` call. The `service` value must match a configured service name, and `path` must start with `/`. Set either a fixed `method` or a `methodProperty` to read the verb at the call site. `argument` defaults to `0`, and omitting `member` matches a call to the export itself.

```json
{
  "/tools/flower/addons/fetch/dist/index.js#serverHttpRules": [
    {
      "module": "example-transport",
      "export": "client",
      "member": "post",
      "serviceProperty": "service",
      "pathProperty": "path",
      "method": "POST"
    }
  ]
}
```

For a captured client, replace `module` with a workspace-relative `file` and name the export from that file. Set `call` to the one-based invocation stage for a curried client. A `pathFrom` pattern such as `*.platforms.{service}.endpoints.{operation}` matches the syntax of the value under `pathProperty`. It replaces `serviceProperty`, identifies the configured deployment and logical operation, and leaves the runtime URL opaque. The pattern is matched through const aliases and destructuring of the configured object. Filling a placeholder with `replace` or `replaceAll`, or appending a sub-path with a template or `+`, keeps the operation. `pathFrom` can also list several patterns, and the first matching pattern applies. A pattern without `{operation}`, such as `*.platforms.{service}.baseUri`, names a service's base URL. The path appended to it becomes the operation, with `{param}` for unknown parts. A spread such as `...(flag && { query })` in the request data leaves the keys it does not declare readable.

## Store contracts

Select `storeContractRules` from the `typescript` add-on to model a storage client whose declarations are missing or do not describe the store behind it, such as a cache or session client. Supply an array of contracts in the rule options file. Each contract names the client's package in `module`, the store node in `store`, and the operation of each client method in `operations`. An operation is `read`, `write`, or `delete`. A `*` in a method name matches any characters, such as `get*`, and an exact name takes precedence over a pattern. The value calling the method can be the imported value, or a value an untyped import creates and source functions or reassignments return. Each matched call becomes an `inferred` edge to the store with `configured-store-contract` evidence. Later applications of a curried method call, such as `client.read(key)(options)`, complete the same operation. `storage` defaults to `key-value`. The store belongs to the workspace root rather than to the project of any client, and calls to it are not counted as code dependencies between projects.

```json
{
  "/tools/flower/addons/typescript/dist/index.js#storeContractRules": [
    {
      "module": "example-cache",
      "store": "cache",
      "operations": { "get": "read", "set": "write", "del": "delete", "save*": "write" }
    }
  ]
}
```

## API contracts

Select `flower-openapi` with the `.json`, `.yaml`, and `.yml` extensions to read OpenAPI 3 and Swagger 2.0 documents as data. Each declared operation becomes an `api` node with an HTTP `endpoint`, `sourceRole: "contract"`, and `implementationCaptured: false`. The node records declared inputs in `endpoint.inputs`: parameters by location, and request body members whose nested names join property names with dots. Array items are transparent in these names. `$ref` pointers, `allOf`, `oneOf`, and `anyOf` are followed; members of alternatives are all listed. A reference may point into another captured JSON or YAML file by a path relative to the referring document, and an operation declared in another file is located there. Referenced files count as analyzed; references to files that are not captured are not read. Raise `maxFileBytes` for large documents.

The contract stands in for an implementation that FLOWer cannot analyze, such as a service written in an unsupported language. The HTTP resolver links requests to these nodes like any other captured route. Combine contract nodes with captured routes only when they describe different services, because duplicate routes within a service remain ambiguous.

Select `openapiFetchRules` from `flower-openapi-fetch` in a composed TypeScript adapter to record [openapi-fetch](https://openapi-ts.dev/openapi-fetch/) requests. The rule recognizes clients produced by `createClient` from `openapi-fetch`, their uppercase verb methods, and `request(method, path, init)`. A literal absolute `baseUrl` prefixes the path; otherwise the path stays relative. Paths keep their `{name}` templates. A custom `fetch` option receives the `Request` each client call builds, so the request it forwards reaches an `openapi-fetch::createClient fetch` receiver with `requestAddressKnown: false`; the destinations stay recorded at the client call sites. Select `fetchRules` in the same adapter for this.

Requests carry `supplied` inputs: the members of `params.query`, `params.path`, `params.header`, `params.cookie`, and `body`. The rule reads object literals, spreads, conditional values, source values supplied by captured callers, the returned values of source functions, and source callbacks passed to array `map` and `flatMap` before falling back to compiler types. A type proves its required members only. Each unknown scope is recorded in `supplied.opaque` with its `location` and, below the top level, the `name` of the member whose own presence or nested members are unknown. Optional members of a declared type, untyped values, and computed keys produce these scopes rather than claiming a member is absent.

A request linked to an HTTP route also supplies each path parameter whose segment its address fills, such as the `{param}` a string template leaves; a segment that keeps the route's own `{name}` template is filled only by an explicit path input. Routes with catch-all segments are not filled this way.

`flower inspect <snapshot.json> --contracts` compares each contract-backed endpoint with its linked requests. `unusedInputs` lists declared inputs that no request supplies while every request's location is known. `uncertainInputs` lists the remaining declared inputs that an opaque scope might cover. `undeclaredInputs` lists supplied members that the contract does not declare, with their request locations. `uncalled` lists `api` nodes without linked requests. Candidate links are counted separately and do not prove usage.

## Next.js route handlers and pages

Select `nextRules` from `flower-nextjs` in a composed TypeScript adapter to record [App Router route handlers](https://nextjs.org/docs/app/api-reference/file-conventions/route). Each `GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `PATCH`, or `OPTIONS` export of an `app/**/route.*` or `src/app/**/route.*` module becomes an `api` node connected to its handler. Route groups and parallel-route slots are omitted from the path, private `_` folders are not routes, dynamic segments become `{name}`, catch-all segments become `{name+}`, and optional catch-all segments become `{name*}`.

The default export of each `page.*` module below `app` becomes a `screen` node labeled with the same route path, so the screen is a root that reaches the requests its page makes. The screen also renders the default exports of the `layout.*` and `template.*` modules in its own segment and every parent segment, and those of the boundary modules there that render in place of the page: `loading.*`, `error.*`, `global-error.*`, `not-found.*`, `global-not-found.*`, `forbidden.*`, `unauthorized.*`, and `default.*`. A page in a private `_` folder is not a screen.

`Link` elements from `next/link`, `push` and `replace` calls on the router that `useRouter` from `next/navigation` or `next/router` returns (or the `next/router` default export), and `redirect` / `permanentRedirect` calls from `next/navigation` add `navigation` handoff edges to the page screens their locations match. Locations are read as React Router locations are, including an `href` object's `pathname`. A location that is the current `usePathname()` opens no other screen. A path that starts with `/` and that no page renders is a GET request handed off to the HTTP resolver, so a link to a route handler reaches it; an absolute URL leaves for another site. Neither is recorded as a gap.

A [`proxy.*`](https://nextjs.org/docs/app/api-reference/file-conventions/proxy) or `middleware.*` module at the project root or directly under `src` becomes an `entrypoint` with `entrypoint: "nextjs-request-interception"`, connected to its `proxy` or `middleware` export, or to its default export. The framework runs it before matched requests, so nothing in the sources calls it. Likewise, the `register` and `onRequestError` exports of an [`instrumentation.*`](https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation) module, and the `onRouterTransitionStart` export of an `instrumentation-client.*` module, there become entry points with `entrypoint: "nextjs-instrumentation"`.

The default export of an `error.*` or `global-error.*` module receives the runtime's `reset` and `retry` callbacks, so calls to them become `runtime-callback-input` boundaries. The file convention establishes these inputs, so application annotations on the props are accepted. A callback input contract with an empty `providers` list expresses such a convention; destructured parameters supply their named members.

Modules at the project root, directly under `src`, or below `app` or `pages` are entries the framework may load. A component in any other module that no analyzed module imports never renders, so calls inside it are `UNREACHED_CALL` diagnostics. Non-component functions there, such as scripts and tool configuration, stay possible roots.

The HTTP resolver matches `{name+}` against one or more remaining segments and `{name*}` against zero or more. When a specific route and a catch-all route both match, the specific route wins.

Express, Hono, and Next.js answer a HEAD request with the GET route, so their GET routes carry `httpHeadServed: true`. The HTTP resolver links a HEAD request to such a route unless a HEAD route matches.

A `next()` call in an Express handler adds a `handoff` edge to the handler that follows it in each registration chain the handler belongs to. Each route already depends on every handler of its own chain, so a middleware shared by many routes does not make one route depend on another route's handlers. A factory that chooses its handler with a conditional registers both choices. Response methods that return the response, such as `status` and `set`, keep a chained call like `res.status(404).json(body)` a Response call.

An Express `res.redirect([status,] location)` with a path or absolute URL becomes a GET request with `relation: "handoff"`: the client moves on to the route it matches instead of the handler depending on it. A boundary request with this relation that no route matches leaves the analyzed system, so it adds no boundary node or unresolved record.

## Gateway rewrites

Pass `--rewrite-config rewrites.json` to `flower-http`, or pass the rewrites array as the third argument to `createHttpResolver`. A source template can capture named path segments and a terminal `{rest*}` tail. A new variable in the destination describes a segment supplied by the gateway. Set `origin` to the gateway's exact origin for absolute URLs. Rules without an origin accept relative requests or a captured path after an opaque URL base.

```json
{
  "rewrites": [
    {
      "from": "/{region}/api/{channel}/{version}/{lang}/{rest*}",
      "to": "/{channel}/{version}/{tenant}/{region}/{lang}/{rest*}",
      "service": "backend"
    }
  ]
}
```

Enable `--suffix-match` or the fourth argument of `createHttpResolver` to inspect candidate links when a prefix or a requested segment is unknown, including segments left unresolved after a gateway rewrite. The resolver requires compatible verbs and at least two matching literal path segments. It retains every compatible route as a `candidate` edge and keeps the original request gap, with a separate reason when more than one route matches.

## Kotlin compiler evidence

FLOWer reads Kotlin through evidence the Kotlin compiler records while the target's own build compiles it, as the Python add-on reads Python through Python's own parser. The compiler resolves calls, overloads, extension functions, inferred types, and interface implementations, so the add-on does not reimplement Kotlin's resolution. FLOWer never runs the build.

Build the compiler plugin with the same Kotlin version as the target, then compile the target with the plugin applied. `mise.toml` pins the version used for this checkout.

```sh
mise exec -- sh addons/kotlin/plugin/build.sh
./gradlew -I /path/to/flower/addons/kotlin/gradle/flower.init.gradle.kts \
  -Pflower.plugin=/path/to/flower/addons/kotlin/plugin/build/flower-kotlin-plugin.jar \
  -Pflower.output=/path/to/evidence :app:compileKotlin --rerun-tasks
```

The init script adds the plugin to every Kotlin compile task after the build script has configured it, so the plugin loads after the compiler plugins the build adds with `-Xplugin` and records the code their IR extensions generate, such as validation checks injected into `init { }` blocks. A build that adds a compiler plugin later than that, such as from a task action, hides that plugin's generated code from the evidence. Each module writes one evidence file with its source digests, classes and their annotations, declarations, and calls. Declarations record their visibility, and property initializers their value when it is a constant. Classes record their properties with their types and the properties they override. Declarations the compiler or a compiler plugin writes, such as delegated members, data class and enum members, and serializers, are marked `generated`. A callable reference such as `items.map(::upper)` records a reference to the function it names, not a declaration for the adapter the compiler generates around it. Calls to local functions and to the accessors of local delegated properties, such as `val useCase by inject()`, name the declarations recorded for them, and `init { }` blocks are marked as blocks. A call records its resolved target, static argument types, constant arguments such as a route path built from `const val`s, and the lambdas it receives. A string template whose value is not constant is recorded as its parts: literal text, a parameter of the enclosing function, or an unknown expression. Generated sources, such as KSP or SQLDelight output, are compiled too, so calls into them stay resolved even though the files are not captured.

Each call also records how the expression around it uses its value (`returned`, `discarded`, or `captured`) and the guards around it inside its declaration: `then` and `else` for `if`, `case` and `default` for `when`, `short-circuit-&&`, `short-circuit-||`, and `short-circuit-?:` for the right operand of `&&`, `||`, and `?:`, `loop` for the body of `for`, `while`, and `do`, and `catch`. A statement that leaves its block when a test holds adds an `after-exit` guard to the statements after it, which run only when it did not: an `if` with one tested branch that returns, throws, breaks, continues, or calls a function returning `Nothing` such as `raise(…)` or `error(…)`, while its `else` does not; an elvis such as `value ?: return`, or a safe call such as `value?.let { return … }` of `let`, `run`, `also`, or `apply` whose lambda leaves, whose guard text is the value tested for null; and the preconditions `require`, `check`, `requireNotNull`, `checkNotNull`, and Arrow's `ensure` and `ensureNotNull`, whose guard text is the tested argument. Declarations the compiler writes record no guards. A lambda records the guards where it is passed, with a `loop` when a standard library function over collections, sequences, or strings, such as `map`, `forEach`, or `associateBy`, runs it for each element, and `repeat` does too; `buildList` or `getOrPut` run their lambdas once. A call inside a lambda that has no node of its own becomes an edge of the enclosing declaration, so its `invocation` joins the lambda's guards before its own. Calls made through `?.` carry no guard for the null test.

Select `flower-kotlin --index <workspace root>=<evidence directory>`. The workspace root is the directory that the build root corresponds to, such as `.` or `service`. A captured file whose digest differs from the compiled one reports `KOTLIN_EVIDENCE_STALE`, and its evidence is ignored; a captured file without evidence reports `KOTLIN_EVIDENCE_MISSING`.

Named functions, constructors and accessors with bodies, and property initializers that call something become nodes. Calls inside a lambda belong to the enclosing declaration unless a rule promotes the lambda. A call to an overridden declaration reaches each override through an inferred `dispatch` edge. Nodes of generated declarations carry `compilerGenerated: true`, and functions that override a declaration outside the analyzed sources, which the library calls through the type it declares, carry `libraryOverride: true`. Each constructor of a class runs its `init { }` blocks, whose nodes carry `runsWithConstruction: true`; a constructor that calls nothing itself still becomes a node to reach them. The constructor of a class whose functions, or those of its source superclasses, carry `libraryOverride: true` becomes a node too, and reaches each of those functions, such as a provider's `onAuthenticate` or a converter's `deserialize`, through an inferred `callback` edge, because the library the instance is handed to calls them; `equals`, `hashCode`, and `toString` are left out. Constructing the class in the sources, using an `object`, or a container such as Koin building it reaches them. Such a constructor carries `libraryImplementation: true`, since code outside the sources, such as generated code or a service loader, may construct the class. An enum entry's constructor arguments run as the entry's initializer when the enum loads, so its node carries `runsWithConstruction: true`, as does the constructor of an entry with a body, and reading the entry reaches it. Referring to a property as `Type::property` reads it as well. Reading a property that a source class declares without an initializer or getter node, such as a constructor property of a data class, reaches a node for the property at the declaring class with evidence `kotlin-property-read`, whichever module compiled the class; the node carries `compilerGenerated: true`, since the compiler writes the default accessor. Such a read is never a library boundary. Reading a property also reads the initializers and getters of the properties the sources declare to override it, and an initializer or getter overriding a library's property carries `libraryOverride: true`. Calls inside a lambda count as calls of the declaration holding it, so an initializer whose value is a lambda, such as `val condition = { check() }`, becomes a node that reading the property reaches. Using an `object` reaches its constructor. Declarations without a source position, such as a compiler plugin's hint functions, carry `compilerGenerated: true`. Calls into `kotlin`, `kotlinx.coroutines`, `java`, and `javax` are standard API boundaries; other dependency calls reach library nodes.

Rules use `--rules module#export` and `--rule-options`, as for the TypeScript adapter. `--extension .sq` assigns additional files to the adapter.

- `ktorRules` from `@flower-code-analysis/ktor` turns Ktor routing into `api` nodes. Paths accumulate through nested `route` lambdas and through calls to functions that register routes, so `route("/a") { items() }` prefixes the routes that `fun Route.items()` registers. Each handler lambda gets its own node, which the declaration registering the route reaches through a `callback` edge with evidence `ktor-route-registration`, as it would reach the calls of a lambda that keeps no node of its own. The edge leaves the `api` node alone, so only requests make a route called. Plugins installed with `Route.install` reach the routes around which they are installed, including through a function that receives the routes as a lambda; `Application.install` reaches every route of the same application: the routes that a module on `Application`, one no captured source calls, reaches through its calls. In a workspace with several servers, the plugins of one server do not reach the routes of another; a route or an install that no module reaches keeps every application plugin. Routes outside every `routing { }` keep `prefixKnown: false`. A module on `Application` that no captured source calls is loaded by the server's configuration or an embedded server, so it becomes the target of an `entrypoint` node with `entrypoint: "ktor-application-module"`. Installing a plugin runs the configuration lambda passed to `install`.
- `sqldelightRules` from `@flower-code-analysis/sqldelight` connects calls to a generated `<File>Queries` method to the labeled statement of `<File>.sq` and its tables. Select the `.sq` extension so the files are captured; the package comes from the path below `sqldelight/`. The `.sq` files of one source root, the directory ending in `sqldelight`, make one database, so a table one file creates is the table another file uses. Store nodes record the root as their `database`. `{ "databases": [{ "root": "app/src/main/sqldelight", "name": "main" }] }` names a root, matched as a suffix of its path; roots with the same name, such as several services on one database, share their tables.
- `ktorClientRules` from `@flower-code-analysis/ktor` turns Ktor client calls such as `client.get(url)`, `client.post(url) { … }`, and `client.request { url(…); method = HttpMethod.Delete }` into HTTP requests. The URL may be a constant, a string template, or a parameter of the enclosing function, which takes the values its callers pass. Template parts that are not known become `{param}` segments, and an address whose origin is unknown, such as one built from a configured base URL, starts with `{origin}`. A call into code that the evidence covers but the workspace does not capture, such as an API client generated into `build/` and compiled with the project, sends the requests made inside it, with the arguments of that call. A rewrite of `flower-http` can then name the service those paths belong to. Such a request also carries the called function's name as its `logicalOperation`, since API client generators name functions after the contract's operations; when the address alone does not decide the route, as with a path built entirely from an argument, the HTTP resolver matches the one operation whose `operationId` has that name and whose method and path fit the request. Each request carries `supplied` inputs for contract checks: the constant keys of `parameter(…)` and `header(…)` in its builder, and the properties of the class `setBody(…)` sends when the kotlinx.serialization compiler plugin generated its serializer, under their `@SerialName`, with the members of nested serializable classes and collection elements joined by dots and `@Transient` properties left out; a sealed type sends the members of any of its serializable subtypes. Other headers are recorded as unknown, since client plugins and default requests add headers to every request, and so is a body or member whose class has no generated serializer, or every carrier when the builder is passed in from elsewhere. A function or class that fetches URLs only data supplies, such as a probe of image URLs or a client of a sidecar whose URL comes from configuration, can name the system serving them: `{ "destinations": [{ "declaration": "com.example.ImageProbe", "label": "Image host" }] }` makes a request inside that declaration, its members, or their lambdas, whose path is entirely unknown, reach an external node with that label instead of remaining unresolved.
- `komapperRules` from `@flower-code-analysis/komapper` connects Komapper calls whose arguments have an entity's metamodel type `_Entity` to the table named by `@KomapperTable`. A SQL template given to `fromTemplate` or `executeTemplate` as a constant reaches the tables its SQL reads and writes. `{ "database": "name" }` names the database of the store nodes. A project whose templates are loaded at run time can supply their SQL with a rule of its own that sets the argument's `value` in `prepare`.
- `libraryContractRules` from `@flower-code-analysis/kotlin` turns calls on configured client packages into external systems or stores. A `{name}` placeholder captures one package segment, and subpackages belong to the same system. `clients` lists the simple names of the classes whose methods reach the system, with `*` for any text; only a method called on an instance of one of them then reaches it, so getters and builders of request and response models and static factories such as `builder()` stay library calls. A contract that matches calls into analyzed sources, such as another module of the same build, reports `LIBRARY_CONTRACT_COVERS_SOURCES` once, since what those sources call is no longer followed; exclude the sources or narrow the contract. A declaration annotated with a `VisibleForTesting` class carries `visibleForTesting: true` and is not listed as unreferenced.

```json
{
  "/tools/flower/addons/kotlin/dist/index.js#libraryContractRules": [
    { "package": "com.example.sdk.services.{name}", "label": "SDK {name}", "clients": ["*Client"] }
  ]
}
```

- `serializationRules` from `@flower-code-analysis/kotlinx-serialization` connects a library call that names a `@Serializable` source class as a type argument, such as `call.receive<Request>()`, `respond<Response>(…)`, or `Json.decodeFromString<Value>(…)`, to the serializer the [serialization compiler plugin](https://github.com/Kotlin/kotlinx.serialization/blob/master/docs/serializers.md) generated for it: the `serialize` and `deserialize` of its `$serializer` object and its companion's `serializer()`. The library finds the serializer through the type, so the class's constructor and the validation in its `init { }` blocks are reached from the call, and nested serializable classes through the serializers that one uses.

## Dart analyzer evidence

FLOWer reads Dart through evidence the Dart analyzer records with the project's own package configuration, as the Kotlin add-on reads compiler evidence. The analyzer resolves calls, extension methods, constructors, tear-offs, overrides, and constant values, so the add-on does not reimplement Dart's resolution. FLOWer never runs the project.

Run `flutter pub get` or `dart pub get` in the project first, then record with the same SDK. `--include` limits recording to directories below the root; generated files there, such as `*.g.dart`, are recorded even when the project's analysis options exclude them from linting.

```sh
cd /path/to/flower/addons/dart/recorder && dart pub get
dart run bin/record.dart --root /path/to/app --out /path/to/evidence.json --include lib
```

Select `flower-dart --index <workspace root>=<evidence file or directory>`. As for Kotlin, a captured file whose digest differs reports `DART_EVIDENCE_STALE` and is ignored, and a captured file without evidence reports `DART_EVIDENCE_MISSING`.

An argument records the parameter it is passed to, its literal value, the parts of a string interpolation, the parameter of the calling function it passes on, and the recorded call it is; an argument reading a final local variable stands for the variable's initializer.

Each call also records how the code around it uses its value (`awaited`, `returned`, `discarded`, or `captured`) and the guards around it inside its declaration: `then` and `else` for `if` statements, collection `if` elements, and `? :`, `case` and `default` for `switch` statements and expressions, where a `_` case is the default, `short-circuit-&&`, `short-circuit-||`, and `short-circuit-??` for the right operand of `&&`, `||`, `??`, and `??=`, `loop` for the body of `for`, `while`, and `do`, also inside collection literals, and `catch`. A statement that leaves its block when a test holds adds an `after-exit` guard to the statements after it, which run only when it did not: an `if` whose branch returns, throws, rethrows, breaks, continues, or calls a function returning `Never` while its `else` does not, and `value ?? (throw …)`, whose guard text is the value tested for null. A closure records the guards where it is passed, with a `loop` when a `dart:core` or `dart:collection` member such as `map`, `where`, `forEach`, or `List.generate`, `Future.forEach` or `Future.doWhile`, or a `package:collection` extension such as `mapIndexed` or `firstWhereOrNull` runs it for each element. A closure passed to a constructor, such as a widget's `onPressed`, is a callback the new object keeps and runs later, so it records none of the guards around its registration. One passed as an `itemBuilder` or `separatorBuilder`, or as the builder of Flutter's `SliverChildBuilderDelegate`, runs once for each item, so it records a `loop` instead. As for Kotlin, a call inside a closure without a node of its own becomes an edge of the enclosing declaration whose `invocation` joins the closure's guards before its own, and calls made through `?.` carry no guard for the null test.

Functions, methods, constructors, and accessors become nodes, and so do variable initializers that call something. A top-level `main` is an entry point. Calls inside a closure belong to the enclosing declaration unless a rule promotes the closure. A member reaches each override through an inferred `dispatch` edge, and a member that overrides a library's member carries `libraryOverride: true`. Reading a variable reaches its initializer. An enum value, such as `information('information')`, is a static initializer that calls the enum's constructor with the arguments written after its name, so reading the value reaches the constructor, and reading the enum's `values` reads every value; the language provides `values`, so its node carries `compilerGenerated: true` and is never listed as unreferenced. An object pattern such as `Menu(:final route?)` reads the getters its fields name. A torn-off constructor, as in `parse(Item.fromJson)`, is referenced, and an index such as `query['key']` calls its operator. A constructor that writes no `super(…)` or `this(…)` initializer calls its superclass's constructor. A redirecting factory, as `factory Edge.start() = _Start;`, calls the constructor it names. An assignment, compound assignment, or increment calls the setter it writes, such as `tab.index = 1`. A member annotated `@visibleForTesting` carries `visibleForTesting: true`, and a private constructor that takes nothing and does nothing, such as `const Util._();`, carries `preventsInstances: true`; neither is listed as unreferenced. The recorder marks files whose first lines say a code generator wrote them (`// GENERATED CODE - DO NOT MODIFY BY HAND`, `DO NOT EDIT`, `@generated`), and their nodes carry `generatedSource: true`. Constructing a source class reaches the members of the class and its source superclasses that override a library's member, such as a widget's `build` or a provider's `create`, because the library calls them. Calls into `dart:` libraries are standard API boundaries; other package calls reach library nodes.

- `autoRouteRules` from `@flower-code-analysis/auto-route` turns auto_route route configurations into `screen` nodes. A route written inside its parent's `children` extends the parent's path, `:name` parameters become `{name}`, and each screen renders the page its generated route's `page` builds. Building a generated route, as code does to push, replace, or redirect to it, adds a `navigation` handoff edge from the building code to the screens that render that route's page. A `navigatePath`, `pushPath`, `replacePath`, or named-path call with a static path adds the edge to the screens whose full path matches it with the most literal segments. A route opens its `initial: true` child with it, so the parent's screen has a `navigation` handoff edge to the child's.
- `dartHttpRules` from `@flower-code-analysis/dart-http` turns `package:http` requests into HTTP requests. The URL is read from a literal, an interpolation, a final local variable, or `Uri.parse` of one, also inside a source helper that returns a `Uri`; a helper's parameters take the values its callers pass. Other interpolated parts are unknown segments, and an address whose origin is unknown starts with `{origin}`, which the HTTP resolver matches with `--suffix-match`. A function that fetches URLs only data supplies, such as an image loader given URLs from a response, can name the system serving them: `{ "destinations": [{ "declaration": "package:app/images.dart#ImageLoader", "label": "Image host" }] }` makes a request inside a declaration with that ID prefix, whose path is entirely unknown, reach an external node with that label instead of remaining unresolved.
- `libraryContractRules` from `@flower-code-analysis/dart` turns calls into configured packages, such as a vendor SDK, into edges to the system they reach, named by the called member: `[{ "library": "package:analytics_sdk", "label": "Analytics" }]`. Exclude the package's sources from the workspace so the requests it makes inside are not analyzed again. A contract that matches calls into recorded sources reports `LIBRARY_CONTRACT_COVERS_SOURCES` once, since what those sources call is no longer followed.
- `gqlRules` from `@flower-code-analysis/gql` turns constant `DocumentNode` values built from the `gql` AST, as graphql_codegen and ferry generate them, into nodes named after their operations. Each root field an operation selects becomes a `graphql` request whose method is the operation type and whose address is the field name; aliases do not change it. The request carries the fields selected below it as `selection`, with fragment spreads replaced by the fragment's fields under its type condition, as inline fragments are. When a spread names a fragment the document does not define, the request carries no selection.

## GraphQL

`flower-graphql` from `@flower-code-analysis/graphql` resolves `graphql` requests to endpoints with the same operation type and root field. Servers declare such an endpoint as an `api` node whose `endpoint` is `{ protocol: "graphql", method: "query", path: "field" }`.

- `koinRules` from `@flower-code-analysis/koin` reaches what [Koin annotations](https://insert-koin.io/docs/reference/koin-annotations/definitions) define: the constructors of classes annotated `@Single`, `@Singleton`, `@Factory`, `@Scoped`, `@KoinViewModel`, or `@KoinWorker`, and functions with those annotations, such as providers in a `@Module` class. The Koin container builds and calls them, so each project gets an `entrypoint` node `Koin definitions` with `entrypoint: "koin-definitions"` that reaches them.
- `graphqlKotlinRules` from `@flower-code-analysis/graphql-kotlin` turns every function of a graphql-kotlin `Query`, `Mutation`, or `Subscription` implementation into such an endpoint, renamed by `@GraphQLName` and skipped with `@GraphQLIgnore`. The schema generator calls the functions of the types a field returns as field resolvers, so the field's function reaches the public functions of the type it returns, and each of those reaches the resolvers of the type it returns in turn. A type is followed into the types of its public properties and into its source subtypes, which an interface or union field may return, and serves the functions its source supertypes implement, as an interface's default methods. Only public functions are fields. A property marked `@GraphQLIgnore` is not followed, and neither are the functions of an enum, a value class, or a class that `SchemaGeneratorHooks.willGenerateGraphQLType` names as `Type::class`, which the schema serves as an enum, a scalar, or a type of the hook's choosing, nor `equals`, `hashCode`, and `toString`. Each edge to a field resolver carries `fieldPaths`: the paths of fields from the value its source resolves to the field, with the schema names of the type that has each field and of its supertypes, renamed by `@GraphQLName`. A `getValueFromDataLoader`, `getValuesFromDataLoader`, or `getDataLoader` call with a constant name reaches the `getDataLoader` of each `KotlinDataLoader` whose `dataLoaderName` is that constant.

## Available packages

Choose the language packages for the selected source roots. Add framework or runtime rules for
relationships the investigation needs and a resolver for each protocol it must link across services.
The evidence column describes captured patterns. Inspect unresolved calls for patterns that need
additional source, declarations, or configuration.

| Package                 | Evidence                                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `typescript`            | TypeScript / JavaScript functions, methods, import references, function callbacks, syntax metrics, and package scopes             |
| `python`                | Python AST symbols, source scopes, and syntax metrics                                                                             |
| `kotlin`                | Kotlin declarations, resolved calls, overrides, and library boundaries from compiler evidence                                     |
| `dart`                  | Dart declarations, resolved calls, overrides, framework callbacks, and library boundaries from analyzer evidence                  |
| `jsx`                   | JSX / TSX component and callback references                                                                                       |
| `react`                 | Imported React hooks, immutable state setters, reducers, effects, returned callback references, and React Router screens          |
| `fastapi`               | FastAPI routers, route prefixes, handlers, and injected dependencies                                                              |
| `ktor`                  | Ktor routes, nested route prefixes, route functions, installed plugins, and client requests from Kotlin evidence                  |
| `graphql-kotlin`        | graphql-kotlin root fields and the field resolvers of the types they return, from Kotlin evidence                                 |
| `koin`                  | Koin annotation definitions built and called by the container, from Kotlin evidence                                               |
| `kotlinx-serialization` | Generated serializers of the classes library calls name as type arguments, from Kotlin evidence                                   |
| `gql`                   | Operations of constant Dart gql documents and the root fields they request                                                        |
| `auto-route`            | auto_route screens with nested paths, the pages they render, and the navigations opening them                                     |
| `dart-http`             | package:http requests and the URLs built through `Uri.parse` and source helpers                                                   |
| `sqlmodel`              | SQLModel table declarations and model reads / writes                                                                              |
| `sqlalchemy`            | SQLAlchemy table declarations and query model references                                                                          |
| `python-http`           | httpx / requests clients and HTTP operations                                                                                      |
| `python-sql`            | Table references in literal SQL passed to Python query functions                                                                  |
| `hono`                  | Hono routes, middleware, router factories, and typed RPC                                                                          |
| `express`               | Express routes and middleware                                                                                                     |
| `tanstack`              | TanStack Router screens, loaders, and server handlers                                                                             |
| `react-query`           | TanStack Query and Mutation callback registrations and option factories                                                           |
| `redux-saga`            | Worker sagas taken for literal action types and the dispatched actions that run them                                              |
| `hey-api`               | Declared operations in clients generated by Hey API                                                                               |
| `openapi-fetch`         | openapi-fetch client requests and the parameter and body members they supply                                                      |
| `zustand`               | Store state creator inputs and store API operations                                                                               |
| `nextjs`                | Next.js App Router route handlers, page screens, navigations, and request interception                                            |
| `openapi`               | OpenAPI and Swagger JSON or YAML operations as contract endpoints with declared inputs, across referenced files                   |
| `fetch`                 | Platform fetch, Request / URL constructors, immutable aliases, clones, and static method overrides                                |
| `axios`                 | Axios request aliases, callable instances, static defaults, and source URL builders                                               |
| `web-platform`          | Optional compiler declarations and explicit standard API boundaries for Fetch values, streams, encoding, crypto, and cancellation |
| `node`                  | Optional Node.js and Undici declarations, standard API boundaries, and typed request / response methods                           |
| `npm-types`             | Selected installed dependency declarations, package versions, and typed method boundaries                                         |
| `better-auth`           | Better Auth middleware context and supported provider lookups through captured plugin configuration                               |
| `milkdown`              | Milkdown schema extension and node-view callback inputs from selected dependency declarations                                     |
| `cloudflare`            | Caller-owned service bindings, WorkerEntrypoint and Durable Object calls, and configured R2 bucket operations                     |
| `drizzle`               | Drizzle schemas and resolved or inferred table references                                                                         |
| `sql`                   | Table references in literal SQL passed to TypeScript query functions                                                              |
| `sqldelight`            | SQLDelight generated query calls, labeled `.sq` statements, and their tables                                                      |
| `komapper`              | Komapper queries reaching the tables of their entity metamodels and constant SQL templates                                        |
| `discord`               | Registered REST transports and API defaults from selected @discordjs/rest declarations                                            |
| `workbox`               | Same-origin navigation Request inputs registered with NavigationRoute                                                             |
| `http`                  | HTTP request matching by configured service, method, address, and route parameters                                                |
| `graphql`               | GraphQL request matching by operation type and root field                                                                         |

Select a Python interpreter that supports the target's syntax. The `python` add-on uses the interpreter on PATH or `FLOWER_PYTHON` and runs it with isolated `-I -S` options.

The Python add-on follows unambiguous source class aliases, single-base method lookup, and statically initialized module receivers. Standard API evidence can follow native values through stable local or module bindings, documented standard-library constructors and return types, and dominating builtin `isinstance` checks. The checks establish a standard interface, and a captured override retains its implementation edge. With Python 3.11 or later, the add-on uses PEP 621 dependencies in each source project's `pyproject.toml` to show external library boundaries when the normalized distribution name matches the import. Workspace dependencies and local or direct references still need captured source or additional evidence.

The SQLModel add-on connects typed session executions to the tables in captured statements, including simple statement aliases and sessions yielded by annotated context managers. A captured `select` receiver also identifies supported [SQLAlchemy statement builders](https://docs.sqlalchemy.org/en/20/core/selectable.html) as library calls. Statement-builder edges describe query construction. Literal table identity stays separate from physical database identity.

Analyzers may record `callBoundaries` with the source location, owning node, target label, and evidence. Use `standard-api` for a standard declaration or a proven native receiver. Use `runtime-destination` when source evidence identifies the runtime input that supplies the destination. Protocol analyzers can express the same evidence as `runtimeDestinationEvidence` on a request. A resolver may attach `applicationEvidence` when a missing destination belongs to the analyzed application. Calls with insufficient evidence remain unclassified.

Select `web-platform` when a shared Web runtime supplies standard APIs not included in the target's compiler libraries. It uses TypeScript's bundled worker declarations and retains source occurrences as library boundaries. It does not add browser document APIs, replace network destination extraction, or resolve shadowed application methods. A composed adapter can receive `webPlatformLibraries` as its third argument; separate executables merge the same evidence through the add-on protocol.

Select `node` for Node.js globals and typed runtime values. Its installed `@types/node` and `undici-types` declarations provide compiler evidence without installing or executing target dependencies. A composed adapter can receive `nodeDeclarations` as its fourth argument. These declarations do not count as captured application source, and standard boundary nodes explicitly retain `implementationCaptured: false`.

The Cloudflare executable selects its own public Worker runtime declarations. Composed adapters can include `cloudflareDeclarations` with their declaration providers. Project-generated environment files are not required; binding ownership and destinations still come from each caller's deployment configuration.

Select dependency declarations explicitly with `flower-npm-types --package hono --package @tanstack/react-router`, or use `--from-manifest` to select the runtime dependencies declared by workspace projects. The executable also accepts repeatable `--rules module#export` selections and `--rule-options`, with the same meaning as for `flower-typescript`, so framework rules and selected dependency types share one compiler run. The add-on follows installed declaration references, records package versions, and keeps missing selections visible as `DEPENDENCY_TYPES_MISSING`. It never installs packages or imports their implementations. For a checkout with unavailable private packages, install the required public packages at their matching versions in a separate directory and pass that directory with `--dependency-root`. Verify the recorded versions against the target's lockfile. Unresolved calls with evidence of an untyped import use `missing-dependency-types:<module>`. Composed adapters can use `npmDeclarations(...).declarations` as declaration providers.

Pass `--cache /path/to/flower-types.json` to reuse declaration resolution across runs. The cache validates the files and directories inspected by the compiler, including missing candidates, package metadata, lockfiles, and selected declarations. Keep the cache local because it contains machine-specific dependency paths.

## State stores

Select `zustandRules` from `flower-zustand` in a composed TypeScript adapter, or run `flower-zustand`, which also selects the installed `zustand` declarations. The rule recognizes state creators passed to `create`, `createStore`, `createWithEqualityFn`, and the `persist`, `devtools`, `subscribeWithSelector`, `combine`, and `immer` middlewares. zustand calls a state creator with `set`, `get`, and the store API, so calls to them and to the API's `setState`, `getState`, `getInitialState`, and `subscribe` become `runtime-callback-input` library boundaries. See the [`createStore` reference](https://zustand.docs.pmnd.rs/apis/create-store).

Selectors passed to `useStore` (directly or through `useShallow`) and the results of `get()` and `getState()` read the object the state creator returns. Members selected from them resolve to the creator's values, including spread slice creators, so calling a selected action reaches its source implementation. Selectors built by factories, such as `const select = selectField("image")`, are followed with their factory arguments, so a selector's `state[key]` read with a computed key selects the matching state member. Slice creators are followed with their call arguments, so computed keys built from those arguments by source string helpers and pure string builtins such as `toUpperCase`, `slice`, and `replace` evaluate exactly; an unknown part leaves the key unknown. A store argument that resolves to a captured factory call, directly or through the `value` of a React context provider read with `useContext` or `use`, selects that store's creator; otherwise creators whose state type matches the selector's input type are used.

Runtime callback inputs follow a rest parameter's elements, array destructuring from it, and source functions that every captured caller passes the same input, including slice creators called with `(...args)`. When several registrations forward the same input, such as one slice spread into several stores, the input keeps every supplying parameter, so a `get()` forwarded through the shared slice reads each store's own state. A forwarded input still requires the registered parameter's type to come from the selected declarations. Callers that disagree, opaque spreads, and mutated aliases retain their gaps.

Select `reduxSagaRules` from `flower-redux-saga` for [redux-saga](https://redux-saga.js.org/docs/api/). A worker registered with `takeEvery`, `takeLatest`, `takeLeading`, `throttle`, or `debounce` for literal action types runs for each `dispatch` or `put` of an action with one of those types. Its action parameter, which follows the extra arguments of the registration, receives those actions. `yield take(type)` resumes with them too. Functions run by `call`, `fork`, or `spawn` receive the arguments that follow them, together with those of their direct source calls. This applies only when the function is not also passed elsewhere as a value and no effect spreads its arguments.

## Boundary extraction

A handler built by a module-level factory call, such as `export const GET = handler({ search })`, runs as the entry it is registered for. `connectHandlers` calls `adopt(node, entry)` for such a call, so callbacks and other module-level evaluation inside it belong to that entry instead of to module initialization. When several entries adopt the same expression, it stays with module initialization.

Composed TypeScript rules can expose source-backed function values with `resolveValue(node, path)`. The language adapter preserves their targets and supplying callers through ordinary source helpers. Hono uses this for registered middleware's `Next` function, and React uses it for hook-returned callbacks. Conflicting rule results do not establish a value.

A rule can also implement `unreached(node)` to explain why the code holding an otherwise unresolved call never runs from the analyzed sources. The adapter asks only for calls it would record as `dynamic-call` gaps and reports an explained call as an `UNREACHED_CALL` diagnostic instead. React and Next.js use this for components that cannot render from the analyzed sources, because nothing there supplies their props or context. Only references in analyzed files count, so a component used only from excluded files, such as stories, is unreached.

The optional Better Auth add-on recognizes documented `createAuthMiddleware` context operations. The Milkdown add-on recognizes previous-schema and node-view position callbacks, and renderers supplied by an unmodified imported preset schema. These rules require both a verified registration API and selected SDK declarations. SDK-shaped application props and customized or untraceable render functions remain unresolved. See the [Better Auth hook contract](https://better-auth.com/docs/concepts/hooks) and [Milkdown utility contracts](https://milkdown.dev/docs/api/utils).

Captured Better Auth provider-map plugins retain SDK methods and earlier source overrides as inferred candidates in registration order. Opaque preceding plugins, mutated inputs, and mixed application invocations preserve gaps; a provider type alone does not establish a runtime implementation.

Their standalone executables select the framework's installed declaration packages automatically. Use `--dependency-root /path/to/dependency-cache` when analyzing a separate clean checkout. Runtime dependency files and package scripts are not executed. Callback bodies also invoked by application code retain `mixed-runtime-callback-input` gaps until both input sources can be established.

React follows callback props and nested action objects across captured JSX usages, immutable aliases, prop defaults, ordered spreads, `memo` / `forwardRef` wrappers, and captured literal `lazy` imports, including named mappings and rejection fallbacks. A function given as the only expression child, as in `<List>{(item) => …}</List>`, is the `children` prop. Other element children replace a `children` attribute and are not callables. `prop ?? fallback` and `prop || fallback` call the supplied prop, and they call the fallback only for usages that omit it. A spread of `flag && { … }` supplies only the members its object declares, so props given before it keep their values unless the object may replace them. A prop read from an immutable object by a computed key, as in `onSend={SEND_BY_KIND[kind]}`, holds each member the key's literal-union type can select; a key the compiler does not narrow to literals stays unresolved. Props that only JSX usages supply are also values for ordinary source flow, so a hook argument or a `useRef` initialized from a prop keeps the implementations callers supply. Unknown overrides and reassigned aliases remain unresolved. Bindings are attached to their supplying caller, so shared components do not connect unrelated screens to each other's APIs. Hook-returned setters and dispatch functions keep explicit React boundaries and known reducer references; custom hooks can retain captured `useCallback` return bodies.

The React rule follows callbacks supplied through parameters, such as props. Edges it adds in files that neither import React nor contain JSX, such as server middleware, use `source-input-*` and `source-callback-input` evidence instead of `react-prop-*` and `react-callback-input`.

A class component extending React's `Component` or `PureComponent` connects its `render` to the lifecycle methods it defines, such as `componentDidMount` and `componentDidUpdate`, with `react-class-lifecycle` callback edges, so whatever renders the component also reaches them.

React Router `<Route>` paths become `screen` nodes connected to the components they render; a route table entry pairs its path with the component beside it, also when a callback receives the entry as `({ path, component: Page }) => …`. A higher-order component chosen by a conditional, such as `wide ? compose(header, footer) : compose(footer)`, forwards when every choice forwards the same input, and `compose()` with no factory returns its input. Redux `compose` can combine connectors with source higher-order components, including inline ones such as `(Page) => guard(Page, options)`. Props returned by a connect state mapper, including the result function of a reselect `createSelector`, resolve like those of the dispatch mapper, which takes precedence. A higher-order component that renders its input without spreading its props, as an error wrapper that otherwise renders a fallback does, still describes the input; a prop it does not set reaches the input from no outer wrapper or caller. A conditional or a reassigned `let` describes a component when every value it may hold renders the same one; alternatives that render different components stay unresolved. History `push` / `replace` calls, `useNavigate` functions, and `Link`, `NavLink`, `Redirect`, and `Navigate` elements add `navigation` handoff edges to the most specific screens their locations match, preferring screens of the navigating project. Paths read enum members and constants through their literal types, and `generatePath` or a literal `replace` keeps the rest of a route pattern. A source helper whose every return reads a static path from its arguments, such as one that appends a query to the path it receives, navigates to the paths it returns for that call. A conditional, `??`, or `||` location navigates to the paths of both sides. A location read from a component's prop navigates from each analyzed JSX element rendering the component to the location that element supplies, read from its attribute or from the member of a spread object; an element whose value is unknown is the gap. A literal segment a path shares ranks a route first, then a parameter the path fills: an unknown part, as in `` `/items/${id}` ``, fills `/items/:id` rather than spelling `/items/new`. Catch-all routes are not taken as destinations. Locations without a known path stay `dynamic-navigation`, and paths no screen matches stay `navigation-not-found`. Assigning `location.href` or `window.location`, and `location.assign` / `location.replace` calls, load a page address: after `location.origin` and the `basename` given to `createBrowserHistory` or a `BrowserRouter` of the screen's project, the most specific matching screens receive a handoff. Such a navigation that matches no screen, also in an application without router screens, is a GET request handed off to the HTTP resolver, so a page load that downloads a file reaches the route handler answering it; one that matches no route leaves for another page or application and is not recorded as a gap.

Literal imports stored in `useState` can retain their captured component and forwarded callback props. Lazy initializers, direct updates, and previous-state identity returns contribute possible values. Unknown updater results and escaping setters preserve gaps; runtime object guards are required to exclude primitive states before reading component fields.

A plain `useRef` object's `current` holds its initial value and every captured `ref.current = value` assignment in the declaring function; a ref used in any other way inside that function is left to the other ref rules. Array iteration callbacks also receive the elements of an array parameter whose every caller supplies an array literal, unless the function writes to the parameter. Omitted optional props use `valueAbsent` reference nodes, and an omission does not keep a usage from recording the callbacks other usages supply. This holds for `this.props` in class components and for components behind wrappers, unless the class's `defaultProps` or a connect state mapper may supply the prop; a static `defaultProps` object literal supplies only the props it names. Optional or guarded calls do not invent callback execution; an unguarded required callback still remains unresolved. A guard can combine checks with `&&`, `||`, `!`, or `?:`, or leave first with `if (!this.props.onSave) return;`. Captured `useImperativeHandle` factories connect ref methods to source bodies, including callback refs, constant `current` aliases, and source assignments. Unsupported handle producers or overrides preserve their gaps. DOM iterators augment only compiler scopes that already select DOM declarations.

Calls inside a capitalized component are `UNREACHED_CALL` diagnostics rather than gaps when other analyzed modules import its module but no analyzed identifier references the component except import and export specifiers. A component passed as a value, such as to a route table, stays reachable, and so do default exports, which a framework may load, and components of modules nothing imports, which may be runtime entries.

Shared component definitions reference formal callback inputs. Contextual function nodes expose `callbackBinding`, `inputId`, `callOwnerId`, `bindingFile`, and `bindingLine` properties. To inspect a shared function's callback dependencies, trace its contextual bindings by `callOwnerId`; a definition-level traversal alone does not select a caller's prop value.

Members read from a context value, such as `useContext(Context).setValue` reached through a custom hook, resolve to each provider's value and to the default. A value memoized with `useMemo` is the object its factory returns. A presence guard excludes a value's absence where the value is read: an enclosing `if (value)`, `value && …`, or `value ? … : …`, or an earlier exiting `if (!value)` or `== null` check, for identifiers and member chains such as `config.create` or `this.props.onSave`. This applies to arguments as well, so `if (config.create) submit(config.create)` does not pass an omitted value to `submit`. Context callbacks resolve only when captured defaults and providers agree on a single callable implementation. Nullable defaults remain absent-value references. Distinct provider implementations and opaque value overrides remain unresolved; provider nesting is not inferred from context type names.

Relative HTTP URLs prefer matching routes owned by the caller's service. Explicit target services and candidate scopes remain authoritative; duplicate routes within a service stay ambiguous.

TanStack root-route contexts follow captured `createRouter` options and their route tree. Root loaders and `Route.useRouteContext()` retain source callback implementations. Separate trees stay separate; opaque router updates, incomplete context registrations, and root `beforeLoad` overrides retain gaps.

Hono endpoint aliases retain their RPC path. `$path()` contributes a static URL value and a reference edge; a later `fetch` contributes the actual HTTP request. Static string facts use `valueType: "string"` and `stringValue` on an exact source occurrence, so independently executed analyzers can consume the same evidence. Reassigned aliases and conflicting values remain unknown.

Function-valued transports can carry portable facts in a detail-only node: `sourceRole: "transport"`, `transportProtocol: "http"`, and an optional `targetServiceId`. The source span identifies creation of the transport value. Cloudflare contributes these facts for configured service fetch methods bound to the same receiver; Hono consumes them from the selected client `fetch` option. Unselected services, overwritten options, and conflicting factory returns retain an unresolved scope. Run the Cloudflare executable before Hono when using separate analyzers. Composed TypeScript rules share preparation facts automatically.

Drizzle recognizes schema and SQL builder operations through imported factories or immutable aliases. SQL fragments produce inferred structural table references; they do not establish query execution. Batch and transaction scopes retain callbacks, while opaque transaction targets remain unresolved.

React semantics are independent of JSX syntax. Select `react` for hook and state-update provenance and `jsx` for component references. React callback edges remain inferred; opaque application callbacks stay unresolved. `REACT_FRAMEWORK_CALLS` diagnostics count recognized operations without treating React's implementation as captured application source.

The fetch add-on follows static Request and URL inputs, const aliases, object spreads, and method overrides in source order. A path part whose source value cannot be traced but whose declared type is a string literal, or a union of at most eight string literals, contributes one request per literal. An opaque Request or unknown options object does not imply GET. Source-defined fetch functions and constructors take precedence over platform names. Runtime mutation and dynamically computed addresses still require other evidence.

An origin read from `node:process` or from `process.env` with selected Node runtime declarations is classified as a runtime destination. Fetch retains the source read as evidence and never reads the installed environment value. A variable path segment under a literal origin retains that origin's existing destination classification.

Select `flower-axios` for Axios clients and the HTTP resolver for route matching. Explicit imports and immutable aliases preserve instance identity. Recognized requests include method aliases, `request`, and callable clients. The analyzer reads literal options and simple local URL builders. A concrete conditional destination keeps a separate unresolved record for its opaque alternative. Captured changes to routing defaults leave the destination unknown. Edges describe the request before interceptor execution. See [Axios request configuration](https://axios.rest/pages/advanced/request-config).

The SQLModel add-on associates Session writes with table instances passed through annotations, including captured aliases. It recognizes context manager return annotations with `TYPE_CHECKING` imports. It follows columns through SQLAlchemy function projections and captured subqueries. A SQLModel `select` passed to `exec` through a delegated, SQLAlchemy-typed context has `sqlmodel-delegated-statement-target` evidence for its table. The concrete provider can vary at runtime. A write edge identifies a modeled storage operation at the call site. A successful commit requires runtime evidence. See [SQLModel's session update workflow](https://sqlmodel.tiangolo.com/tutorial/update/).

Captured source helpers retain caller-bound URLs, templates, request options, and forwarded parameter defaults. Request bindings identify the supplying call and keep shared helpers from joining unrelated caller destinations. A spread of `flag ? { … } : { … }` or `flag && { … }` in a request object supplies a key only when its alternatives agree, and keys that it never names keep their other values. Calling a factory's result directly, as in `factory(base)(path)`, binds the factory's arguments too. When some call of the factory hands the returned function on, as in `run(factory(base))`, the request is also recorded without those bindings. Unknown callers and recursive URL aliases retain their gaps.

Framework adapters can use `addHttpInput` from `@flower-code-analysis/fetch/request` to publish a registered input's URL pattern or configured receiver. These portable `valueType: "http-input"` facts retain their SDK registration and `implementationCaptured: false`; they do not turn request data into callable functions. Application invocations still contribute their own inputs and gaps. A configured logical receiver can retain `requestAddressKnown: false` without reading an injected secret URL.

Hono custom `fetch` callbacks inherit the selected client's base. TanStack's complete `createIsomorphicFn().server(...).client(...)` builders retain both captured implementations. The [Discord REST adapter](https://discord.js.org/docs/packages/rest/main/RESTOptions%3AInterface) derives its default API prefix from selected SDK declarations; opaque API overrides and captured instance mutations preserve gaps. The [Workbox adapter](https://developer.chrome.com/docs/workbox/modules/workbox-routing) recognizes `NavigationRoute` request inputs without selecting a runtime document path or assuming a request method. Run these framework adapters before `fetch` when using separate executables.

The Cloudflare add-on reads the nearest `wrangler.json` or `wrangler.jsonc` as data. A caller's `services` and `durable_objects.bindings` select the target Worker and exported entrypoint; reusing a binding name in another caller does not merge their destinations. Exported WorkerEntrypoint and DurableObject prototype methods connect to their source implementations. Namespace `get` / `getByName` calls and const stub aliases preserve Durable Object identity. Generic configured service binding names remain available for HTTP calls when no caller metadata exists.

Public `vars` strings require provenance from a configured Worker's runtime environment or captured forwarding calls. Env-shaped application arguments and captured environment mutations do not establish configured constants. Secret values are never read. Portable value facts allow a later fetch executable to use the same evidence.

A configured Worker's captured default export can identify an HTTP dispatch boundary. Source handlers retain their bodies; SDK factory implementations remain library boundaries. The HTTP resolver prefers exact endpoints, then selects a unique caller-scoped or origin-mapped dispatcher when available. `endpointSelectionKnown: false` preserves the unknown route inside that Worker; an unknown origin or an excluded target scope remains unresolved. A storage node's declared `httpOrigin` identifies a resource receiver without claiming that a requested object exists.

Only top-level JSON deployment configuration is selected. Named environment overrides, TOML, executable `cloudflare.config.ts`, RPC result pipelining, getters, and instance-field handlers are not resolved by these rules. Target configuration code never executes. Missing or ambiguous destinations remain uncertain. Provide explicit source/deployment scopes where package discovery does not identify individual Workers.

JavaScript private names, static methods, and reserved platform methods are excluded from RPC APIs. TypeScript private / protected modifiers do not remove emitted prototype methods; these receive a visibility diagnostic. See Cloudflare's [RPC visibility](https://developers.cloudflare.com/workers/runtime-apis/rpc/visibility/) and [reserved methods](https://developers.cloudflare.com/workers/runtime-apis/rpc/reserved-methods/), and TypeScript's [class visibility caveats](https://www.typescriptlang.org/docs/handbook/2/classes.html#caveats).

Hono middleware aliases and `createMiddleware` bodies retain their handler dependencies. An opaque `app.fetch(request)` dispatch links to that app's possible routes with inferred confidence; it does not prove which route runs. Middleware supplied only by an uncaptured library remains an `external-route-handler` gap rather than being silently treated as resolved.

## Analyzer protocol

Optional `AnalysisFragment.inputs` reports root-relative input fingerprints. `nodeContexts` annotates existing definitions without duplicate IDs. Edges can supply `protocol`, `executes`, `executionContexts`, and `invocation`; boundary requests retain `invocation` after linking. A request that a Kotlin or Dart rule makes at a call, such as a Ktor client or `package:http` request, carries that call's `invocation`. The core follows only explicit source invocations. See [investigation semantics](investigation.md).

The executable receives a UTF-8 JSON object on stdin and writes one JSON object on stdout. Logs belong on stderr. Each process has a 120-second timeout and a 64 MiB response limit.

```ts
const request = {
  protocolVersion: 1,
  root,
  projects,
  services,
  files,
  previous,
  exclude,
  progress,
};
const response = {
  protocolVersion: 1,
  analysis: { nodes, edges, requests, diagnostics, unresolved, analyzedFiles },
};
```

`files` contain `path`, `absolute`, `text`, `projectId`, and `serviceId`. Paths in graph evidence are relative to the analyzed root. Lines and optional UTF-16 columns are one-based; range ends are exclusive. Preserve separate occurrences on the same line.

`previous` contains nodes and edges from earlier analyzers. An overlay may reference these IDs but must return only new identities. Namespace new IDs to avoid collisions. Unknown or ambiguous calls belong in `unresolved`; inferred relationships retain their extraction rule and confidence.

Kinds are `screen`, `entrypoint`, `api`, `function`, `store`, `external`, and `boundary`. Use `entrypoint` for events, commands, jobs, and lifecycle hooks. Use `external` only for confirmed integrations; `boundary` retains an unresolved destination without classifying it as external. Runtime labels and edge kinds are open strings.

Generic language-level unresolved calls may set `fallback: true`. A later overlay can replace these records by claiming the same source occurrence. Leave this flag unset for explicit framework or protocol failures, which remain visible even when partial evidence exists at that location.

The TypeScript add-on resolves workspace declaration exports back to captured source using the compiler's emit directory and source root. If `rootDir` is omitted, FLOWer takes the common directory of the selected non-declaration compiler inputs, or the configuration directory for a composite project. Name-only package lookup requires a unique workspace package. Destructured members of statically typed module namespaces retain their declaration identities, including literal dynamic imports and re-exports. Declaration output, imported target modules, and target build scripts do not execute. Resolved ECMAScript built-ins are counted in `STANDARD_LIBRARY_CALLS` diagnostics rather than listed as missing application callees; callback dependencies remain in the graph. Unmodeled platform and library operations remain unresolved.

Awaited native `Promise.all` can preserve literal array positions through nested destructuring. A captured export can retain its local implementation or a callable provided by a selected library declaration. Local wrappers with the same name, variable import targets, and unknown tuple positions keep their uncertainty. The TanStack add-on follows source `fetch` handlers forwarded through the official [server entry wrapper](https://tanstack.com/start/latest/docs/framework/react/guide/server-entry-point).

When `discovery: true` is configured, the executable first receives `{ protocolVersion: 1, action: 'discover', root, exclude }`. Return `{ protocolVersion: 1, discovery: { projects, exclude, testPatterns } }` with any applicable hints. Apply the optional workspace `exclude` globs to metadata enumeration. When an analysis request includes `progress: true`, send progress messages to stderr and continue to reserve stdout for the JSON response. Discovery must avoid executing target configuration.

`serveAnalyzer(adapter)` implements executable framing for an in-process `LanguageAdapter`. Its `discover` method is optional. TypeScript framework add-ons can implement `TypeScriptRuleFactory` from the TypeScript add-on, reusing compiler symbols while keeping framework knowledge outside the core.

## Resolver protocol

The resolver receives `{ protocolVersion: 1, snapshot, requests }`, containing all requests for its configured protocol. Return `{ protocolVersion: 1, resolutions }`, in the same order, with each result containing `targets` and optionally `reason` and `external`.

Targets are existing graph node IDs. Return an empty target list and a reason for unsupported, dynamic, or ambiguous destinations. The core validates results and constructs inferred boundary edges. Resolution runs in a batch rather than creating a process for every request.

A request may name the operation of its client contract with `logicalOperation`. When its address leaves the route undecided, the HTTP resolver links it to the single HTTP endpoint whose `operationId` property, as the OpenAPI add-on records it, has that name, serves the method, and fits the known parts of the path. Without a single such operation, the request keeps the reason its address gave.

An analyzer can constrain a request with `candidateTargetIds`, for example from a typed RPC client's app type. Resolvers must intersect their matches with this scope; an empty scope permits no destination. The core rejects targets outside it.

An empty result is uncertain by default. Set `external: true` only with positive evidence of an external integration. The HTTP resolver treats an origin absent from service configuration as `unmapped-origin`, not a confirmed external service. Explicitly confirmed origins can be passed to `createHttpResolver(origins)` or repeated `--external-origin https://provider.example` executable arguments.

Pass known relative application prefixes as the second argument to `createHttpResolver` or repeat `--application-path /api` in the resolver command. A known method and path with application ownership evidence and no captured matching route appear as **Missing API definition** in the report and as `missing-api-definition` in `inspect.callClassification`. The evidence records the application scope, method, and paths checked. Unmapped origins, dynamic destinations, and ambiguous routes retain their own uncertainty. The snapshot preserves all unresolved records and their original reasons.

`serveResolver(resolver)` implements executable framing for an in-process `RequestResolver`. Custom RPC, IPC, and messaging resolvers use the same contract as HTTP.

Python ecosystem add-ons export their rule-module paths. `createPythonAdapter(ruleFiles)` from the Python package can compose trusted modules in one isolated worker; the language-only adapter selects none. Each module exposes `create_rule(context)` and returns optional `prepare`, `call`, assignment, and lexical-scope hooks. The context supplies captured ASTs, symbol indexes, source spans, and graph builders. Rule modules are installed add-on code; target modules are never imported.

Vue and Svelte analyzers can use their own parsers and map evidence back to original source locations through the same executable protocol. They are not currently provided.
