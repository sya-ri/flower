import ts from "typescript";
import { walk, type TypeScriptContext, type TypeScriptRule } from "./index.ts";

/**
 * Private native Set registrations can supply source callback values to a captured for-of loop.
 */
export function collectionRules(c: TypeScriptContext): TypeScriptRule {
  const registrations = new Map<ts.VariableDeclaration, ts.Node[] | false>();

  /**
   * Compiler declarations distinguish runtime collections from application objects with matching names.
   */
  function standard(node: ts.Node, name: string): boolean {
    const declaration = c.declaration(node);
    const provider = declaration && c.declarationProvider(declaration);
    return (
      !!declaration &&
      provider?.standard === true &&
      provider.name.startsWith("lib.") &&
      "name" in declaration &&
      !!declaration.name &&
      (declaration.name as ts.Node).getText() === name
    );
  }

  /**
   * Only constant local Set instances and their constant aliases establish a collection identity.
   */
  function root(node: ts.Node, seen = new Set<ts.Node>()): ts.VariableDeclaration | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return root(node.expression, seen);
    const declaration = c.binding(node);
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer
    )
      return;
    const initial = declaration.initializer;
    if (ts.isNewExpression(initial) && standard(initial.expression, "Set")) return declaration;
    if (ts.isIdentifier(initial)) return root(initial, seen);
  }

  /**
   * Escaping containers, extracted mutators, spreads, and unknown writes prevent a complete registration set.
   */
  function contents(declaration: ts.VariableDeclaration): ts.Node[] | undefined {
    const cached = registrations.get(declaration);
    if (cached !== undefined) return cached || undefined;
    const initial = declaration.initializer;
    if (!initial || !ts.isNewExpression(initial)) return;
    const iterable = initial.arguments?.[0];
    if (
      iterable &&
      (!ts.isArrayLiteralExpression(iterable) || iterable.elements.some(ts.isSpreadElement))
    ) {
      registrations.set(declaration, false);
      return;
    }
    const values: ts.Node[] =
      iterable && ts.isArrayLiteralExpression(iterable) ? [...iterable.elements] : [];
    const statement = declaration.parent.parent;
    let known = !(
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    );
    for (const file of c.files)
      walk(file, (node) => {
        if (!known || !ts.isIdentifier(node) || root(node) !== declaration) return;
        const parent = node.parent;
        if (
          ts.isVariableDeclaration(parent) &&
          (parent.name === node || parent.initializer === node)
        )
          return;
        if (ts.isForOfStatement(parent) && parent.expression === node) return;
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
          if (parent.name.text === "size") return;
          const call = parent.parent;
          const method = parent.name.text;
          if (
            ts.isCallExpression(call) &&
            call.expression === parent &&
            ["add", "delete", "clear", "has", "values", "keys", "entries"].includes(method) &&
            standard(parent, method)
          ) {
            if (method === "add") {
              if (!call.arguments[0] || call.arguments.some(ts.isSpreadElement)) known = false;
              else values.push(call.arguments[0]);
            }
            return;
          }
        }
        known = false;
      });
    registrations.set(declaration, known ? values : false);
    return known ? values : undefined;
  }

  return {
    id: "typescript-collections",
    /**
     * Iteration retains possible registered callbacks; it does not assert that each subscription executes.
     */
    resolveValue(node, path) {
      const declaration = c.binding(node);
      if (
        !declaration ||
        !ts.isVariableDeclaration(declaration) ||
        declaration.initializer ||
        !ts.isVariableDeclarationList(declaration.parent) ||
        !ts.isForOfStatement(declaration.parent.parent)
      )
        return;
      const loop = declaration.parent.parent;
      let iterable = loop.expression;
      if (
        ts.isCallExpression(iterable) &&
        ts.isPropertyAccessExpression(iterable.expression) &&
        ["values", "keys"].includes(iterable.expression.name.text) &&
        standard(iterable.expression, iterable.expression.name.text)
      )
        iterable = iterable.expression.expression;
      const collection = root(iterable);
      const elements = collection && contents(collection);
      const values = elements?.map((element) => c.values(element, path));
      if (!values?.length || values.some((value) => value === undefined)) return;
      const supplied = values.flatMap((value) => value!);
      for (const value of supplied) {
        const target = value.target ?? c.target(value.node) ?? c.libraryTarget(value.node);
        if (target && value.origin)
          c.addEdge(
            c.owner(value.origin),
            target,
            value.origin,
            "reference",
            "inferred",
            "typescript-set-registration",
          );
      }
      // A shared registry dispatches every possible registration, rather than selecting one supplying caller.
      return supplied.map((value) => ({ ...value, origin: undefined }));
    },
  };
}
