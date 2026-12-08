<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png" /><img src="assets/logo.png" alt="FLOWer" width="660" /></picture></p>

FLOWer combines flow and flower. It follows source-backed dependencies from screens, events, and commands through implementations, APIs, storage, and external systems.

The core handles a common graph, source inputs, executable add-ons, traversal, and output. Languages, frameworks, runtimes, and protocol resolution belong in optional [add-ons](skills/flower/references/addons.md). AI agents use JSON; developers explore standalone HTML reports.

See [investigation workflows](skills/flower/references/investigation.md) to trace dependencies, assess unused code and APIs, find performance and API improvements, trace feature flags, and check where shared code executes.

## Getting started

The project's `mise.toml` pins Node.js, pnpm, Python, the JDK and Kotlin compiler for the Kotlin compiler plugin, and deployment tooling.

```sh
mise trust
mise install
mise exec -- pnpm install --frozen-lockfile --ignore-scripts
mise exec -- pnpm run check
mise exec -- pnpm test
```

Choose the add-ons for the target and create a [configuration](skills/flower/references/addons.md#configure-analyzers). The core does not select language analyzers automatically.

```sh
mise exec -- node dist/cli.js analyze /path/to/project --config /path/to/analysis-config.json --allow-addons --out /path/to/results/project.html
mise exec -- node dist/cli.js inspect /path/to/results/project.json
mise exec -- node dist/cli.js inspect /path/to/results/project.json --search "GET /api/items"
mise exec -- node dist/cli.js inspect /path/to/results/project.json --unresolved
mise exec -- node dist/cli.js trace /path/to/results/project.json node-id --direction down
mise exec -- node dist/cli.js explore /path/to/results/project.json --path src --limit 10
mise exec -- node dist/cli.js investigate /path/to/results/project.json node-id --depth 4
mise exec -- node dist/cli.js freshness /path/to/results/project.json /path/to/project
```

`analyze` writes HTML and JSON with the same base name by default. With `--json`, select a `.json` file or a directory for the snapshot. A split directory writes HTML only when `--out` is supplied. All query commands accept either representation.

```sh
flower analyze /path/to/project --config analysis-config.json --allow-addons --json .flower/snapshot
flower inspect .flower/snapshot --search "GET /api/items"
flower convert .flower/snapshot --json snapshot.json
```

Keep the manifest and file parts together. See [split snapshots](skills/flower/references/investigation.md#save-and-reuse-split-snapshots) for updating and comparing captures.

Reports omit source bodies by default. `--details` embeds analyzed source in HTML and JSON. Reports work offline: hover to trace dependencies, click to pin a selection, and press Escape to clear it. Definitions and call sites are separate.

## Examples and AI guidance

The [public examples](https://gh.s7a.dev/flower/examples/) analyze the Full Stack FastAPI Template and the Langflow repository at pinned commits. [Example instructions](examples/README.md) cover reproduction and provenance.

Private project reports use a separate, access-controlled deployment. Keep their artifacts outside this repository and enable authentication before uploading them.

The [FLOWer skill](skills/flower/SKILL.md) provides setup and bundles the configuration guide, graph reference, and worked investigations. Install it from the target Git repository with GitHub CLI.

```sh
gh skill install sya-ri/flower flower --agent codex --scope project
```

## Projects and services

Configure source ownership and deployment boundaries separately in `flower.config.json`. An add-on may provide discovery hints for its ecosystem; explicit configuration takes precedence. The core does not recognize package manifests, source languages, or framework conventions.

Relationships are static dependency candidates. Each retains its source location and extraction rule. Unresolved destinations remain visible. See [Architecture](skills/flower/references/architecture.md) for the graph contract and interpretation.

## Development and distribution

Write documentation, JSDoc, and commit messages in English. Use Conventional Commits prefixes. Named functions, module declarations, types, and members require meaningful JSDoc; Python helpers use docstrings, and the Kotlin compiler plugin uses KDoc. `pnpm run check` runs Oxfmt, Oxlint, JSDoc checks, and TypeScript validation.

```sh
mise exec -- pnpm run format
mise exec -- pnpm run check
mise exec -- pnpm test
mise exec -- pnpm run test:browser
mise exec -- pnpm run logo
mise exec -- pnpm pack
```

Browser checks and PNG logo generation use installed Google Chrome. Rolldown builds the CLI, public API, viewer, and each add-on separately. The core npm package excludes analyzer implementations and generated reports. Add-on packages are built under `addons/*/dist` and can be packed independently. Packages are private for local validation and have not been published to npm.

Keep test fixtures synthetic, with relative paths and reserved `.example` addresses. Store private analysis outputs outside this repository.
