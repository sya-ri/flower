import ts from "typescript";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";
import { sourceReferences } from "@flower-code-analysis/typescript/references";

/**
 * Components that the modules importing their module never render or reference. Nothing in the
 * analyzed sources supplies their props or context, so calls inside them are unreached code.
 * A module nobody imports may be a runtime entry, so its components stay possible roots.
 */
export function unrenderedComponents(c: TypeScriptContext) {
  const references = sourceReferences(c);
  return {
    /**
     * The reason a call never runs because an enclosing component is never rendered.
     */
    unreached(node: ts.CallExpression): string | undefined {
      return references.enclosing(node, (component) =>
        references.imported(component.name.getSourceFile()) && !references.referenced(component)
          ? `component ${component.name.text} is never rendered or referenced`
          : undefined,
      );
    },
  };
}
