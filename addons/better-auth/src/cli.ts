#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveAnalyzer } from "flower-code-analysis";
import { createBetterAuthAdapter } from "./index.ts";

/**
 * A separate dependency cache can supply declarations for a clean source checkout.
 */
const { values } = parseArgs({ options: { "dependency-root": { type: "string" } } });
await serveAnalyzer(createBetterAuthAdapter(values["dependency-root"]));
