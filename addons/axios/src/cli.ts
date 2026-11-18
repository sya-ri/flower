#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { axiosAdapter } from "./index.ts";

await serveAnalyzer(axiosAdapter);
