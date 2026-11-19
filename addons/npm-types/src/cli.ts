#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveAnalyzer } from "flower-code-analysis";
import { loadRuleSelections } from "@flower-code-analysis/typescript/selections";
import { createNpmTypesAdapter } from "./index.ts";

/**
 * Package selection, an optional dependency cache, and framework rules are explicit trusted
 * analyzer arguments. Selecting rules here lets one compiler run share dependency types with them.
 */
const { values } = parseArgs({
  options: {
    package: { type: "string", multiple: true },
    "dependency-root": { type: "string" },
    "from-manifest": { type: "boolean" },
    cache: { type: "string" },
    rules: { type: "string", multiple: true },
    "rule-options": { type: "string" },
  },
});
if (!values.package?.length && !values["from-manifest"])
  throw new Error("Select installed declarations with --package or --from-manifest");
/**
 * Declaration-only analysis used when no framework rules are selected.
 */
const base = createNpmTypesAdapter(
  values.package ?? [],
  values["dependency-root"],
  [],
  values["from-manifest"],
  values.cache,
);
await serveAnalyzer({
  ...base,
  /**
   * Import selected rule modules only after the add-on protocol receives an analysis request.
   */
  async analyze(context) {
    if (!values.rules?.length) return base.analyze(context);
    const rules = await loadRuleSelections(values.rules, values["rule-options"]);
    const adapter = createNpmTypesAdapter(
      values.package ?? [],
      values["dependency-root"],
      rules.factories,
      values["from-manifest"],
      values.cache,
    );
    return rules.recordInput(context.root, await adapter.analyze(context));
  },
});
