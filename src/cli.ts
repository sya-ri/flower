#!/usr/bin/env node
import { lstat, readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { analyze } from "./analyze.ts";
import { parseConfig, loadConfig } from "./workspace.ts";
import { parseSnapshot, type Snapshot } from "./model.ts";
import { existingPath, writeAtomicFile } from "./file-output.ts";
import {
  checkSnapshotDirectory,
  readSnapshotDirectory,
  writeSnapshotDirectory,
} from "./snapshot-directory.ts";
import { inspect, searchNodes, trace, unresolvedSummary } from "./graph.ts";
import { contractCoverage } from "./contracts.ts";
import { conditions } from "./conditions.ts";
import { reachability } from "./reachability.ts";
import { renderReport } from "./report.ts";
import { checkFreshness } from "./provenance.ts";
import { investigate } from "./investigate.ts";
import { explore } from "./explore.ts";

/**
 * CLI output remains JSON; human-facing visualization is a separate standalone artifact.
 */
const help = `FLOWer
  flower analyze [root] [--out flower.html] [--json file.json|directory] [--details]
                 [--config flower.config.json] [--allow-addons] [--progress]
  flower convert <snapshot> --json file.json|directory
  flower render <snapshot> [--out flower.html]
  flower trace <snapshot> <node-id> [--direction up|down|both]
  flower inspect <snapshot> [--node node-id | --unresolved | --contracts]
  flower inspect <snapshot> --search text [--path prefix] [--limit 20] [--offset 0]
  flower inspect <snapshot> --condition text [--path prefix] [--limit 20] [--offset 0]
  flower inspect <snapshot> --reachability
  flower freshness <snapshot> [root] [--config flower.config.json]
  flower explore <snapshot> [--path prefix] [--branch label] [--condition text]
                 [--completion label] [--limit 20] [--offset 0]
  flower investigate <snapshot> <node-id> [--target node-id] [--direction up|down|both]
                     [--depth 4] [--max-nodes 80] [--max-edges 160] [--details] [--root path]

Each <snapshot> accepts a JSON file or a split directory.
Analyzers and protocol resolvers are optional add-ons. See skills/flower/references/addons.md.
--details embeds analyzed source. Default reports and JSON contain locations only.
Use --in-loop for branch loop and --awaited for completion awaited.
`;

/**
 * Parse flags explicitly so typos never silently change output or enable execution.
 */
function argumentsFor(args: string[]) {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const booleans = new Set([
    "details",
    "allow-addons",
    "help",
    "unresolved",
    "contracts",
    "reachability",
    "in-loop",
    "awaited",
    "progress",
  ]);
  const values = new Set([
    "out",
    "json",
    "config",
    "direction",
    "node",
    "target",
    "depth",
    "max-nodes",
    "max-edges",
    "root",
    "path",
    "search",
    "branch",
    "condition",
    "completion",
    "limit",
    "offset",
  ]);
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    const name = argument.slice(2);
    if (flags.has(name)) throw new Error(`Duplicate --${name}`);
    if (booleans.has(name)) flags.set(name, true);
    else if (values.has(name) && args[index + 1] && !args[index + 1].startsWith("--"))
      flags.set(name, args[++index]);
    else throw new Error(`Unknown option or missing value: ${argument}`);
  }
  return { positionals, flags };
}

/**
 * Read bundled assets at runtime; their contents are embedded into the report.
 */
async function html(snapshot: ReturnType<typeof parseSnapshot>) {
  return renderReport(snapshot, {
    script: await readFile(new URL("./assets/viewer.js", import.meta.url), "utf8"),
    style: await readFile(new URL("./assets/viewer.css", import.meta.url), "utf8"),
  });
}

/**
 * Reject invalid output destinations before spending time on analysis or rendering.
 */
async function checkOutput(path: string, extension: string) {
  if (extname(path).toLowerCase() !== extension)
    throw new Error(`Output must have ${extension} extension`);
  const absolute = resolve(path);
  try {
    const existingPath = await lstat(absolute);
    if (existingPath.isDirectory()) throw new Error(`Output is a directory: ${absolute}`);
    if (extension === ".json") {
      const existing = await readFile(absolute, "utf8");
      try {
        parseSnapshot(JSON.parse(existing));
      } catch {
        throw new Error("Refusing to replace an existing non-snapshot JSON file");
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return absolute;
}

/**
 * Complete each artifact and recheck the destination before replacing an existing report.
 */
async function output(path: string, text: string, extension: string) {
  const absolute = await checkOutput(path, extension);
  await writeAtomicFile(absolute, text);
  return absolute;
}

/**
 * Detect existing directories first. A new extensionless path or trailing separator signals a directory.
 */
async function snapshotDestination(path: string) {
  const absolute = resolve(path);
  const existing = await existingPath(absolute);
  const directory =
    !!existing?.isDirectory() || /[\\/]$/.test(path) || (!existing && !extname(absolute));
  return {
    directory,
    path: directory ? await checkSnapshotDirectory(absolute) : await checkOutput(absolute, ".json"),
  };
}

/**
 * Preserve the single-file contract and load directory snapshots through their manifest.
 */
async function readSnapshot(path: string): Promise<Snapshot> {
  return (await stat(path)).isDirectory()
    ? readSnapshotDirectory(path)
    : parseSnapshot(JSON.parse(await readFile(path, "utf8")));
}

/**
 * Write the same graph in whichever representation the destination names.
 */
async function saveSnapshot(
  destination: Awaited<ReturnType<typeof snapshotDestination>>,
  snapshot: Snapshot,
) {
  return destination.directory
    ? writeSnapshotDirectory(destination.path, snapshot)
    : output(destination.path, JSON.stringify(snapshot, null, 2) + "\n", ".json");
}

/**
 * Commands never execute target code; only explicitly enabled add-ons are processes.
 */
async function main(args: string[]) {
  const [command, ...rest] = args;
  const { positionals, flags } = argumentsFor(rest);
  if (!command || command === "--help" || command === "help" || flags.has("help")) {
    process.stdout.write(help);
    return;
  }
  const allowed =
    command === "analyze"
      ? ["out", "json", "config", "details", "allow-addons", "progress"]
      : command === "convert"
        ? ["json"]
        : command === "render"
          ? ["out"]
          : command === "trace"
            ? ["direction"]
            : command === "inspect"
              ? [
                  "node",
                  "unresolved",
                  "contracts",
                  "search",
                  "condition",
                  "reachability",
                  "path",
                  "limit",
                  "offset",
                ]
              : command === "investigate"
                ? ["target", "direction", "depth", "max-nodes", "max-edges", "details", "root"]
                : command === "explore"
                  ? [
                      "path",
                      "branch",
                      "condition",
                      "completion",
                      "in-loop",
                      "awaited",
                      "limit",
                      "offset",
                    ]
                  : command === "freshness"
                    ? ["config"]
                    : [];
  for (const flag of flags.keys())
    if (!allowed.includes(flag)) throw new Error(`--${flag} is not valid for ${command}`);
  if (command === "analyze") {
    if (positionals.length > 1) throw new Error("analyze accepts one root directory");
    const out = flags.get("out") as string | undefined;
    const outPath = out ?? "flower.html";
    const jsonPath = String(flags.get("json") ?? outPath.replace(/\.html$/i, ".json"));
    if (resolve(outPath) === resolve(jsonPath))
      throw new Error("HTML and JSON output paths must differ");
    const destination = await snapshotDestination(jsonPath);
    const htmlPath =
      out || !destination.directory ? await checkOutput(outPath, ".html") : undefined;
    if (htmlPath && destination.directory) {
      const nested = relative(destination.path, htmlPath);
      if (!isAbsolute(nested) && nested !== ".." && !nested.startsWith(".." + sep))
        throw new Error("HTML output must be outside the snapshot directory");
    }
    const configPath = flags.get("config");
    const config =
      typeof configPath === "string"
        ? parseConfig(JSON.parse(await readFile(configPath, "utf8")))
        : undefined;
    const target = positionals[0] ?? process.cwd();
    const selected = config ?? (await loadConfig(target));
    if (!selected.addons?.length)
      throw new Error("No analyzers configured; select optional add-ons in flower.config.json");
    const snapshot = await analyze(target, {
      config: selected,

      details: flags.has("details"),
      allowAddons: flags.has("allow-addons"),
      onProgress: flags.has("progress")
        ? (message) => process.stderr.write(`${message}\n`)
        : undefined,
    });
    if (htmlPath) await output(htmlPath, await html(snapshot), ".html");
    const dataPath = await saveSnapshot(destination, snapshot);
    console.log(
      JSON.stringify({
        project: snapshot.project,
        coverage: snapshot.coverage,
        nodes: snapshot.nodes.length,
        edges: snapshot.edges.length,
        unresolved: snapshot.unresolved.length,
        diagnostics: snapshot.diagnostics.length,
        html: htmlPath,
        json: dataPath,
      }),
    );
    return;
  }
  if (command === "convert") {
    const target = flags.get("json");
    if (positionals.length !== 1 || typeof target !== "string")
      throw new Error("convert requires a snapshot and a --json destination");
    const destination = await snapshotDestination(target);
    console.log(
      JSON.stringify({ json: await saveSnapshot(destination, await readSnapshot(positionals[0])) }),
    );
    return;
  }
  if (
    !["render", "trace", "inspect", "freshness", "explore", "investigate"].includes(command) ||
    !positionals[0]
  )
    throw new Error(`Unknown or incomplete command: ${command}\n${help}`);
  const snapshot = await readSnapshot(positionals[0]);
  if (command === "explore") {
    if (positionals.length !== 1) throw new Error("explore accepts one snapshot file");
    const result = explore(snapshot, {
      path: flags.get("path") as string | undefined,
      branch: flags.get("branch") as string | undefined,
      condition: flags.get("condition") as string | undefined,
      completion: flags.get("completion") as string | undefined,
      inLoop: flags.has("in-loop"),
      awaited: flags.has("awaited"),
      limit: flags.has("limit") ? Number(flags.get("limit")) : undefined,
      offset: flags.has("offset") ? Number(flags.get("offset")) : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "investigate") {
    if (positionals.length !== 2) throw new Error("investigate requires a snapshot and node ID");
    const direction = flags.get("direction") ?? "down";
    if (direction !== "up" && direction !== "down" && direction !== "both")
      throw new Error("Invalid direction");
    const bundle = investigate(snapshot, {
      seeds: [positionals[1]],
      target: flags.get("target") as string | undefined,
      direction,
      depth: flags.has("depth") ? Number(flags.get("depth")) : undefined,
      maxNodes: flags.has("max-nodes") ? Number(flags.get("max-nodes")) : undefined,
      maxEdges: flags.has("max-edges") ? Number(flags.get("max-edges")) : undefined,
      details: flags.has("details"),
    });
    const root = flags.get("root");
    console.log(
      JSON.stringify(
        {
          ...bundle,
          ...(typeof root === "string" ? { freshness: await checkFreshness(snapshot, root) } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === "freshness") {
    if (positionals.length > 2)
      throw new Error("freshness accepts a snapshot and optional source root");
    const path = flags.get("config");
    const config =
      typeof path === "string" ? parseConfig(JSON.parse(await readFile(path, "utf8"))) : undefined;
    const result = await checkFreshness(snapshot, positionals[1] ?? process.cwd(), config);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === "changed" ? 2 : result.status === "unavailable" ? 3 : 0;
    return;
  }
  if (command === "render") {
    if (positionals.length !== 1) throw new Error("render accepts one snapshot file");
    console.log(
      JSON.stringify({
        html: await output(
          String(flags.get("out") ?? "flower.html"),
          await html(snapshot),
          ".html",
        ),
      }),
    );
  } else if (command === "trace") {
    if (positionals.length !== 2) throw new Error("trace requires a snapshot and node ID");
    const direction = flags.get("direction") ?? "both";
    if (direction !== "up" && direction !== "down" && direction !== "both")
      throw new Error("--direction must be up, down or both");
    const path = trace(snapshot, positionals[1], direction);
    console.log(
      JSON.stringify(
        {
          nodes: snapshot.nodes.filter((node) => path.nodes.has(node.id)),
          edges: snapshot.edges.filter((edge) => path.edges.has(edge.id)),
          unresolved: snapshot.unresolved.filter((item) => path.nodes.has(item.from)),
        },
        null,
        2,
      ),
    );
  } else {
    if (positionals.length !== 1) throw new Error("inspect accepts one snapshot file");
    const id = flags.get("node");
    if (flags.has("reachability")) {
      if (id !== undefined || flags.size > 1)
        throw new Error("Use --reachability without other inspect options");
      console.log(JSON.stringify(reachability(snapshot), null, 2));
      return;
    }
    const search = flags.get("search");
    const condition = flags.get("condition");
    const query = search ?? condition;
    if (typeof query === "string") {
      if (
        id !== undefined ||
        flags.has("unresolved") ||
        flags.has("contracts") ||
        (search !== undefined && condition !== undefined)
      )
        throw new Error(
          "Use only one of --search, --condition, --node, --unresolved, or --contracts",
        );
      const page = {
        path: flags.get("path") as string | undefined,
        limit: flags.has("limit") ? Number(flags.get("limit")) : undefined,
        offset: flags.has("offset") ? Number(flags.get("offset")) : undefined,
      };
      const result =
        search === undefined
          ? conditions(snapshot, { condition: query, ...page })
          : searchNodes(snapshot, query, page);
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (["path", "limit", "offset"].some((flag) => flags.has(flag)))
      throw new Error("--path, --limit, and --offset need --condition or --search");
    if (flags.has("contracts")) {
      if (id !== undefined || flags.has("unresolved"))
        throw new Error("Use --contracts without --node or --unresolved");
      console.log(JSON.stringify(contractCoverage(snapshot), null, 2));
      return;
    }
    if (flags.has("unresolved")) {
      if (id !== undefined) throw new Error("Use --node or --unresolved, not both");
      console.log(JSON.stringify(unresolvedSummary(snapshot), null, 2));
      return;
    }
    if (typeof id === "string") {
      const node = snapshot.nodes.find((node) => node.id === id);
      if (!node) throw new Error(`Unknown node: ${id}`);
      console.log(
        JSON.stringify(
          {
            node,
            incoming: snapshot.edges.filter((edge) => edge.to === id),
            outgoing: snapshot.edges.filter((edge) => edge.from === id),
            unresolved: snapshot.unresolved.filter((item) => item.from === id),
          },
          null,
          2,
        ),
      );
    } else console.log(JSON.stringify(inspect(snapshot), null, 2));
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`FLOWer: ${(error as Error).message}`);
  process.exitCode = 1;
});
