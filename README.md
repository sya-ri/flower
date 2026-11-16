<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png" /><img src="assets/logo.png" alt="FLOWer" width="660" /></picture></p>

FLOWer combines "flow" and "flower." It analyzes code dependencies from entry points such as screens, events, and commands through functions, APIs, data stores, and external systems, preserving source locations in a shared graph.

The graph model is independent of programming language and runtime. AI agents can use JSON output for investigation, while developers can explore the graph in a standalone HTML report. Refactoring decisions and interpretation of project documentation remain the responsibility of the developer or AI agent using the results.

## Getting started

The project's `mise.toml` pins the development environment.

```sh
mise trust
mise install
mise exec -- pnpm install --frozen-lockfile --ignore-scripts
mise exec -- pnpm run check
mise exec -- pnpm test
mise exec -- pnpm run build
```

```sh
mise exec -- node dist/cli.js analyze /path/to/project --out output/project.html
mise exec -- node dist/cli.js analyze /path/to/project --out output/details.html --details
mise exec -- node dist/cli.js inspect output/project.json
mise exec -- node dist/cli.js trace output/project.json 'node-id' --direction down
```

`analyze` generates an HTML report and a JSON file with the same base name. Use `--json` to choose a different JSON output path. To render an existing snapshot, use `render snapshot.json --out report.html`.

Reports omit source bodies by default. Only `--details` embeds the contents of analyzed files in HTML and JSON. HTML reports work without external network access. Hover to highlight a path, click to pin a selection, and press Escape to clear it. The details pane shows definitions and call sites.

The built-in analyzers support TypeScript / JavaScript and Python. Analyzing Python requires Python 3.12 or later. Platform-specific analysis for iOS, Android, Minecraft mods and plugins, and other environments requires a matching [add-on](docs/addons.md). The built-in analyzers do not cover every platform.

## Projects and services

FLOWer discovers source projects from markers such as `package.json`, `pyproject.toml`, and Gradle build files. Configure services with distinct deployment boundaries or public addresses in `flower.config.json` at the analyzed root.

```json
{
  "projects": [{ "root": "mobile", "runtime": "android", "layer": "client" }],
  "services": [
    {
      "name": "catalog-api",
      "root": "services/catalog",
      "addresses": { "http": ["https://catalog.example"] }
    },
    { "name": "status-api", "root": "services/status", "bindings": ["STATUS"] }
  ],
  "exclude": ["generated/**"]
}
```

Discovery includes Git-tracked files and files that Git does not ignore. Outside a Git worktree, FLOWer scans directories using its built-in exclusions. Dependencies, build output, tests, and Storybook sources are excluded by default. Set `includeTests: true` to include test sources. JSON diagnostics and coverage describe skipped files larger than 1 MiB, unsupported extensions, syntax errors, and unresolved calls.

Detected relationships are static dependency candidates. Dynamic calls and ambiguous destinations remain unresolved. See [Architecture](docs/architecture.md) for supported patterns, limitations, and design references.

## Development and distribution

Write project documentation, code documentation comments, and commit messages in English. Use Conventional Commits prefixes for commit subjects. Use English JSDoc for named functions, module declarations, types, and their members; document Python helpers with docstrings. `pnpm run check` runs Oxfmt, Oxlint, JSDoc coverage checks, and TypeScript validation. Use `pnpm run format` to apply formatting.

```sh
mise exec -- pnpm run check
mise exec -- pnpm test
mise exec -- pnpm run build
mise exec -- pnpm run test:browser
mise exec -- pnpm pack
```

Keep examples and tests synthetic, with relative sample paths and reserved `.example` addresses. Store analysis reports from real projects outside this repository.

Browser tests use Google Chrome. The npm package includes the CLI, viewer assets, add-ons, and type declarations. It excludes analyzed projects and generated reports. The package is private for local validation and has not been published to the npm registry.
