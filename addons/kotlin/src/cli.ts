#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { serveAnalyzer } from "flower-code-analysis";
import { createKotlinAdapter, type KotlinIndex, type KotlinRuleFactory } from "./index.ts";

/**
 * Import a `module#export` selection from a trusted add-on.
 */
async function loadExport(selection: string): Promise<unknown> {
  const separator = selection.lastIndexOf("#");
  if (separator <= 0 || separator === selection.length - 1)
    throw new Error(`Expected an add-on selection in module#export form: ${selection}`);
  const module = selection.slice(0, separator);
  const specifier =
    isAbsolute(module) || module.startsWith(".") ? pathToFileURL(resolve(module)).href : module;
  const exports = await import(specifier);
  const name = selection.slice(separator + 1);
  if (!Object.hasOwn(exports, name)) throw new Error(`Missing add-on export: ${selection}`);
  return exports[name];
}

/**
 * Command-line selections: evidence directories, rules, and extra file extensions.
 */
const { values } = parseArgs({
  options: {
    index: { type: "string", multiple: true },
    rules: { type: "string", multiple: true },
    "rule-options": { type: "string" },
    extension: { type: "string", multiple: true },
  },
});
/**
 * Evidence directories with the workspace roots their paths are relative to.
 */
const indexes: KotlinIndex[] = (values.index ?? []).map((value) => {
  const separator = value.indexOf("=");
  if (separator <= 0)
    throw new Error(`Expected --index <workspace root>=<evidence directory>: ${value}`);
  return { root: value.slice(0, separator), directory: value.slice(separator + 1) };
});
/**
 * Rule options keyed by the exact rule selection.
 */
const options: Record<string, unknown> = values["rule-options"]
  ? JSON.parse(readFileSync(values["rule-options"], "utf8"))
  : {};
for (const key of Object.keys(options))
  if (!(values.rules ?? []).includes(key))
    throw new Error(`Rule options supplied for an unselected rule: ${key}`);
/**
 * Selected rule factories bound to their options.
 */
const rules = await Promise.all(
  (values.rules ?? []).map(async (selection) => {
    const factory = (await loadExport(selection)) as KotlinRuleFactory;
    if (typeof factory !== "function") throw new Error(`Expected a rule factory: ${selection}`);
    return (context: Parameters<KotlinRuleFactory>[0]) => factory(context, options[selection]);
  }),
);
await serveAnalyzer(
  createKotlinAdapter(indexes, rules, [".kt", ".kts", ...(values.extension ?? [])]),
);
