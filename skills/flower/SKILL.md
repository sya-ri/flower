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

Use an installed `flower` command, a checkout supplied by the caller, or `FLOWER_HOME`. Verify the Git origin before executing a sibling checkout. From a linked worktree, locate the original checkout through the absolute Git common directory first.

The skill installation provides the instructions. If the CLI is unavailable, build it from the official checkout with Git and mise.

```sh
git clone https://github.com/sya-ri/flower.git /path/to/flower
cd /path/to/flower
mise trust
mise exec -- pnpm install --frozen-lockfile --ignore-scripts
mise exec -- pnpm run build
```

From the FLOWer checkout, run examples through `mise exec -- node dist/cli.js` in place of `flower`. Use absolute target and config paths when working from that checkout. For a pinned skill installation, build the CLI from the same FLOWer revision so the command options match the examples.

In PowerShell, a shell function wrapping mise can consume the unquoted `--`. From the built FLOWer checkout, check that this command prints the FLOWer subcommands before running an analysis:

```powershell
mise exec '--' node dist/cli.js --help
```

If mise or a Node shim tries to install tools for an existing build, use the absolute path of an installed Node executable that meets the FLOWer checkout's `package.json` requirements. Use that executable in add-on command arrays too.

```powershell
& 'C:/path/to/node.exe' 'C:/path/to/flower/dist/cli.js' --help
```

Choose the language, framework, and protocol add-ons from the [available packages](references/addons.md#available-packages). Use the [configuration guide](references/addons.md#configure-analyzers) for source roots, compatible interpreters, add-on order, and command arrays. With separate executables, run language add-ons before framework overlays and `cloudflare` before `hono` for bound HTTP transports. The coordinator runs resolvers after analyzers. Only use trusted commands with `--allow-addons`.

```sh
flower analyze /path/to/project --config /path/to/analysis-config.json --allow-addons --out /path/to/results/report.html
```

Keep investigation artifacts outside the source checkout unless the project has a designated snapshot directory. Use `--json <directory>` to [save and reuse split snapshots](references/investigation.md#save-and-reuse-split-snapshots). Use the same source revision and configuration throughout the investigation. Configure source projects and deployed services separately. Confirm service addresses, Cloudflare environment, and binding ownership from the target's configuration. Default snapshots omit source bodies. Enable `--details` only when snippets are needed and can be retained locally.

## Choose a workflow

- [Trace dependencies](references/investigation.md#trace-a-screen-or-api-to-storage) from a known screen, API, or symbol to its callers or storage.
- [Find unused code, classes, and APIs](references/investigation.md#find-unused-code-classes-and-api-candidates) and verify possible callers before proposing removal.
- [Find performance improvements](references/investigation.md#find-performance-improvements) by tracing repeated network or storage operations to their source.
- [Find API improvements from front-end processing](references/investigation.md#find-api-improvements-from-front-end-processing), such as operations, request parameters, or response fields.
- [Trace the effects of a feature flag](references/investigation.md#trace-the-effects-of-a-feature-flag) through its branches to the calls they affect.
- [Check where shared code executes](references/investigation.md#check-where-shared-code-executes) using captured browser and server evidence.

## Verify the evidence

Check `freshness`, `truncation`, `diagnostics`, and `unresolved` before making absence claims. Use a bounded `investigate` result before requesting a full trace. `coverage` is file coverage. Deployment reachability, execution order, cancellation, and physical database identity need independent evidence. Inspect navigation handoffs separately from dependencies. See [graph evidence and architectural lanes](references/architecture.md) for interpretation.

Verify important links at both the definition and the call site. Preserve each edge's source span, `evidence`, and `confidence`. For a shared React callback, trace `callbackBinding: true` nodes with the selected `callOwnerId` to recover the caller's value. Keep inferred, opaque, or missing boundaries visible in the result.

Report the observed paths and the reason for each proposal. Use the project's precise symbol tools for edits and verify changes with its relevant checks. Reanalyze after relevant edits. Publish reports only from explicitly selected public source and keep private snapshots, source bodies, and credentials local.
