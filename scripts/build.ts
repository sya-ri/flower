import { build } from "esbuild";
import { copyFile } from "node:fs/promises";

/** Parser dependencies remain installed packages; the public API is a Node ESM bundle. */
await build({ entryPoints: ["src/index.ts"], bundle: true, platform: "node", format: "esm", packages: "external", target: "node24", outdir: "dist", sourcemap: true });
await copyFile("src/adapters/python.py", "dist/python.py");
