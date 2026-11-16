#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { pythonSqlAdapter } from "./index.ts";
await serveAnalyzer(pythonSqlAdapter);
