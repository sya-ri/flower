#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { cloudflareRules, cloudflareDeclarations } from "./index.ts";
await serveAnalyzer(
  createTypeScriptAdapter(
    [cloudflareRules],
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    [],
    cloudflareDeclarations,
  ),
);
