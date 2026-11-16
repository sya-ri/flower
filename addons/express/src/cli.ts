#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { expressRules } from "./index.ts";
await serveAnalyzer(
  createTypeScriptAdapter(
    [expressRules],
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  ),
);
