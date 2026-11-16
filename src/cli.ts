#!/usr/bin/env node
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { analyze } from "./analyze.ts";
import { parseConfig } from "./workspace.ts";
import { parseSnapshot } from "./model.ts";
import { inspect, trace } from "./graph.ts";
import { createTypeScriptAdapter } from "./adapters/typescript.ts";
import { webRules } from "./adapters/typescript-web.ts";
import { pythonAdapter } from "./adapters/python.ts";
import { httpResolver } from "./resolvers/http.ts";
import { renderReport } from "./report.ts";

/**
 * CLI output remains JSON; human-facing visualization is a separate standalone artifact.
 */
const help = `FLOWer
  flower analyze [root] [--out flower.html] [--json flower.json] [--details]
                 [--config flower.config.json] [--allow-addons]
  flower render <snapshot.json> [--out flower.html]
  flower trace <snapshot.json> <node-id> [--direction up|down|both]
  flower inspect <snapshot.json> [--node node-id]

Bundled analyzers: TypeScript/JavaScript, Python (Python 3.12+ required for .py).
Additional languages and platforms use executable add-ons; see docs/addons.md.
--details embeds analyzed source. Default reports and JSON contain locations only.
`;

/**
 * Parse flags explicitly so typos never silently change output or enable execution.
 */
function argumentsFor(args: string[]) {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const booleans = new Set(["details", "allow-addons", "help"]);
  const values = new Set(["out", "json", "config", "direction", "node"]);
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
 * Complete each artifact before replacing an existing report.
 */
async function output(path: string, text: string, extension: string) {
  if (extname(path).toLowerCase() !== extension)
    throw new Error(`Output must have ${extension} extension`);
  if (
    extension === ".json" &&
    /(?:^|[\\/])(?:package(?:-lock)?|tsconfig(?:\.[^/]*)?|flower\.config)\.json$/i.test(path)
  )
    throw new Error("Refusing to replace project configuration with analysis output");
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  const temporary = `${absolute}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, absolute);
  return absolute;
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
      ? ["out", "json", "config", "details", "allow-addons"]
      : command === "render"
        ? ["out"]
        : command === "trace"
          ? ["direction"]
          : command === "inspect"
            ? ["node"]
            : [];
  for (const flag of flags.keys())
    if (!allowed.includes(flag)) throw new Error(`--${flag} is not valid for ${command}`);
  if (command === "analyze") {
    if (positionals.length > 1) throw new Error("analyze accepts one root directory");
    const outPath = String(flags.get("out") ?? "flower.html");
    const jsonPath = String(flags.get("json") ?? outPath.replace(/\.html$/i, ".json"));
    if (resolve(outPath) === resolve(jsonPath))
      throw new Error("HTML and JSON output paths must differ");
    const configPath = flags.get("config");
    const config =
      typeof configPath === "string"
        ? parseConfig(JSON.parse(await readFile(configPath, "utf8")))
        : undefined;
    const snapshot = await analyze(positionals[0] ?? process.cwd(), {
      config,
      adapters: [createTypeScriptAdapter([webRules]), pythonAdapter],
      resolvers: [httpResolver],
      details: flags.has("details"),
      allowAddons: flags.has("allow-addons"),
    });
    const htmlPath = await output(outPath, await html(snapshot), ".html");
    const dataPath = await output(jsonPath, JSON.stringify(snapshot, null, 2) + "\n", ".json");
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
  if (!["render", "trace", "inspect"].includes(command) || !positionals[0])
    throw new Error(`Unknown or incomplete command: ${command}\n${help}`);
  const snapshot = parseSnapshot(JSON.parse(await readFile(positionals[0], "utf8")));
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
