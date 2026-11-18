import ts from "typescript";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";
import type { GraphNode } from "flower-code-analysis";
import { httpInput } from "./http-input.ts";
export { addHttpInput, type HttpInputEvidence } from "./http-input.ts";

/**
 * Captured call arguments bind request values without joining unrelated callers of a shared helper.
 */
type RequestBindings = ReadonlyMap<ts.ParameterDeclaration, ts.Expression | undefined>;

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
   * A configured logical receiver can be established without reading an injected secret address.
   */
  target?: GraphNode;

  /**
   * A verified SDK registration supplies additional runtime inputs alongside captured application callers.
   */
  runtimeProvided?: boolean;
  /**
   * Source evidence that injected runtime configuration supplies the URL or its origin.
   */
  runtimeDestinationEvidence?: string;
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
  bindings: RequestBindings = new Map(),
): ts.Expression {
  if (seen.has(node)) return node;
  const visited = new Set([...seen, node]);
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  )
    return requestExpression(c, node.expression, visited, bindings);
  const declaration = c.binding(node);
  if (declaration && ts.isParameter(declaration) && bindings.has(declaration)) {
    const supplied = bindings.get(declaration);
    const value = supplied && requestExpression(c, supplied, visited, bindings);
    return !value || omitted(c, value, bindings)
      ? declaration.initializer
        ? requestExpression(c, declaration.initializer, visited, bindings)
        : (value ?? node)
      : value;
  }
  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & ts.NodeFlags.Const &&
    declaration.initializer
  )
    return requestExpression(c, declaration.initializer, visited, bindings);
  return node;
}

/**
 * Forwarded undefined activates a receiving parameter's default; an opaque object does not.
 */
function omitted(c: TypeScriptContext, node: ts.Expression, bindings: RequestBindings): boolean {
  const binding = c.binding(node);
  return (
    ts.isVoidExpression(node) ||
    platformReference(c, node, "undefined") ||
    !!(
      binding &&
      ts.isParameter(binding) &&
      bindings.has(binding) &&
      bindings.get(binding) === undefined &&
      !binding.initializer
    )
  );
}

/**
 * URL literals and templates retain a caller's bound base while unknown path segments stay symbolic.
 */
function requestValue(
  c: TypeScriptContext,
  input: ts.Expression | undefined,
  bindings: RequestBindings,
  seen = new Set<ts.Node>(),
): string | undefined {
  if (!input || seen.has(input)) return;
  const node = requestExpression(c, input, new Set(), bindings);
  if (node !== input && seen.has(node)) return;
  const visited = new Set([...seen, input, node]);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = requestValue(c, node.left, bindings, visited),
      right = requestValue(c, node.right, bindings, visited);
    return left !== undefined && right !== undefined ? left + right : undefined;
  }
  if (ts.isTemplateExpression(node))
    return (
      node.head.text +
      node.templateSpans
        .map(
          (span) =>
            `${requestValue(c, span.expression, bindings, visited) ?? "{param}"}${span.literal.text}`,
        )
        .join("")
    );
  return c.value(node);
}

/**
 * Follow a leading URL or base supplied by Node's environment without reading its value.
 */
function environmentOrigin(
  c: TypeScriptContext,
  input: ts.Expression | undefined,
  bindings: RequestBindings,
  seen = new Set<ts.Node>(),
): string | undefined {
  if (!input) return;
  const value = requestExpression(c, input, new Set(), bindings);
  if (seen.has(value)) return;
  seen.add(value);
  if (ts.isTemplateExpression(value) && /^(?:https?:\/\/)?$/i.test(value.head.text))
    return environmentOrigin(c, value.templateSpans[0].expression, bindings, seen);
  if (ts.isBinaryExpression(value)) {
    const operator = value.operatorToken.kind;
    if (
      operator === ts.SyntaxKind.PlusToken ||
      ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(operator) &&
        c.value(value.right) === "")
    )
      return environmentOrigin(c, value.left, bindings, seen);
  }
  if (!ts.isPropertyAccessExpression(value) && !ts.isElementAccessExpression(value)) return;
  const env = requestExpression(c, value.expression, new Set(), bindings);
  if (!ts.isPropertyAccessExpression(env) || env.name.text !== "env") return;
  const receiver = requestExpression(c, env.expression, new Set(), bindings);
  const imported = c.imported(receiver);
  const declaration = c.declaration(receiver);
  const provider = declaration && c.declarationProvider(declaration);
  if (
    !(
      (imported?.module === "node:process" && ["default", "*"].includes(imported.name)) ||
      (provider?.standard &&
        provider.name === "@types/node" &&
        ts.isIdentifier(receiver) &&
        receiver.text === "process")
    )
  )
    return;
  const location = c.location(value);
  return `The request URL can use the Node.js environment read at ${location.file}:${location.line}:${location.column}.`;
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
  bindings: RequestBindings = new Map(),
): MethodOverride {
  if (!input) return { present: false };
  if (seen.has(input)) return { present: true };
  const node = requestExpression(c, input, new Set(), bindings);
  if (omitted(c, node, bindings)) return { present: false };
  if (node.kind === ts.SyntaxKind.NullKeyword || platformReference(c, node, "undefined"))
    return { present: false };
  if (!ts.isObjectLiteralExpression(node)) return { present: true };
  const visited = new Set([...seen, input, node]);
  let result: MethodOverride = { present: false };
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = methodOverride(c, property.expression, visited, bindings);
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
          : { present: true, method: value ? requestValue(c, value, bindings) : undefined };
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
  bindings: RequestBindings = new Map(),
): RequestInput {
  if (!input || seen.has(input)) return {};
  const node = requestExpression(c, input, new Set(), bindings);
  const visited = new Set([...seen, input, node]);
  const runtime = httpInput(c, node, bindings);
  if (runtime) {
    const properties = runtime.properties!;
    const target =
      typeof properties.httpTargetId === "string"
        ? [...(c.workspace.previous?.nodes ?? []), ...c.fragment.nodes].find(
            (value) => value.id === properties.httpTargetId,
          )
        : undefined;
    if (properties.httpTargetId && !target) return {};
    return {
      address: typeof properties.httpAddress === "string" ? properties.httpAddress : undefined,
      target,
      method:
        typeof properties.httpMethod === "string"
          ? properties.httpMethod
          : properties.httpInputKind === "url"
            ? "GET"
            : undefined,
      request: properties.httpInputKind === "request",
      runtimeProvided: true,
    };
  }
  if (ts.isNewExpression(node) && platformReference(c, node.expression, "Request")) {
    const inherited = requestInput(c, node.arguments?.[0], visited, bindings);
    const override = methodOverride(c, node.arguments?.[1], new Set(), bindings);
    return {
      target: inherited.target,
      runtimeProvided: inherited.runtimeProvided,
      runtimeDestinationEvidence: inherited.runtimeDestinationEvidence,
      address: inherited.address,
      method: !override.present || override.method === null ? inherited.method : override.method,
      request: true,
    };
  }
  if (ts.isNewExpression(node) && platformReference(c, node.expression, "URL")) {
    const path = requestValue(c, node.arguments?.[0], bindings);
    const base = requestValue(c, node.arguments?.[1], bindings);
    if (path && (base || !node.arguments?.[1])) {
      try {
        return { address: new URL(path, base).href, method: "GET" };
      } catch {
        /* Invalid or relative URLs need further evidence. */
      }
    }
    if (path?.startsWith("/") && !path.startsWith("//")) {
      const runtimeDestinationEvidence = environmentOrigin(c, node.arguments?.[1], bindings);
      if (runtimeDestinationEvidence)
        return { address: `{runtime-origin}${path}`, method: "GET", runtimeDestinationEvidence };
    }
    return {};
  }
  if (
    ts.isCallExpression(node) &&
    !node.arguments.length &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "clone"
  ) {
    const receiver = requestInput(c, node.expression.expression, visited, bindings);
    return receiver.request ? receiver : {};
  }
  const address = requestValue(c, node, bindings);
  const runtimeDestinationEvidence =
    address === undefined || /^(?:https?:\/\/)?\{param\}/i.test(address)
      ? environmentOrigin(c, node, bindings)
      : undefined;
  if (runtimeDestinationEvidence) return { address, method: "GET", runtimeDestinationEvidence };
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
  /**
   * The nearest captured function owns the parameters used by this request occurrence.
   */
  const scope = (node: ts.Node): ts.SignatureDeclaration | undefined => {
    for (let parent = node.parent; parent; parent = parent.parent)
      if (ts.isFunctionLike(parent)) return parent;
  };
  /**
   * Expand only unresolved values that actually depend on this caller's parameters.
   */
  const dependent = (owner: ts.SignatureDeclaration, bindings: RequestBindings): boolean => {
    const seen = new Set<ts.Node>();
    let found = false;
    /**
     * Follow immutable request aliases without entering unrelated callback bodies.
     */
    const visit = (value: ts.Node): void => {
      if (seen.has(value) || found) return;
      seen.add(value);
      if (ts.isExpression(value)) {
        const expression = requestExpression(c, value, new Set(), bindings);
        if (expression !== value) {
          visit(expression);
          return;
        }
        const binding = c.binding(value);
        if (
          binding &&
          ts.isParameter(binding) &&
          binding.parent === owner &&
          !bindings.has(binding)
        ) {
          found = true;
          return;
        }
      }
      if (!ts.isFunctionLike(value)) ts.forEachChild(value, visit);
    };
    for (const argument of node.arguments) visit(argument);
    return found;
  };
  /**
   * Request bindings link a shared transport's destination to the caller that supplied its input.
   */
  const emit = (bindings: RequestBindings, origin?: ts.CallExpression | ts.NewExpression): void => {
    const input = requestInput(c, node.arguments[0], new Set(), bindings);
    const override = methodOverride(c, node.arguments[1], new Set(), bindings);
    const owner = c.owner(node);
    let from = owner.id;
    if (origin) {
      const location = c.location(node),
        supplied = c.location(origin);
      const formal = c.addNode("function", "HTTP request input", node, {
        id: `fetch-input:${owner.id}:${location.file}:${location.line}:${location.column}`,
        properties: {
          sourceRole: "reference",
          display: "detail",
          requestInput: true,
          callOwnerId: owner.id,
        },
      });
      const binding = c.addNode("function", "HTTP request binding", node, {
        id: `fetch-binding:${formal.id}:${supplied.file}:${supplied.line}:${supplied.column}`,
        properties: {
          sourceRole: "reference",
          display: "detail",
          requestBinding: true,
          inputId: formal.id,
          callOwnerId: owner.id,
          bindingFile: supplied.file,
          bindingLine: supplied.line,
        },
      });
      c.addEdge(owner, formal, node, "reference", "inferred", "fetch-request-input");
      c.addEdge(c.owner(origin), binding, origin, "reference", "inferred", "fetch-request-binding");
      from = binding.id;
    }
    if (input.target) {
      c.addEdge(
        c.fragment.nodes.find((value) => value.id === from) ?? owner,
        input.target,
        node,
        "http",
        "inferred",
        `${evidence}-configured-input`,
      );
      return;
    }
    c.fragment.requests.push({
      from,
      protocol: "http",
      method:
        (!override.present || override.method === null ? input.method : override.method) ??
        "UNKNOWN",
      address: input.address ?? "{dynamic}",
      serviceId: c.source(origin ?? node).serviceId,
      ...(targetServiceId ? { targetServiceId } : {}),
      ...(candidateTargetIds !== undefined ? { candidateTargetIds } : {}),
      ...(input.runtimeDestinationEvidence
        ? { runtimeDestinationEvidence: input.runtimeDestinationEvidence }
        : {}),
      evidence,
      ...c.location(node),
    });
  };
  /**
   * Source calls supply finite alternatives; recursion and unknown callers retain a request gap.
   */
  const collect = (
    owner: ts.SignatureDeclaration | undefined,
    bindings: RequestBindings = new Map(),
    origin?: ts.CallExpression | ts.NewExpression,
    seen = new Set<ts.SignatureDeclaration>(),
  ): void => {
    const input = requestInput(c, node.arguments[0], new Set(), bindings);
    const override = methodOverride(c, node.arguments[1], new Set(), bindings);
    const method = !override.present || override.method === null ? input.method : override.method;
    const calls = owner && !seen.has(owner) && dependent(owner, bindings) ? c.callSites(owner) : [];
    if (input.runtimeProvided && calls.length) emit(bindings, origin);
    if (
      ((input.address !== undefined || input.target) &&
        method !== undefined &&
        !input.runtimeProvided) ||
      !calls.length ||
      !owner
    ) {
      emit(bindings, origin);
      return;
    }
    for (const call of calls) {
      if (call.arguments?.some(ts.isSpreadElement)) {
        emit(bindings, origin ?? call);
        continue;
      }
      const supplied = new Map(bindings);
      owner.parameters.forEach((parameter, index) =>
        supplied.set(parameter, call.arguments?.[index] ?? parameter.initializer),
      );
      collect(scope(call), supplied, call, new Set([...seen, owner]));
    }
  };
  collect(scope(node));
  return true;
}
