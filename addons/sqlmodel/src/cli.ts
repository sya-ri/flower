#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { sqlmodelAdapter } from "./index.ts";
await serveAnalyzer(sqlmodelAdapter);
