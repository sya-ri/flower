#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { tanstackRules } from "./index.ts";
await serveAnalyzer(
  createTypeScriptAdapter(
    [tanstackRules],
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  ),
);
