import { analyze, inspect, parseConfig, renderReport } from "../src/index.ts";
import { execFileSync } from "node:child_process";
import { readFile, mkdir, copyFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * Resolve local executable add-ons independently of the caller's working directory.
 */
const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Public, immutable upstream provenance and the add-ons required by this example.
 */
const project = JSON.parse(await readFile(join(checkout, "examples/project.json"), "utf8")) as {
  /**
   * Public upstream Git repository whose code is read without execution.
   */
  repository: string;
  /**
   * Exact upstream commit used to make reports reproducible.
   */
  commit: string;
  /**
   * Upstream license identifier retained with generated reports.
   */
  license: string;
  /**
   * Explicit source and deployment ownership for this project.
   */
  config: Record<string, unknown>;
  /**
   * Optional analyzers needed by the public example, in overlay order.
   */
  addons: {
    /**
     * Locally built add-on package directory.
     */
    name: string;
    /**
     * Input extensions assigned to this analyzer.
     */
    extensions: string[];
    /**
     * Whether this analyzer contributes ecosystem-specific source scopes.
     */
    discovery?: boolean;
  }[];
  /**
   * Protocol-specific destination matching after every analyzer finishes.
   */
  resolvers: {
    /**
     * Locally built resolver package directory.
     */
    name: string;
    /**
     * Address protocol handled by the resolver.
     */
    protocol: string;
  }[];
};

/**
 * Use a supplied checkout for iteration, or fetch only the pinned public source into a temporary directory.
 */
const sourceArgument = process.argv.slice(2).find((argument) => !argument.startsWith("--"));

/**
 * Select the pinned source checkout without treating flags as a local directory.
 */
const source = sourceArgument
  ? resolve(sourceArgument)
  : await mkdtemp(join(tmpdir(), "flower-public-example-"));

if (!sourceArgument) {
  execFileSync("git", ["-C", source, "init", "--quiet"], { windowsHide: true });
  execFileSync("git", ["-C", source, "fetch", "--depth", "1", project.repository, project.commit], {
    stdio: "inherit",
    windowsHide: true,
  });
  execFileSync("git", ["-C", source, "checkout", "--detach", "FETCH_HEAD"], {
    stdio: "inherit",
    windowsHide: true,
  });
}

if (
  execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim() !== project.commit
)
  throw new Error("The example checkout does not match the pinned upstream commit");

if (
  execFileSync("git", ["-C", source, "status", "--porcelain", "--untracked-files=normal"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim()
)
  throw new Error("The public example requires a clean upstream checkout");

/**
 * Select only trusted local executables, never commands supplied by the analyzed repository.
 */
const config = parseConfig({
  ...project.config,
  addons: project.addons.map((addon) => ({
    ...addon,
    id: addon.name,
    command: [process.execPath, join(checkout, "addons", addon.name, "dist/cli.js")],
  })),
  resolvers: project.resolvers.map((resolver) => ({
    protocol: resolver.protocol,
    command: [process.execPath, join(checkout, "addons", resolver.name, "dist/cli.js")],
  })),
});

/**
 * Include source only in the explicitly requested detailed report for this public checkout.
 */
const snapshot = await analyze(source, {
  config,
  allowAddons: true,
  details: process.argv.includes("--details"),
});

if (snapshot.provenance)
  snapshot.provenance.generator = {
    version: JSON.parse(await readFile(join(checkout, "package.json"), "utf8")).version,
    revision: execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim(),
    dirty: !!execFileSync(
      "git",
      ["-C", checkout, "status", "--porcelain", "--untracked-files=no"],
      { encoding: "utf8", windowsHide: true },
    ).trim(),
  };

/**
 * The default report and machine-readable snapshot remain free of source bodies.
 */
const { sources, ...summary } = snapshot;

/**
 * Viewer assets are embedded directly, so both reports work offline after download.
 */
const assets = {
  script: await readFile(join(checkout, "dist/assets/viewer.js"), "utf8"),
  style: await readFile(join(checkout, "dist/assets/viewer.css"), "utf8"),
};

await mkdir(join(checkout, ".site"), { recursive: true });
await writeFile(join(checkout, ".site/index.html"), renderReport(summary, assets));
await writeFile(join(checkout, ".site/snapshot.json"), JSON.stringify(summary));
await writeFile(join(checkout, ".site/inspect.json"), JSON.stringify(inspect(summary)));
await writeFile(
  join(checkout, ".site/provenance.json"),
  JSON.stringify(
    {
      repository: project.repository,
      commit: project.commit,
      license: project.license,
      coverage: summary.coverage,
      diagnostics: summary.diagnostics,
    },
    null,
    2,
  ),
);
if (sources) await writeFile(join(checkout, ".site/details.html"), renderReport(snapshot, assets));
else await rm(join(checkout, ".site/details.html"), { force: true });
await copyFile(join(source, "LICENSE"), join(checkout, ".site/LICENSE.txt"));
console.log(
  JSON.stringify({
    coverage: summary.coverage,
    nodes: summary.nodes.length,
    edges: summary.edges.length,
    unresolved: summary.unresolved.length,
    screens: summary.nodes.filter((node) => node.kind === "screen").length,
    apis: summary.nodes.filter((node) => node.kind === "api").length,
    stores: summary.nodes.filter((node) => node.kind === "store").length,
  }),
);
