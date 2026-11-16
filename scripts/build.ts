import { build } from "esbuild";

/** Parser dependencies remain installed packages; the public API is a Node ESM bundle. */
await build({ entryPoints: ["src/index.ts"], bundle: true, platform: "node", format: "esm", packages: "external", target: "node24", outdir: "dist", sourcemap: true });
