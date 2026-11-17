import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";
import { addHttpInput } from "@flower-code-analysis/fetch/request";

/**
 * Navigation handlers receive a controlled document's same-origin Request without claiming its runtime path.
 */
export function workboxRules(c: TypeScriptContext): TypeScriptRule {
  return {
    id: "workbox",
    /**
     * Register only the documented NavigationRoute callback; ordinary Request-shaped parameters stay unknown.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isNewExpression(node) || !node.arguments?.[0]) return;
          const imported = c.imported(node.expression);
          if (imported?.module !== "workbox-routing" || imported.name !== "NavigationRoute") return;
          for (const value of c.values(node.arguments[0]) ?? []) {
            if (value.absent || !ts.isFunctionLike(value.node) || !value.node.parameters[0])
              continue;
            addHttpInput(c, value.node.parameters[0].name, {
              address: "/{param}",
              inputKind: "request",
              inputPath: "request",
              module: "workbox-routing",
              exported: "NavigationRoute",
            });
          }
        });
    },
  };
}

/**
 * Workbox request contracts are an optional integration over explicitly selected SDK declarations.
 */
export function createWorkboxAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["workbox-routing"], dependencyRoot, [workboxRules]),
    id: "workbox",
  };
}
