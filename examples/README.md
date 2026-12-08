# Public examples

Open the [examples index](https://gh.s7a.dev/flower/examples/) to explore either project.

| Report                                                                     | Upstream revision                                                                                                 |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [Full Stack FastAPI Template](https://gh.s7a.dev/flower/examples/fastapi/) | [`aabb901`](https://github.com/fastapi/full-stack-fastapi-template/tree/aabb90126964a164e02aff39e7c385bb0598236d) |
| [Langflow](https://gh.s7a.dev/flower/examples/langflow/)                   | [`21381e5`](https://github.com/langflow-ai/langflow/tree/21381e5b2964fb4c714dc91fcd5187d4cfc2a67f)                |

The Langflow report covers TypeScript, JavaScript, and Python source across the editor, API, execution engine, SDK, and bundles. Tests and build outputs are excluded. Search for `FlowPage` or `PATCH /api/v1/flows/{flow_id}` to explore the save operation and its storage dependencies. URL prefixes supplied at runtime can remain unresolved.

The Langflow example declares the route prefixes mounted by its [API router](https://github.com/langflow-ai/langflow/blob/21381e5b2964fb4c714dc91fcd5187d4cfc2a67f/src/backend/base/langflow/api/router.py). The report can use that scope to show requests with no matching captured API definition.

The example selects the shared Web and Node declarations so browser APIs and JavaScript examples with Node runtime inputs can retain standard-library and runtime destination evidence.

## Reproduce

```sh
mise exec -- pnpm run build
mise exec -- pnpm run examples --details
mise exec -- pnpm run examples --project langflow
```

The generator fetches each pinned public revision into a temporary directory, reads its sources without executing the application, and writes the site under `.site`. Append a local checkout path to reuse it. The checkout must match the pinned commit and have a clean worktree. The Langflow example requires a complete checkout.

The published Langflow report uses source annotations and the pinned typeshed declarations selected by the [Pages workflow](../.github/workflows/pages.yml). To reproduce its Python boundary classifications, use the same files and `--python-stub-root` arguments as the workflow. See [Python type evidence](../skills/flower/references/addons.md#python-type-evidence) for how to specify import roots.

Each report is a standalone HTML file accompanied by upstream provenance and its MIT license. The FastAPI example also supplies `snapshot.json`, `inspect.json`, and a [report with source details](https://gh.s7a.dev/flower/examples/fastapi/details.html). The published Langflow report embeds source locations and the complete dependency graph.

The `Public examples` workflow publishes the generated site to GitHub Pages after main-branch changes or manual dispatch. Keep private reports outside `.site` and the repository.
