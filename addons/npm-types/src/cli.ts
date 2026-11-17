#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveAnalyzer } from "flower-code-analysis";
import { createNpmTypesAdapter } from "./index.ts";

/**
 * Package selection and an optional dependency cache are explicit trusted analyzer arguments.
 */
const { values } = parseArgs({
  options: { package: { type: "string", multiple: true }, "dependency-root": { type: "string" } },
});
if (!values.package?.length)
  throw new Error("Select installed declaration packages with --package");
await serveAnalyzer(createNpmTypesAdapter(values.package, values["dependency-root"]));
