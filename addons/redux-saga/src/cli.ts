#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { reduxSagaRules } from "./index.ts";
await serveAnalyzer(
  createTypeScriptAdapter(
    [reduxSagaRules],
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  ),
);
