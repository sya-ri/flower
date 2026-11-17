import { createRequire } from "node:module";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { readFileSync, existsSync, realpathSync, statSync } from "node:fs";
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

/**
 * Select existing Wrangler binding declarations per project without running generators or application code.
 */
export function cloudflareBindingDeclarations(
  root: string,
  projects: readonly string[],
): TypeScriptDeclarations[] {
  const workspace = realpathSync(root);
  return projects.flatMap((project) => {
    const directory = resolve(root, project);
    const filename = resolve(directory, "worker-configuration.d.ts");
    if (
      !existsSync(filename) ||
      !["wrangler.jsonc", "wrangler.json", "wrangler.toml"].some((name) =>
        existsSync(resolve(directory, name)),
      )
    )
      return [];
    const path = relative(workspace, realpathSync(filename));
    if (
      isAbsolute(path) ||
      path === ".." ||
      path.startsWith("../") ||
      path.startsWith("..\\") ||
      statSync(filename).size > 4 * 1024 * 1024
    )
      return [];
    return [
      {
        name: "cloudflare-generated-bindings",
        root: directory,
        files: ["worker-configuration.d.ts"],
        projects: [project],
        standard: true,
      },
    ];
  });
}
