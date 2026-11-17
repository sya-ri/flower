import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import type { TypeScriptContext, TypeScriptDeclarations } from "./index.ts";

/**
 * An external value keeps the source occurrence of its supplying import or factory.
 */
interface LibraryValue {
  /**
   * Declared external dependency supplying the value.
   */
  dependency: GraphNode;

  /**
   * Captured source occurrence that produced the value.
   */
  expression: ts.Node;
}

/**
 * Trace callable declaration ownership without treating application callback types as implementations.
 */
export function libraryValueTarget(
  c: TypeScriptContext,
  node: ts.Node,
  signature: ts.Node | undefined,
  providerFor: (node: ts.Node) => TypeScriptDeclarations | undefined,
): GraphNode | undefined {
  const direct = c.dependency(node);
  if (direct) return direct;

  /**
   * Follow imported SDK values and immutable factory outputs while leaving source factories opaque.
   */
  function origin(value: ts.Node, seen = new Set<ts.Node>()): LibraryValue | undefined {
    if (seen.has(value)) return;
    seen.add(value);
    const imported = c.dependency(value);
    if (imported) return { dependency: imported, expression: value };
    if (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isNonNullExpression(value) ||
      ts.isAwaitExpression(value)
    )
      return origin(value.expression, seen);
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
      return origin(value.expression, seen);
    if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
      const factory = c.dependency(value.expression);
      if (factory) return { dependency: factory, expression: value };
      return origin(value.expression, seen);
    }
    const declaration = c.binding(value);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return origin(declaration.initializer, seen);
    if (
      declaration &&
      ts.isBindingElement(declaration) &&
      ts.isVariableDeclaration(declaration.parent.parent)
    ) {
      const variable = declaration.parent.parent;
      if (
        ts.isVariableDeclarationList(variable.parent) &&
        variable.parent.flags & ts.NodeFlags.Const &&
        variable.initializer
      )
        return origin(variable.initializer, seen);
    }
    if (
      declaration &&
      ts.isPropertyDeclaration(declaration) &&
      declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword) &&
      declaration.initializer
    )
      return origin(declaration.initializer, seen);
  }

  const declared = c.declaration(node);
  const value = origin(node);
  const declaration =
    declared && providerFor(declared)
      ? declared
      : value && signature && providerFor(signature)
        ? signature
        : undefined;
  if (!declaration) return;
  const provider = providerFor(declaration)!;
  const ownedMethod =
    ts.isClassLike(declaration.parent) ||
    (provider.standard &&
      (ts.isMethodSignature(declaration) ||
        ts.isMethodDeclaration(declaration) ||
        ts.isFunctionDeclaration(declaration)));
  if (!ownedMethod && !value) return;

  const memberName =
    "name" in declaration && declaration.name && ts.isIdentifier(declaration.name as ts.Node)
      ? (declaration.name as ts.Identifier).text
      : undefined;
  if (value && !ownedMethod && !memberName) {
    const location = c.location(value.expression);
    return c.addNode("external", `${value.dependency.label} returned callable`, value.expression, {
      id: `library-return:${location.file}:${location.line}:${location.column}:${value.dependency.id}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: String(value.dependency.properties?.libraryModule),
        libraryExport: String(value.dependency.properties?.libraryExport),
        returnedFunction: true,
        implementationCaptured: false,
        standardLibrary: provider.standard === true,
        declarationPackage: provider.name,
        ...(provider.version ? { declarationVersion: provider.version } : {}),
      },
    });
  }
  const parent = declaration.parent;
  const container =
    "name" in parent && parent.name && ts.isIdentifier(parent.name as ts.Node)
      ? (parent.name as ts.Identifier).text
      : "";
  const name =
    "name" in declaration && declaration.name && ts.isIdentifier(declaration.name as ts.Node)
      ? (declaration.name as ts.Identifier).text
      : undefined;
  if (!name) return;
  const exported = container ? `${container}.${name}` : name;
  return c.addNode("external", `${provider.name}::${exported}`, node, {
    id: `library:${c.source(node).projectId}:${provider.name}:${exported}`,
    runtime: "library",
    layer: "library",
    properties: {
      sourceRole: "reference",
      libraryModule: provider.name,
      libraryExport: exported,
      implementationCaptured: false,
      standardLibrary: provider.standard === true,
      declarationPackage: provider.name,
      ...(provider.version ? { declarationVersion: provider.version } : {}),
    },
  });
}
