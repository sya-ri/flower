#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { configurationInput, serveAnalyzer } from "flower-code-analysis";
import {
  createTypeScriptAdapter,
  type TypeScriptContext,
  type TypeScriptDeclarations,
  type TypeScriptRuleFactory,
} from "./index.ts";

/**
 * Executable configuration explicitly selects named exports from trusted installed add-ons.
 */
async function loadExport(selection: string): Promise<unknown> {
  const separator = selection.lastIndexOf("#");
  if (separator <= 0 || separator === selection.length - 1)
    throw new Error(`Expected an add-on selection in module#export form: ${selection}`);
  const module = selection.slice(0, separator);
  const exported = selection.slice(separator + 1);
  const specifier =
    isAbsolute(module) || module.startsWith(".") ? pathToFileURL(resolve(module)).href : module;
  const exports = await import(specifier);
  if (!Object.hasOwn(exports, exported)) throw new Error(`Missing add-on export: ${selection}`);
  return exports[exported];
}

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
  const optionsFile = values["rule-options"] && resolve(values["rule-options"]);
  const optionsText = optionsFile ? readFileSync(optionsFile, "utf8") : undefined;
  const options: unknown = optionsText === undefined ? {} : JSON.parse(optionsText);
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new Error("Rule options must be a JSON object keyed by rule selection");
  const selections = values.rules ?? [];
  if (new Set(selections).size !== selections.length)
    throw new Error("Duplicate TypeScript rule selection");
  for (const key of Object.keys(options))
    if (!selections.includes(key))
      throw new Error(`Rule options supplied for an unselected rule: ${key}`);
  const factories = await Promise.all(
    selections.map(async (selection): Promise<TypeScriptRuleFactory> => {
      const factory = await loadExport(selection);
      if (typeof factory !== "function") throw new Error(`Expected a rule factory: ${selection}`);
      return (context: TypeScriptContext) =>
        factory(context, (options as Record<string, unknown>)[selection]);
    }),
  );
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
  const adapter = createTypeScriptAdapter(
    factories,
    factories.length ? [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] : undefined,
    libraries,
    declarations,
  );
  await serveAnalyzer({
    ...adapter,
    /**
     * Record the selected data file as an analysis input when it belongs to the workspace.
     */
    async analyze(context) {
      const fragment = await adapter.analyze(context);
      const input = optionsFile && configurationInput(context.root, optionsFile, optionsText);
      if (input && !fragment.inputs?.some((item) => item.file === input.file))
        (fragment.inputs ??= []).push(input);
      return fragment;
    },
  });
}

await main();
