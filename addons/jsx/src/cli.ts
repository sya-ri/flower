#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { jsxAdapter } from "./index.ts";
await serveAnalyzer(jsxAdapter);
