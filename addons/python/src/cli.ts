#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { pythonAdapter } from "./index.ts";
await serveAnalyzer(pythonAdapter);
