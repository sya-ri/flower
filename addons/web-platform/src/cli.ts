#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { webPlatformAdapter } from "./index.ts";
await serveAnalyzer(webPlatformAdapter);
