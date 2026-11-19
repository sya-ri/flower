import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { callbackInputs } from "@flower-code-analysis/typescript/callbacks";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";

/**
 * Declaration packages allowed to define zustand's state creator inputs.
 */
const providers = ["zustand"];

/**
 * Store factories and middlewares whose argument is a state creator, with that argument's index.
 * See https://zustand.docs.pmnd.rs/apis/create-store and the middleware reference pages.
 */
const creatorArguments: Record<string, Record<string, number>> = {
  zustand: { create: 0, createStore: 0 },
  "zustand/vanilla": { createStore: 0 },
  "zustand/react": { create: 0 },
  "zustand/traditional": { createWithEqualityFn: 0 },
  "zustand/middleware": { persist: 0, devtools: 0, subscribeWithSelector: 0, combine: 1 },
  "zustand/middleware/immer": { immer: 0 },
};

/**
 * Store API members that zustand supplies to a state creator's third parameter.
 */
const storeApiMembers = ["setState", "getState", "getInitialState", "subscribe"];

/**
 * zustand calls a state creator with `set`, `get`, and the store API; none are application code.
 */
export function zustandRules(c: TypeScriptContext): TypeScriptRule {
  const inputs = callbackInputs(c);

  /**
   * Identify a documented factory call, including the curried `create<T>()(creator)` form.
   */
  const creatorIndex = (node: ts.CallExpression): number | undefined => {
    for (const callee of [
      node.expression,
      ts.isCallExpression(node.expression) && !node.expression.arguments.length
        ? node.expression.expression
        : undefined,
    ]) {
      if (!callee) continue;
      const dependency = c.dependency(callee);
      const module = dependency?.properties?.libraryModule;
      const exported = dependency?.properties?.libraryExport;
      if (typeof module !== "string" || typeof exported !== "string") continue;
      const index = creatorArguments[module]?.[exported];
      if (index !== undefined) return index;
    }
    return undefined;
  };

  /**
   * Register a state creator, following source factories that return one.
   */
  const registerCreator = (node: ts.Node, seen = new Set<ts.Node>()): void => {
    if (seen.has(node)) return;
    seen.add(node);
    // Every factory calls its state creator with the same documented `StateCreator` inputs.
    const contract = { module: "zustand", exported: "StateCreator", providers };
    inputs.register(node, 0, { ...contract, members: [""] });
    inputs.register(node, 1, { ...contract, members: [""] });
    inputs.register(node, 2, { ...contract, members: storeApiMembers });
    if (ts.isCallExpression(node)) {
      const returns = completeFactoryReturns(c.declaration(node.expression));
      for (const value of returns ?? []) registerCreator(value, seen);
    }
  };

  return {
    id: "zustand",

    /**
     * Seed state creator parameters before ordinary call traversal begins.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          const index = creatorIndex(node);
          const argument = index === undefined ? undefined : node.arguments[index];
          if (!argument) return;
          for (const value of c.values(argument) ?? [])
            if (!value.absent) registerCreator(value.node);
        });
    },

    /**
     * Calls to the supplied `set`, `get`, and store API become library boundaries.
     */
    call(node) {
      return inputs.call(node);
    },
  };
}

/**
 * zustand semantics remain an optional analyzer outside the core and language adapter.
 */
export function createZustandAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["zustand"], dependencyRoot, [zustandRules]),
    id: "zustand",
  };
}

/**
 * Standalone analysis reads installed zustand declarations without executing dependency code.
 */
export const zustandAdapter = createZustandAdapter();
