#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { openapiAdapter } from "./index.ts";
await serveAnalyzer(openapiAdapter);
