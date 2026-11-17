import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { callbackInputs } from "@flower-code-analysis/typescript/callbacks";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";
import { authProviders } from "./providers.ts";

/**
 * Better Auth middleware receives a runtime context rather than application callback props.
 */
export function betterAuthRules(c: TypeScriptContext): TypeScriptRule {
  const inputs = callbackInputs(c);
  const providers = authProviders(c);
  return {
    id: "better-auth",
    resolveValue: providers.resolveValue,
    /**
     * Seed only the documented middleware factory's captured first callback parameter.
     */
    prepare() {
      providers.prepare?.();
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node) || !node.arguments[0]) return;
          const dependency = c.dependency(node.expression);
          if (
            dependency?.properties?.libraryModule !== "better-auth/api" ||
            dependency.properties.libraryExport !== "createAuthMiddleware"
          )
            return;
          for (const value of c.values(node.arguments[0]) ?? [])
            if (!value.absent)
              inputs.register(value.node, 0, {
                module: "better-auth/api",
                exported: "createAuthMiddleware",
                members: [
                  "redirect",
                  "context.logger.warn",
                  "context.internalAdapter.createAccount",
                ],
                providers: ["better-auth", "@better-auth/", "better-call"],
              });
        });
    },
    /**
     * Other SDK-shaped application callback values retain their original uncertainty.
     */
    call(node) {
      providers.call?.(node);
      return inputs.call(node);
    },
  };
}

/**
 * Better Auth semantics remain an optional analyzer outside the core and language adapter.
 */
export function createBetterAuthAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["better-auth"], dependencyRoot, [betterAuthRules]),
    id: "better-auth",
  };
}

/**
 * Standalone analysis reads installed SDK declarations without executing dependency code.
 */
export const betterAuthAdapter = createBetterAuthAdapter();
