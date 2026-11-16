import ts from "typescript";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";

/**
 * RequestInit inspection distinguishes absence, an explicit undefined value, and uncertainty.
 */
interface MethodOverride {
  /**
   * The object supplies a method property or may supply one through unknown keys.
   */
  present: boolean;
  /**
   * Null denotes an explicit undefined property; an omitted value remains uncertain.
   */
  method?: string | null;
}

/**
 * Captured input facts do not imply a method for an opaque Request value.
 */
interface RequestInput {
  /**
   * Static URL or path, absent when its origin or input cannot be established.
   */
  address?: string;
  /**
   * Static request method, inherited through supported Request constructors.
   */
  method?: string;
  /**
   * A platform Request constructor establishes the receiver of a later clone call.
   */
  request?: boolean;
}

/**
 * Follow immutable source aliases and type-only wrappers without evaluating application code.
 */
export function requestExpression(
  c: TypeScriptContext,
  node: ts.Expression,
  seen = new Set<ts.Node>(),
): ts.Expression {
  if (seen.has(node)) return node;
  const visited = new Set([...seen, node]);
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  )
    return requestExpression(c, node.expression, visited);
  const declaration = c.declaration(node);
  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & ts.NodeFlags.Const &&
    declaration.initializer
  )
    return requestExpression(c, declaration.initializer, visited);
  return node;
}

/**
 * Global platform operations may be qualified, but captured source declarations take precedence.
 */
export function platformReference(
  c: TypeScriptContext,
  node: ts.Expression,
  name: string,
): boolean {
  const declaration = c.declaration(node);
  if (declaration && c.files.includes(declaration.getSourceFile())) return false;
  if (ts.isIdentifier(node)) return node.text === name;
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === name &&
    ts.isIdentifier(node.expression) &&
    ["globalThis", "window", "self"].includes(node.expression.text)
  ) {
    const receiver = c.declaration(node.expression);
    return !receiver || !c.files.includes(receiver.getSourceFile());
  }
  return false;
}

/**
 * Static RequestInit properties follow object-spread order; unknown dictionaries cannot imply GET.
 */
function methodOverride(
  c: TypeScriptContext,
  input: ts.Expression | undefined,
  seen = new Set<ts.Node>(),
): MethodOverride {
  if (!input) return { present: false };
  if (seen.has(input)) return { present: true };
  const node = requestExpression(c, input);
  if (node.kind === ts.SyntaxKind.NullKeyword || platformReference(c, node, "undefined"))
    return { present: false };
  if (!ts.isObjectLiteralExpression(node)) return { present: true };
  const visited = new Set([...seen, input, node]);
  let result: MethodOverride = { present: false };
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = methodOverride(c, property.expression, visited);
      if (spread.present) result = spread;
      continue;
    }
    const name = ts.isComputedPropertyName(property.name)
      ? c.value(property.name.expression)
      : ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
        ? property.name.text
        : undefined;
    if (name === undefined) result = { present: true };
    else if (name === "method") {
      const value = ts.isPropertyAssignment(property)
        ? property.initializer
        : ts.isShorthandPropertyAssignment(property)
          ? property.name
          : undefined;
      result =
        value && platformReference(c, requestExpression(c, value), "undefined")
          ? { present: true, method: null }
          : { present: true, method: value ? c.value(value) : undefined };
    }
  }
  return result;
}

/**
 * Recover Request and URL constructors recursively, preserving opaque input methods as unknown.
 */
function requestInput(
  c: TypeScriptContext,
  input: ts.Expression | undefined,
  seen = new Set<ts.Node>(),
): RequestInput {
  if (!input || seen.has(input)) return {};
  const node = requestExpression(c, input);
  const visited = new Set([...seen, input, node]);
  if (ts.isNewExpression(node) && platformReference(c, node.expression, "Request")) {
    const inherited = requestInput(c, node.arguments?.[0], visited);
    const override = methodOverride(c, node.arguments?.[1]);
    return {
      address: inherited.address,
      method: !override.present || override.method === null ? inherited.method : override.method,
      request: true,
    };
  }
  if (ts.isNewExpression(node) && platformReference(c, node.expression, "URL")) {
    const path = c.value(node.arguments?.[0]);
    const base = c.value(node.arguments?.[1]);
    if (path && (base || !node.arguments?.[1])) {
      try {
        return { address: new URL(path, base).href, method: "GET" };
      } catch {
        /* Invalid or relative URLs need further evidence. */
      }
    }
    return {};
  }
  if (
    ts.isCallExpression(node) &&
    !node.arguments.length &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "clone"
  ) {
    const receiver = requestInput(c, node.expression.expression, visited);
    return receiver.request ? receiver : {};
  }
  const address = c.value(node);
  return address !== undefined ? { address, method: "GET" } : {};
}

/**
 * Capture fetch input and options without executing requests or treating opaque Request objects as GET.
 */
export function addFetchRequest(
  c: TypeScriptContext,
  node: ts.CallExpression,
  evidence: string,
  targetServiceId?: string,
  candidateTargetIds?: string[],
) {
  const input = requestInput(c, node.arguments[0]);
  const override = methodOverride(c, node.arguments[1]);
  c.fragment.requests.push({
    from: c.owner(node).id,
    protocol: "http",
    method:
      (!override.present || override.method === null ? input.method : override.method) ?? "UNKNOWN",
    address: input.address ?? "{dynamic}",
    serviceId: c.source(node).serviceId,
    ...(targetServiceId ? { targetServiceId } : {}),
    ...(candidateTargetIds !== undefined ? { candidateTargetIds } : {}),
    evidence,
    ...c.location(node),
  });
  return true;
}
