import { build } from "rolldown";
import { copyFile, readdir, readFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";

/**
 * Emit declarations with the TypeScript 7 CLI. The analyzers and ESLint use the TypeScript 6 Compiler API.
 */
function emitDeclarations(project: string) {
  execFileSync(
    process.execPath,
    ["node_modules/@typescript/native/bin/tsc", "--project", project],
    {
      stdio: "inherit",
      windowsHide: true,
    },
  );
}

/**
 * Embed coordinator identity independently of the source project being analyzed.
 */
const buildInfo = {
  version: JSON.parse(await readFile("package.json", "utf8")).version,
  revision: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim(),
  dirty: !!execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    encoding: "utf8",
    windowsHide: true,
  }).trim(),
};

// Bundle core Node entry points without importing optional analyzer implementations.
await build({
  input: { index: "src/index.ts", cli: "src/cli.ts" },
  platform: "node",
  transform: { target: "node24", define: { __FLOWER_BUILD__: JSON.stringify(buildInfo) } },
  output: { dir: "dist", format: "esm", sourcemap: true, cleanDir: true },
});

// Bundle one script for offline reports; the renderer embeds the stylesheet separately.
await build({
  input: "src/viewer/viewer.ts",
  platform: "browser",
  transform: { target: "es2022" },
  output: {
    file: "dist/assets/viewer.js",
    format: "iife",
    minify: true,
    comments: { legal: true, annotation: false, jsdoc: false },
  },
});

await copyFile("src/viewer/style.css", "dist/assets/viewer.css");

// Generate the public type declarations for the core API.
emitDeclarations("tsconfig.build.json");

// Build add-ons in dependency order without teaching the core about their identities.
/**
 * Workspace add-on manifests waiting for their package dependencies to be built.
 */
const pending = new Map(
  await Promise.all(
    (await readdir("addons", { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const directory = "addons/" + entry.name;
        const metadata = JSON.parse(await readFile(directory + "/package.json", "utf8"));
        return [metadata.name, { directory, metadata }] as const;
      }),
  ),
);

/**
 * The core package is available before add-on bundles and declarations are produced.
 */
const built = new Set(["flower-code-analysis"]);

while (pending.size) {
  const available = [...pending].filter(([, entry]) =>
    Object.keys(entry.metadata.dependencies ?? {}).every(
      (name) => !pending.has(name) || built.has(name),
    ),
  );
  if (!available.length) throw new Error("Cyclic add-on package dependencies");
  for (const [name, { directory, metadata }] of available) {
    const sources = (await readdir(directory + "/src")).filter((file) => file.endsWith(".ts"));
    await mkdir(directory + "/dist", { recursive: true });
    await build({
      input: Object.fromEntries(
        sources.map((file) => [file.slice(0, -3), directory + "/src/" + file]),
      ),
      platform: "node",
      external: (id) =>
        Object.keys(metadata.dependencies ?? {}).some(
          (name) => id === name || id.startsWith(name + "/"),
        ),
      transform: { target: "node24" },
      output: { dir: directory + "/dist", format: "esm", sourcemap: true, cleanDir: true },
    });
    for (const file of (await readdir(directory + "/src", { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name))
      if (!file.endsWith(".ts"))
        await copyFile(directory + "/src/" + file, directory + "/dist/" + file);
    emitDeclarations(directory + "/tsconfig.json");
    built.add(name);
    pending.delete(name);
  }
}
