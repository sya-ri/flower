# Public example

[Open the report](https://gh.s7a.dev/flower/) or the [report with source details](https://gh.s7a.dev/flower/details.html).

The report analyzes the real [Full Stack FastAPI Template](https://github.com/fastapi/full-stack-fastapi-template) at commit [`aabb90126964a164e02aff39e7c385bb0598236d`](https://github.com/fastapi/full-stack-fastapi-template/tree/aabb90126964a164e02aff39e7c385bb0598236d). Its MIT license is retained in the generated site. The analyzed application and its build scripts do not execute.

`project.json` fixes upstream provenance and source/deployment scopes. It selects the language, JSX, framework, storage, HTTP-client, and protocol add-ons required by the project. No example-specific rules are installed in the core.

```sh
mise exec -- pnpm run build
mise exec -- pnpm run examples
```

The generator fetches the pinned public commit into a temporary directory and writes `.site`. To reuse an existing checkout and generate the additional report with source bodies:

```sh
mise exec -- pnpm run examples /path/to/upstream --details
```

The checkout must match the pinned commit. The default report and `snapshot.json` omit source bodies. `details.html` is produced only with `--details`. `inspect.json`, `provenance.json`, and `LICENSE.txt` accompany the report. Generated site files are ignored by Git.

The graph retains source facts and inferred dependencies. For example, the API path prefix uses a Pydantic settings default that can be overridden at runtime. Generated client options and callback registrations also remain inferred. Review diagnostics and unresolved references when interpreting a path.

The `Public examples` GitHub Actions workflow builds the pinned example and deploys `.site` to GitHub Pages on main-branch changes or manual dispatch. It uploads only the public generated directory. No Cloudflare credentials or private source checkouts are used by this workflow.

Keep private reports outside `.site` and the repository. A private, authenticated deployment is separate from this public example site.
