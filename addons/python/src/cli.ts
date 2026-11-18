#!/usr/bin/env node
import { serveAnalyzer } from "flower-code-analysis";
import { parseArgs } from "node:util";
import { createPythonAdapter } from "./index.ts";

/** Keep explicit stub roots in the analyzer command so they can be shared in configuration. */
const { values } = parseArgs({ options: { "stub-root": { type: "string", multiple: true } } });
await serveAnalyzer(createPythonAdapter([], { stubRoots: values["stub-root"] }));
