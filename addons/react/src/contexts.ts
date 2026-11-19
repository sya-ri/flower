import ts from "typescript";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import type { ReactTarget } from "./props.ts";

/**
 * Context callbacks resolve only when captured providers agree on one implementation.
 * Distinct providers and opaque values retain uncertainty until provider scope can be proved.
 */
export function reactContexts(c: TypeScriptContext, api: (node: ts.Node) => string | undefined) {
  const providers = new Map<ts.CallExpression, ts.Node[]>();

  /**
   * Follow immutable context aliases without trusting an object's name or TypeScript annotation.
   */
  function creation(node: ts.Node, seen = new Set<ts.Node>()): ts.CallExpression | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isCallExpression(node) && api(node.expression) === "createContext") return node;
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return creation(declaration.initializer, seen);
  }

  /**
   * Match actual React context reads, including constant aliases of the returned callback.
   */
  function read(node: ts.Node, seen = new Set<ts.Node>()): ts.CallExpression | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (
      ts.isCallExpression(node) &&
      ["useContext", "use"].includes(api(node.expression) ?? "") &&
      node.arguments[0] &&
      creation(node.arguments[0])
    )
      return node;
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return read(declaration.initializer, seen);
  }

  return {
    read,
    /**
     * Members read from a context value: each provider's value, and the default outside providers.
     */
    members(node: ts.Node, path: readonly string[]): ReturnType<TypeScriptContext["values"]> {
      if (!ts.isCallExpression(node) || !path.length) return;
      const usage = read(node);
      const context = usage && creation(usage.arguments[0]);
      const supplied = context && providers.get(context);
      if (!context?.arguments[0] || !supplied?.length) return;
      // A provider with spread attributes supplies an unknown value.
      if (supplied.some((value) => ts.isJsxOpeningLikeElement(value))) return;
      const values = [context.arguments[0], ...supplied].map((value) => c.values(value, path));
      return values.every((value) => value !== undefined)
        ? values.flatMap((value) => value!)
        : undefined;
    },
    /**
     * Source providers are collected before callback resolution and are never executed.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
          const tag = node.tagName;
          const context = creation(
            ts.isPropertyAccessExpression(tag) && tag.name.text === "Provider"
              ? tag.expression
              : tag,
          );
          if (!context) return;
          const attributes = node.attributes.properties;
          if (attributes.some(ts.isJsxSpreadAttribute)) {
            providers.set(context, [...(providers.get(context) ?? []), node]);
            return;
          }
          const value = attributes.find(
            (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === "value",
          );
          const expression =
            value &&
            ts.isJsxAttribute(value) &&
            value.initializer &&
            ts.isJsxExpression(value.initializer)
              ? value.initializer.expression
              : undefined;
          providers.set(context, [...(providers.get(context) ?? []), expression ?? node]);
        });
    },
    /**
     * A single known implementation can be absent outside its provider; absence is not execution.
     */
    values(
      node: ts.Node,
      resolve: (node: ts.Node) => ReactTarget[] | undefined,
    ): ReactTarget[] | undefined {
      const usage = read(node);
      const context = usage && creation(usage.arguments[0]);
      if (!context?.arguments[0]) return;
      const inputs = [context.arguments[0], ...(providers.get(context) ?? [])];
      const values = inputs.map((value) => resolve(value));
      if (values.some((value) => !value?.length)) return;
      const targets = values.flatMap((value) => value!);
      if (
        new Set(
          targets
            .filter((value) => !value.target.properties?.valueAbsent)
            .map((value) => value.target.id),
        ).size > 1
      )
        return;
      return targets.map((value) => ({ target: value.target }));
    },
  };
}
