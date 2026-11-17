import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import { callbackInputs } from "@flower-code-analysis/typescript/callbacks";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";

/**
 * Milkdown extension factories supply previous schemas and node-view position callbacks.
 */
export function milkdownRules(c: TypeScriptContext): TypeScriptRule {
  const inputs = callbackInputs(c);
  return {
    id: "milkdown",
    /**
     * Schema extensions and node views have distinct documented callback input contracts.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          const dependency = c.dependency(node.expression);
          const module = dependency?.properties?.libraryModule;
          const exported = dependency?.properties?.libraryExport;
          if (
            typeof module !== "string" ||
            !module.startsWith("@milkdown/") ||
            typeof exported !== "string"
          )
            return;
          const providers = ["@milkdown/", "prosemirror-"];
          if (exported.endsWith(".extendSchema") && node.arguments[0]) {
            for (const value of c.values(node.arguments[0]) ?? [])
              if (!value.absent)
                inputs.register(value.node, 0, { module, exported, members: [""], providers });
          }
          if (exported === "$view" && node.arguments[1]) {
            for (const value of c.values(node.arguments[1]) ?? []) {
              const declaration = value.node;
              if (
                !(
                  ts.isArrowFunction(declaration) ||
                  ts.isFunctionExpression(declaration) ||
                  ts.isFunctionDeclaration(declaration)
                )
              )
                continue;
              for (const returned of completeFactoryReturns(declaration) ?? [])
                inputs.register(returned, 2, { module, exported, members: [""], providers });
            }
          }
        });
    },
    /**
     * Arbitrary schema callbacks and configured render functions remain outside this contract.
     */
    call: inputs.call,
  };
}

/**
 * Milkdown contracts can be selected independently of JSX or a UI framework.
 */
export function createMilkdownAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["@milkdown/kit"], dependencyRoot, [milkdownRules]),
    id: "milkdown",
  };
}

/**
 * Standalone analysis selects installed Milkdown types while excluding runtime implementations.
 */
export const milkdownAdapter = createMilkdownAdapter();
