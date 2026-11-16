#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { fastapiAdapter } from "./index.ts";
await serveAnalyzer(fastapiAdapter);
