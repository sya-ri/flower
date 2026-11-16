#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { createTypeScriptAdapter } from "./index.ts";
await serveAnalyzer(createTypeScriptAdapter());
