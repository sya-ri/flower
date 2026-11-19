#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveAnalyzer } from "flower-code-analysis";
import {
  createTypeScriptAdapter,
  type TypeScriptContext,
  type TypeScriptDeclarations,
} from "./index.ts";
import { loadExport, loadRuleSelections } from "./selections.ts";

/**
 * Combine add-on rules and declarations into the same TypeScript compiler run.
 */
async function main() {
  const { values } = parseArgs({
    options: {
      rules: { type: "string", multiple: true },
      declarations: { type: "string", multiple: true },
      libraries: { type: "string", multiple: true },
      "rule-options": { type: "string" },
    },
  });
  const selections = values.rules ?? [];
  const extensions = selections.length
    ? [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
    : undefined;
  await serveAnalyzer({
    ...createTypeScriptAdapter([], extensions),
    /**
     * Discovery only needs package scopes. Import declaration providers for analysis on demand.
     */
    async analyze(context) {
      return analyze(context, values, selections, extensions);
    },
  });
}

/**
 * Load executable selections only after the add-on protocol receives an analysis request.
 */
async function analyze(
  context: TypeScriptContext["workspace"],
  values: {
    /** Rule factory export selections. */
    rules?: string[];
    /** Explicit declaration provider exports. */
    declarations?: string[];
    /** Additional compiler library exports. */
    libraries?: string[];
    /** Declarative options for the selected rule factories. */
    "rule-options"?: string;
  },
  selections: string[],
  extensions?: string[],
) {
  const rules = await loadRuleSelections(selections, values["rule-options"]);
  const declarations: TypeScriptDeclarations[] = [];
  for (const selection of values.declarations ?? []) {
    const providers = await loadExport(selection);
    if (!Array.isArray(providers))
      throw new Error(`Expected an array of declaration providers: ${selection}`);
    declarations.push(...providers);
  }
  const libraries: string[] = [];
  for (const selection of values.libraries ?? []) {
    const names = await loadExport(selection);
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string"))
      throw new Error(`Expected an array of compiler library names: ${selection}`);
    libraries.push(...names);
  }
  const adapter = createTypeScriptAdapter(rules.factories, extensions, libraries, declarations);
  return rules.recordInput(context.root, await adapter.analyze(context));
}

await main();
