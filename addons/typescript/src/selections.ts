import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { configurationInput, type AnalysisFragment } from "flower-code-analysis";
import type { TypeScriptContext, TypeScriptRuleFactory } from "./index.ts";

/**
 * Executable configuration explicitly selects named exports from trusted installed add-ons.
 */
export async function loadExport(selection: string): Promise<unknown> {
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
 * Selected rule factories and the declarative options file that configured them.
 */
export interface RuleSelections {
  /**
   * Rule factories bound to their per-selection options.
   */
  factories: TypeScriptRuleFactory[];

  /**
   * Record the options file as an analysis input so freshness checks notice edits.
   */
  recordInput(root: string, fragment: AnalysisFragment): AnalysisFragment;
}

/**
 * Load `module#export` rule selections and options keyed by the exact selection string.
 */
export async function loadRuleSelections(
  selections: readonly string[],
  optionsPath?: string,
): Promise<RuleSelections> {
  const optionsFile = optionsPath && resolve(optionsPath);
  const optionsText = optionsFile ? readFileSync(optionsFile, "utf8") : undefined;
  const options: unknown = optionsText === undefined ? {} : JSON.parse(optionsText);
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new Error("Rule options must be a JSON object keyed by rule selection");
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
  return {
    factories,
    /**
     * Attach the options file fingerprint once, even when several rules share it.
     */
    recordInput(root, fragment) {
      const input = optionsFile && configurationInput(root, optionsFile, optionsText);
      if (input && !fragment.inputs?.some((item) => item.file === input.file))
        (fragment.inputs ??= []).push(input);
      return fragment;
    },
  };
}
