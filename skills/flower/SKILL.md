---
name: flower
description: Investigate application dependencies, unused code and APIs, performance candidates, API gaps, feature flag effects, and execution contexts with FLOWer's source-backed JSON graph.
metadata:
  github-repo: sya-ri/flower
  github-path: skills/flower
  github-ref: refs/heads/main
---

# FLOWer

Use FLOWer to collect source evidence across screens, handlers, APIs, storage, and external services. Query JSON for analysis. Use standalone HTML for human exploration.

## Prepare the snapshot

Use an installed `flower` command, a checkout supplied by the caller, or `FLOWER_HOME`. A sibling checkout is usable after verifying its Git origin. For a linked worktree, find the original checkout through its absolute Git common directory first. Use the FLOWer checkout's `mise.toml` and its [setup instructions](https://github.com/sya-ri/flower#getting-started). From that checkout, use `node /path/to/flower/dist/cli.js` in place of `flower`. FLOWer is unpublished on npm.

Choose the language, framework, and protocol add-ons from the [available packages](https://github.com/sya-ri/flower/blob/main/docs/addons.md#available-packages). Use the [configuration guide](https://github.com/sya-ri/flower/blob/main/docs/addons.md#configure-analyzers) for source roots, compatible interpreters, add-on order, and command arrays. With separate executables, run language add-ons before framework overlays and `cloudflare` before `hono` for bound HTTP transports. The coordinator runs resolvers after analyzers. Only use trusted commands with `--allow-addons`.

```sh
flower analyze /path/to/project --config /path/to/analysis-config.json --allow-addons --out /path/to/results/report.html
```

Keep artifacts outside the source checkout. Use the same source revision and configuration throughout the investigation. Configure source projects and deployed services separately. Confirm service addresses, Cloudflare environment, and binding ownership from the target's configuration. Default snapshots omit source bodies. Enable `--details` only when snippets are needed and can be retained locally.

## Choose a workflow

Use the [investigation workflows](https://github.com/sya-ri/flower/blob/main/docs/investigation.md) for command examples and output fields.

- **Trace dependencies.** To find what a screen or API reads or writes, find its ID with `inspect --search`, then run `investigate` downstream. Use upstream traversal for callers, or `--target` to narrow the result to a known destination. Check IDs against the source file and service when labels repeat.
- **Find unused code, classes, and APIs.** Start with `inspect --reachability` and `inspect --unresolved`. Check a class's constructors, members, and registrations in source. For an uncalled route, verify outside callers such as webhooks or public clients. Treat these findings as removal candidates.
- **Find performance improvements.** To find requests or storage calls repeated inside a job, run `explore --path src/jobs --branch loop`. Pass a lead's `seed` to `investigate`. Check the actual call count, wait behavior, and runtime measurements before proposing batching, concurrency changes, or caching.
- **Find API improvements from front-end processing.** Start with `inspect` and its `dataProcessing` entries, then trace a screen to the APIs it uses. Check current inputs with `inspect --contracts` where captured and read the response schema alongside the client code. Look for a missing API operation, a query parameter that moves filtering or sorting to the server, or a response field that could replace a follow-up request.
- **Trace the effects of a feature flag.** Use `inspect --condition` to compare the calls and destinations each branch reaches. Use `explore --condition` to focus on communication and storage. Check the flag's effective value in the target environment.
- **Check where shared code executes.** Search for a helper, inspect its `executionContexts`, and investigate its callers upstream. Confirm the browser or server entry points that support each context. A missing context remains unknown.

## Verify the evidence

Check `freshness`, `truncation`, `diagnostics`, and `unresolved` before making absence claims. Use a bounded `investigate` result before requesting a full trace. `coverage` is file coverage. Deployment reachability, execution order, cancellation, and physical database identity need independent evidence. Inspect navigation handoffs separately from dependencies.

Verify important links at both the definition and the call site. Preserve each edge's source span, `evidence`, and `confidence`. For a shared React callback, trace `callbackBinding: true` nodes with the selected `callOwnerId` to recover the caller's value. Keep inferred, opaque, or missing boundaries visible in the result.

Report the observed paths and the reason for each proposal. Use the project's precise symbol tools for edits and verify changes with its relevant checks. Reanalyze after relevant edits. Publish reports only from explicitly selected public source and keep private snapshots, source bodies, and credentials local.
