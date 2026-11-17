import { createRequire } from "node:module";
import { dirname } from "node:path";
import { readFileSync } from "node:fs";
import type { TypeScriptDeclarations } from "@flower-code-analysis/typescript";

/**
 * Resolve the optional platform add-on's own typings without loading target-generated environments.
 */
const require = createRequire(import.meta.url);

/**
 * Worker platform declarations retain standard API identity independently of project bindings.
 */
const metadataPath = require.resolve("@cloudflare/workers-types/package.json");

/**
 * The selected public declaration package version remains visible in typed graph boundaries.
 */
const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));

/**
 * Bindings remain caller-scoped source evidence; these declarations supply runtime types only.
 */
export const cloudflareDeclarations: TypeScriptDeclarations[] = [
  {
    name: "@cloudflare/workers-types",
    version: metadata.version,
    root: dirname(metadataPath),
    files: ["index.d.ts"],
    standard: true,
  },
];
