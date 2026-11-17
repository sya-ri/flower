#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { cloudflareRules, cloudflareDeclarations } from "./index.ts";
import { cloudflareBindingDeclarations } from "./declarations.ts";
/**
 * Worker sources may include JSX independently of their runtime environment declarations.
 */
const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

await serveAnalyzer({
  id: "cloudflare",
  extensions,
  /**
   * Existing generated binding files are scoped to their owning projects.
   */
  analyze(workspace) {
    return createTypeScriptAdapter(
      [cloudflareRules],
      extensions,
      [],
      [
        ...cloudflareDeclarations,
        ...cloudflareBindingDeclarations(
          workspace.root,
          workspace.projects.map((project) => project.root),
        ),
      ],
    ).analyze(workspace);
  },
});
