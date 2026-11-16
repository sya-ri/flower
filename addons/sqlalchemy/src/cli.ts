#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { sqlalchemyAdapter } from "./index.ts";
await serveAnalyzer(sqlalchemyAdapter);
