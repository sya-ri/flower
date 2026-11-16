import { build } from "rolldown";
import { copyFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

// Keep the compiler installed as a runtime dependency and bundle the Node entry points together.
await build({
  input: { index: "src/index.ts", cli: "src/cli.ts" },
  platform: "node",
  external: ["typescript"],
  transform: { target: "node24" },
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

// Include the isolated Python worker and public type declarations in the npm package.
await copyFile("src/adapters/python.py", "dist/python.py");
execFileSync(
  process.execPath,
  ["node_modules/typescript/bin/tsc", "--project", "tsconfig.build.json"],
  { stdio: "inherit", windowsHide: true },
);
