import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import type { TypeScriptContext } from "./index.ts";
import { resolve } from "node:path";

/**
 * Object-shaped library arguments retain source function references without proving execution.
 */
export function libraryCallbacks(
  c: TypeScriptContext,
  call: ts.CallExpression | ts.NewExpression,
): void {
  /**
   * Inspect explicit object and array members without entering callback implementation bodies.
   */
  const visit = (value: ts.Node) => {
    const callback = c.target(value);
    if (callback) {
      c.addEdge(
        c.owner(call),
        callback,
        value,
        "reference",
        "inferred",
        "library-option-reference",
      );
      return;
    }
    if (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isNonNullExpression(value)
    )
      visit(value.expression);
    else if (ts.isObjectLiteralExpression(value))
      for (const property of value.properties) {
        if (ts.isPropertyAssignment(property)) visit(property.initializer);
        else if (ts.isShorthandPropertyAssignment(property)) visit(property.name);
        else if (ts.isMethodDeclaration(property)) visit(property);
      }
    else if (ts.isArrayLiteralExpression(value))
      for (const element of value.elements) visit(element);
  };
  for (const argument of call.arguments ?? []) if (!c.target(argument)) visit(argument);
}

/**
 * Preserve declared import identities without claiming that their implementation bodies were parsed.
 */
export function libraryBoundary(
  c: TypeScriptContext,
  node: ts.Node,
  declared: (name: string, file: string) => boolean,
): GraphNode | undefined {
  /**
   * Immutable aliases and namespace members retain import identity; opaque factory returns do not.
   */
  const imported = (
    value: ts.Node,
    seen = new Set<ts.Node>(),
  ): ReturnType<TypeScriptContext["imported"]> => {
    if (seen.has(value)) return;
    seen.add(value);
    if (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isNonNullExpression(value)
    )
      return imported(value.expression, seen);
    const direct = c.imported(value);
    if (direct)
      return declared(
        direct.module,
        direct.declarationFile
          ? resolve(c.workspace.root, direct.declarationFile)
          : value.getSourceFile().fileName,
      )
        ? direct
        : undefined;
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      const member = ts.isPropertyAccessExpression(value)
        ? value.name.text
        : value.argumentExpression && ts.isStringLiteralLike(value.argumentExpression)
          ? value.argumentExpression.text
          : undefined;
      if (member === undefined) return;
      const owner = imported(value.expression, seen);
      if (owner)
        return {
          module: owner.module,
          name: owner.name === "*" ? member : `${owner.name}.${member}`,
        };
    }
    const declaration = c.declaration(value);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
    )
      return imported(declaration.initializer, seen);
  };
  const dependency = imported(node);
  if (!dependency) return;
  const owner = c.source(node);
  return c.addNode("external", `${dependency.module}::${dependency.name}`, node, {
    id: `library:${owner.projectId}:${dependency.module}:${dependency.name}`,
    runtime: "library",
    layer: "library",
    properties: {
      sourceRole: "reference",
      libraryModule: dependency.module,
      libraryExport: dependency.name,
      implementationCaptured: false,
    },
  });
}
