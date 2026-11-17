#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { nodeAdapter } from "./index.ts";
await serveAnalyzer(nodeAdapter);
