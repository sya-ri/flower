#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { reactAdapter } from "./index.ts";
await serveAnalyzer(reactAdapter);
