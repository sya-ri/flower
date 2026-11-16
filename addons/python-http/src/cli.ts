#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { pythonHttpAdapter } from "./index.ts";
await serveAnalyzer(pythonHttpAdapter);
