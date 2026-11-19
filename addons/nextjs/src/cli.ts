#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";
import { nextRules } from "./index.ts";
await serveAnalyzer(
  createTypeScriptAdapter([nextRules], [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]),
);
