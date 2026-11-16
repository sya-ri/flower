import { build } from "esbuild";
import { copyFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

/**
 * Parser dependencies remain installed packages; the public API is a Node ESM bundle.
 */
await build({
  entryPoints: ["src/index.ts", "src/cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  target: "node24",
  outdir: "dist",
  sourcemap: true,
});
await build({
  entryPoints: ["src/viewer/viewer.ts"],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  outfile: "dist/assets/viewer.js",
  minify: true,
  legalComments: "inline",
});
await copyFile("src/adapters/python.py", "dist/python.py");
execFileSync(
  process.execPath,
  ["node_modules/typescript/bin/tsc", "--project", "tsconfig.build.json"],
  { stdio: "inherit", windowsHide: true },
);
