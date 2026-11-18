#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { fetchRules, serverHttpRules } from "./index.ts";
await serveAnalyzer(
  createTypeScriptAdapter(
    [fetchRules, serverHttpRules],
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  ),
);
