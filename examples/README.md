# Public example

[Open the report](https://flower.mineportal.workers.dev/) or the [report with source details](https://flower.mineportal.workers.dev/details.html).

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

Deployment uses the project-pinned Cloudflare CLI with prebuilt assets:

```sh
mise exec -- cf deploy .site
```

Use the intended Cloudflare account through its existing authenticated profile or environment. Keep credentials and private project analyses outside the site and repository.
