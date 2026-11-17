import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";

/**
 * Optional framework adapters can describe a registered runtime HTTP input without capturing its implementation.
 */
export interface HttpInputEvidence {
  /**
   * Known URL prefix or pattern; unknown path segments remain explicit placeholders.
   */
  address?: string;

  /**
   * A declared logical receiver can be known while its injected address stays opaque.
   */
  targetId?: string;

  /**
   * Request inputs retain their supplied method; URL inputs default to fetch's GET semantics.
   */
  inputKind: "url" | "request";

  /**
   * A method established by the runtime registration contract, independently of a later init override.
   */
  method?: string;

  /**
   * Verified registration module supplying this input.
   */
  module: string;

  /**
   * Public registration export identifying the runtime contract.
   */
  exported: string;

  /**
   * Dot-separated member path below the recorded source binding.
   */
  inputPath?: string;
}

/**
 * Publish a portable source-binding fact; captured writes prevent a runtime input from being assumed unchanged.
 */
export function addHttpInput(
  c: TypeScriptContext,
  node: ts.Node,
  evidence: HttpInputEvidence,
): GraphNode | undefined {
  if (evidence.address === undefined && !evidence.targetId)
    throw new Error("An HTTP input needs address or receiver evidence");
  if (evidence.address && /^https?:/.test(evidence.address)) {
    try {
      const value = new URL(evidence.address);
      if (value.username || value.password || value.search || value.hash) return;
    } catch {
      return;
    }
  }
  const binding = c.binding(node);
  let changed = false;
  /**
   * Constant aliases cannot hide mutation of an input object or reassignment of its parameter.
   */
  const same = (value: ts.Node, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(value)) return false;
    seen.add(value);
    while (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
      value = value.expression;
    const target = c.binding(value);
    return (
      !!binding &&
      (target === binding ||
        !!(
          target &&
          ts.isVariableDeclaration(target) &&
          target.initializer &&
          same(target.initializer, seen)
        ))
    );
  };
  for (const file of c.files)
    walk(file, (value) => {
      if (
        ts.isBinaryExpression(value) &&
        value.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        value.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        same(value.left)
      )
        changed = true;
    });
  if (changed) return;
  const location = c.location(node);
  return c.addNode("function", `${evidence.module}::${evidence.exported} HTTP input`, node, {
    id: `http-input:${location.file}:${location.line}:${location.column}:${JSON.stringify(evidence)}`,
    runtime: "library",
    layer: "library",
    properties: {
      sourceRole: "reference",
      display: "detail",
      valueType: "http-input",
      httpInputKind: evidence.inputKind,
      inputPath: evidence.inputPath ?? "",
      libraryModule: evidence.module,
      libraryExport: evidence.exported,
      runtimeProvidedInput: true,
      implementationCaptured: false,
      ...(evidence.address !== undefined ? { httpAddress: evidence.address } : {}),
      ...(evidence.targetId ? { httpTargetId: evidence.targetId } : {}),
      ...(evidence.method ? { httpMethod: evidence.method } : {}),
    },
  });
}

/**
 * Source references and captured caller bindings identify matching protocol facts without changing data into callables.
 */
export function httpInput(
  c: TypeScriptContext,
  node: ts.Node,
  bindings: ReadonlyMap<ts.ParameterDeclaration, ts.Expression | undefined>,
): GraphNode | undefined {
  const nodes = [...(c.workspace.previous?.nodes ?? []), ...c.fragment.nodes].filter(
    (value) => value.properties?.valueType === "http-input",
  );
  if (!nodes.length) return;
  /**
   * Conflicting runtime registrations preserve uncertainty instead of selecting an arbitrary prefix.
   */
  const fact = (node: ts.Node, path: readonly string[]): GraphNode | undefined => {
    if (!c.files.includes(node.getSourceFile())) return;
    const location = c.location(node);
    const matches = nodes.filter(
      (value) =>
        value.properties?.valueType === "http-input" &&
        value.properties.inputPath === path.join(".") &&
        value.file === location.file &&
        value.line === location.line &&
        value.column === location.column &&
        value.endLine === location.endLine &&
        value.endColumn === location.endColumn,
    );
    const identities = new Set(
      matches.map((value) =>
        JSON.stringify([
          value.properties?.httpAddress,
          value.properties?.httpTargetId,
          value.properties?.httpMethod,
          value.properties?.httpInputKind,
        ]),
      ),
    );
    return identities.size === 1 ? matches[0] : undefined;
  };
  /**
   * Property reads and object destructuring retain the path below the supplying callback parameter.
   */
  function reference(
    node: ts.Node,
    path: readonly string[] = [],
    seen = new Set<string>(),
  ): GraphNode | undefined {
    const identity = `${node.getSourceFile().fileName}:${node.getStart()}:${node.end}:${JSON.stringify(path)}`;
    if (seen.has(identity)) return;
    const visited = new Set([...seen, identity]);
    const direct = fact(node, path);
    if (direct) return direct;
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return reference(node.expression, path, visited);
    if (ts.isPropertyAccessExpression(node))
      return reference(node.expression, [node.name.text, ...path], visited);
    const binding = c.binding(node);
    if (binding && ts.isParameter(binding)) {
      if (bindings.has(binding)) {
        const value = bindings.get(binding);
        return value ? reference(value, path, visited) : undefined;
      }
      return fact(binding.name, path);
    }
    if (binding && ts.isBindingElement(binding) && ts.isObjectBindingPattern(binding.parent)) {
      const container = binding.parent.parent;
      const key = binding.propertyName ?? binding.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return;
      if (ts.isParameter(container) && bindings.has(container)) {
        const value = bindings.get(container);
        return value ? reference(value, [key.text, ...path], visited) : undefined;
      }
      const supplied = fact(binding.name, path);
      if (supplied) return supplied;
      if (ts.isParameter(container)) return fact(container.name, [key.text, ...path]);
      if (ts.isVariableDeclaration(container) && container.initializer)
        return reference(container.initializer, [key.text, ...path], visited);
    }
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      binding.initializer &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const
    )
      return reference(binding.initializer, path, visited);
    if (ts.isObjectLiteralExpression(node) && path.length) {
      for (const property of [...node.properties].reverse()) {
        if (ts.isSpreadAssignment(property)) return reference(property.expression, path, visited);
        if (
          (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
          property.name.getText().replace(/^["']|["']$/g, "") === path[0]
        )
          return reference(
            ts.isPropertyAssignment(property) ? property.initializer : property.name,
            path.slice(1),
            visited,
          );
      }
    }
  }
  return reference(node);
}
