import ts from "typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import type { GraphNode } from "flower-code-analysis";
import { httpInput } from "./http-input.ts";
export { addHttpInput, type HttpInputEvidence } from "./http-input.ts";

/**
 * Captured call arguments bind request values without joining unrelated callers of a shared helper.
 */
type RequestBindings = ReadonlyMap<ts.ParameterDeclaration, ts.Expression | undefined>;

/**
 * Request helpers can be named declarations or functions stored in immutable bindings.
 */
function requestHelper(c: TypeScriptContext, node: ts.Expression) {
  const declaration = c.declaration(node);
  const resolved =
    declaration && ts.isVariableDeclaration(declaration)
      ? ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const
        ? declaration.initializer
        : undefined
      : declaration;
  return resolved && ts.isFunctionLike(resolved) ? resolved : undefined;
}

/**
 * Find one literal property through spreads, rest bindings, and source helpers whose returns agree.
 * Null means the property is absent, while undefined means its value cannot be established.
 */
function property(
  c: TypeScriptContext,
  input: ts.Expression,
  key: string,
  bindings: RequestBindings,
  seen: ReadonlySet<ts.Node>,
): ts.Expression | null | undefined {
  if (seen.has(input)) return;
  // A write to the member through this alias replaces the supplied value unless it only appends a query.
  const writes = c.writes(input, [key]);
  if (writes.length && !writes.every((write) => queryAppend(c, input, key, write))) return;
  // Step through a forwarded parameter one alias at a time so each alias's writes are checked.
  const forwarded = c.binding(input);
  const supplied = forwarded && ts.isParameter(forwarded) ? bindings.get(forwarded) : undefined;
  if (
    ts.isIdentifier(input) &&
    supplied &&
    kept(c, forwarded as ts.ParameterDeclaration) &&
    !omitted(c, supplied, bindings)
  )
    return property(c, supplied, key, bindings, new Set([...seen, input]));
  const node = requestExpression(c, input, new Set(seen), bindings);
  const visited = new Set([...seen, input, node]);
  if (ts.isObjectLiteralExpression(node)) {
    for (const member of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(member)) {
        // Spreading a falsy operand adds no keys, so `...(flag && { key })` supplies only its right side.
        const spread = requestExpression(c, member.expression, new Set(visited), bindings);
        const value = property(
          c,
          ts.isBinaryExpression(spread) &&
            spread.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
            ? spread.right
            : member.expression,
          key,
          bindings,
          visited,
        );
        if (value !== null) return value;
        continue;
      }
      if (!member.name || ts.isComputedPropertyName(member.name)) return;
      if (
        (!ts.isIdentifier(member.name) && !ts.isStringLiteralLike(member.name)) ||
        member.name.text !== key
      )
        continue;
      if (ts.isPropertyAssignment(member))
        return requestExpression(c, member.initializer, new Set(visited), bindings);
      if (ts.isShorthandPropertyAssignment(member))
        return requestExpression(c, member.name, new Set(visited), bindings);
      return;
    }
    return null;
  }
  if (ts.isConditionalExpression(node))
    return agreed(
      c,
      [node.whenTrue, node.whenFalse].map((branch) => property(c, branch, key, bindings, visited)),
    );
  const declaration = c.binding(node);
  if (
    declaration &&
    ts.isBindingElement(declaration) &&
    declaration.dotDotDotToken &&
    ts.isObjectBindingPattern(declaration.parent)
  ) {
    if (
      declaration.parent.elements.some(
        (item) => !item.dotDotDotToken && (item.propertyName ?? item.name).getText() === key,
      )
    )
      return null;
    const container = declaration.parent.parent;
    const supplied = ts.isParameter(container)
      ? bindings.get(container)
      : ts.isVariableDeclaration(container)
        ? container.initializer
        : undefined;
    if (supplied) return property(c, supplied, key, bindings, visited);
  }
  if (ts.isCallExpression(node)) {
    const signature = requestHelper(c, node.expression);
    if (!signature || node.arguments.some(ts.isSpreadElement)) return;
    const returned = completeFactoryReturns(signature);
    if (!returned?.length) return;
    const supplied = new Map(bindings);
    signature.parameters.forEach((parameter, index) =>
      supplied.set(parameter, node.arguments[index] ?? parameter.initializer),
    );
    // Every return must agree, as when a helper only drops an empty key from the same options.
    return agreed(
      c,
      returned.map((value) => property(c, value, key, supplied, visited)),
    );
  }
}

/**
 * Alternative values of one property establish it only when they are the same node or literal.
 */
function agreed(
  c: TypeScriptContext,
  values: readonly (ts.Expression | null | undefined)[],
): ts.Expression | null | undefined {
  const [first] = values;
  if (values.every((value) => value === first)) return first;
  const literal = first ? c.value(first) : undefined;
  return literal !== undefined && values.every((value) => value && c.value(value) === literal)
    ? first
    : undefined;
}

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
   * Finite static addresses when a path segment is chosen among literals, such as a helper that
   * returns one of two path prefixes.
   */
  alternatives?: string[];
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
  if (
    declaration &&
    (ts.isParameter(declaration) || ts.isBindingElement(declaration)) &&
    !kept(c, declaration)
  )
    return node;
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
  if (
    declaration &&
    ts.isBindingElement(declaration) &&
    !declaration.dotDotDotToken &&
    ts.isObjectBindingPattern(declaration.parent)
  ) {
    const key = declaration.propertyName ?? declaration.name;
    const container = declaration.parent.parent;
    const supplied = ts.isParameter(container)
      ? bindings.get(container)
      : ts.isVariableDeclaration(container)
        ? container.initializer
        : undefined;
    if (supplied && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
      const value = property(c, supplied, key.text, bindings, visited);
      if (value) return requestExpression(c, value, visited, bindings);
      if (value === null && declaration.initializer)
        return requestExpression(c, declaration.initializer, visited, bindings);
    }
  }
  if (ts.isPropertyAccessExpression(node) && !c.writes(node).length) {
    const value = property(c, node.expression, node.name.text, bindings, visited);
    if (value) return requestExpression(c, value, visited, bindings);
  }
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
  let node = requestExpression(c, input, new Set(), bindings);
  if (ts.isPropertyAccessExpression(node)) {
    const writes = c.writes(node);
    if (writes.length) {
      const member = node;
      if (!writes.every((write) => queryAppend(c, member.expression, member.name.text, write)))
        return;
      const original = property(c, node.expression, node.name.text, bindings, seen);
      if (!original) return;
      node = original;
    }
  }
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
  if (ts.isConditionalExpression(node)) {
    const branch = condition(c, node.condition, bindings, visited);
    if (branch !== undefined)
      return requestValue(c, branch ? node.whenTrue : node.whenFalse, bindings, visited);
    const yes = requestValue(c, node.whenTrue, bindings, visited);
    const no = requestValue(c, node.whenFalse, bindings, visited);
    return yes === no ? yes : undefined;
  }
  if (ts.isCallExpression(node) && !node.arguments.some(ts.isSpreadElement)) {
    const signature = requestHelper(c, node.expression);
    const returned = signature && completeFactoryReturns(signature);
    if (signature && returned?.length) {
      const supplied = new Map(bindings);
      signature.parameters.forEach((parameter, index) =>
        supplied.set(parameter, node.arguments[index] ?? parameter.initializer),
      );
      const values = returned.map((expression) => requestValue(c, expression, supplied, visited));
      if (values.every((value) => value === values[0])) return values[0];
    }
  }
  return c.value(node);
}

/**
 * Alternatives beyond this count stay symbolic rather than multiplying requests.
 */
const maximumAlternatives = 8;

/**
 * The finite static values an expression can take when a condition or helper selects among literals.
 */
function requestValues(
  c: TypeScriptContext,
  input: ts.Expression | undefined,
  bindings: RequestBindings,
  seen = new Set<ts.Node>(),
): string[] | undefined {
  if (!input || seen.has(input)) return;
  const node = requestExpression(c, input, new Set(), bindings);
  if (node !== input && seen.has(node)) return;
  const visited = new Set([...seen, input, node]);
  /**
   * Concatenate each choice of every part, or give up when the choices grow too many.
   */
  const product = (parts: string[][]) => {
    let values = [""];
    for (const part of parts) {
      values = [...new Set(values.flatMap((value) => part.map((item) => value + item)))];
      if (values.length > maximumAlternatives) return;
    }
    return values;
  };
  /**
   * Distinct choices of several expressions, each of which must be known.
   */
  const union = (parts: (string[] | undefined)[]) => {
    if (!parts.every((part) => part?.length)) return;
    const values = [...new Set(parts.flatMap((part) => part!))];
    return values.length <= maximumAlternatives ? values : undefined;
  };
  if (ts.isTemplateExpression(node)) {
    const values = product([
      [node.head.text],
      ...node.templateSpans.map((span) =>
        (requestValues(c, span.expression, bindings, visited) ?? ["{param}"]).map(
          (value) => value + span.literal.text,
        ),
      ),
    ]);
    if (values) return values;
  } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = requestValues(c, node.left, bindings, visited);
    const right = requestValues(c, node.right, bindings, visited);
    return left && right ? product([left, right]) : undefined;
  } else if (ts.isConditionalExpression(node)) {
    const branch = condition(c, node.condition, bindings, visited);
    if (branch !== undefined)
      return requestValues(c, branch ? node.whenTrue : node.whenFalse, bindings, visited);
    return union([
      requestValues(c, node.whenTrue, bindings, visited),
      requestValues(c, node.whenFalse, bindings, visited),
    ]);
  } else if (ts.isCallExpression(node) && !node.arguments.some(ts.isSpreadElement)) {
    const signature = requestHelper(c, node.expression);
    const returned = signature && completeFactoryReturns(signature);
    if (signature && returned?.length) {
      const supplied = new Map(bindings);
      signature.parameters.forEach((parameter, index) =>
        supplied.set(parameter, node.arguments[index] ?? parameter.initializer),
      );
      const values = union(
        returned.map((expression) => requestValues(c, expression, supplied, visited)),
      );
      if (values) return values;
    }
  }
  const value = requestValue(c, node, bindings, seen);
  if (value !== undefined) return [value];
  // A declared string literal type bounds the value even when its source cannot be traced.
  const type = c.type(node);
  const choices = type && (type.isUnion() ? type.types : [type]);
  if (
    choices?.length &&
    choices.length <= maximumAlternatives &&
    choices.every((choice) => choice.isStringLiteral())
  )
    return choices.map((choice) => (choice as ts.StringLiteralType).value);
  return undefined;
}

/**
 * Decide only comparisons backed by complete caller-bound literals.
 */
function condition(
  c: TypeScriptContext,
  input: ts.Expression,
  bindings: RequestBindings,
  seen = new Set<ts.Node>(),
): boolean | undefined {
  if (seen.has(input)) return;
  const node = requestExpression(c, input, new Set(), bindings);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const value = condition(c, node.operand, bindings, new Set([...seen, input]));
    return value === undefined ? undefined : !value;
  }
  if (!ts.isBinaryExpression(node)) return;
  const operator = node.operatorToken.kind;
  if (
    operator !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
    operator !== ts.SyntaxKind.ExclamationEqualsEqualsToken
  )
    return;
  const visited = new Set([...seen, input]);
  const left = requestValue(c, node.left, bindings, visited);
  const right = requestValue(c, node.right, bindings, visited);
  if (left === undefined || right === undefined || /\{(?:param|origin)\}/.test(left + right))
    return;
  return operator === ts.SyntaxKind.EqualsEqualsEqualsToken ? left === right : left !== right;
}

/**
 * Only a captured helper with a proven query or fragment suffix can preserve an overwritten pathname.
 * The write must pass the member it replaces, read through the same binding, as the helper's first argument.
 */
function queryAppend(
  c: TypeScriptContext,
  receiver: ts.Expression,
  key: string | undefined,
  write: ts.Node | undefined,
): boolean {
  if (!write) return false;
  // Concatenation is left-associative, so the read is the leftmost operand and the suffix the next.
  let first: ts.Expression | undefined;
  for (
    let part = write;
    ts.isBinaryExpression(part) && part.operatorToken.kind === ts.SyntaxKind.PlusToken;
    part = part.left
  )
    first = part;
  const concatenated = first as ts.BinaryExpression | undefined;
  if (concatenated && !querySuffix(concatenated.right)) return false;
  const argument = concatenated
    ? concatenated.left
    : ts.isCallExpression(write)
      ? write.arguments[0]
      : undefined;
  if (!argument) return false;
  const read =
    key === undefined
      ? argument
      : ts.isPropertyAccessExpression(argument) && argument.name.text === key
        ? argument.expression
        : undefined;
  if (
    !read ||
    !ts.isIdentifier(read) ||
    !ts.isIdentifier(receiver) ||
    !c.binding(receiver) ||
    c.binding(read) !== c.binding(receiver)
  )
    return false;
  if (concatenated) return true;
  const declaration = requestHelper(c, (write as ts.CallExpression).expression);
  if (!declaration?.parameters[0] || !("body" in declaration) || !declaration.body) return false;
  const returned = completeFactoryReturns(declaration);
  return (
    !!returned?.length &&
    returned.every((value) => suffixed(c, value, declaration.parameters[0], declaration))
  );
}

/**
 * Whether a value is a parameter followed only by a query or fragment, either in one template or
 * concatenated onto a local copy of the parameter.
 */
function suffixed(
  c: TypeScriptContext,
  value: ts.Expression,
  parameter: ts.ParameterDeclaration,
  helper: ts.SignatureDeclaration,
): boolean {
  if (ts.isParenthesizedExpression(value)) return suffixed(c, value.expression, parameter, helper);
  if (ts.isTemplateExpression(value))
    return (
      !value.head.text &&
      c.binding(value.templateSpans[0].expression) === parameter &&
      /^[?#]/.test(value.templateSpans[0].literal.text)
    );
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return suffixed(c, value.left, parameter, helper) && querySuffix(value.right);
  const binding = c.binding(value);
  if (binding === parameter) return !assignments(c, parameter).length;
  if (
    !binding ||
    !ts.isVariableDeclaration(binding) ||
    !binding.initializer ||
    !isWithin(binding, helper) ||
    c.binding(binding.initializer) !== parameter ||
    assignments(c, parameter).length
  )
    return false;
  return assignments(c, binding).every(
    (write) =>
      write.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && querySuffix(write.right),
  );
}

/**
 * Text appended after a pathname that starts a query or fragment in every branch.
 */
function querySuffix(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return querySuffix(node.expression);
  if (ts.isStringLiteralLike(node)) return /^[?&#]/.test(node.text);
  if (ts.isTemplateExpression(node)) return /^[?&#]/.test(node.head.text);
  if (ts.isConditionalExpression(node))
    return querySuffix(node.whenTrue) && querySuffix(node.whenFalse);
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    querySuffix(node.left)
  );
}

/**
 * Whether a node lies inside a function, including its parameters.
 */
function isWithin(node: ts.Node, owner: ts.Node): boolean {
  for (let parent: ts.Node | undefined = node; parent; parent = parent.parent)
    if (parent === owner) return true;
  return false;
}

/**
 * Assignments found per declaration; compiler nodes are unique to one program.
 */
const assigned = new WeakMap<ts.Declaration, ts.BinaryExpression[]>();

/**
 * Assignments to a local binding anywhere in the function that declares it, including its closures.
 */
function assignments(c: TypeScriptContext, declaration: ts.Declaration): ts.BinaryExpression[] {
  const cached = assigned.get(declaration);
  if (cached) return cached;
  const found: ts.BinaryExpression[] = [];
  let scope: ts.Node | undefined = declaration.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  if (scope)
    walk(scope, (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(node.left) &&
        c.binding(node.left) === declaration
      )
        found.push(node);
    });
  assigned.set(declaration, found);
  return found;
}

/**
 * A reassigned input keeps the supplied value only when each assignment appends a query to it or
 * falls back to a default when the supplied value is missing.
 */
function kept(
  c: TypeScriptContext,
  declaration: ts.ParameterDeclaration | ts.BindingElement,
): boolean {
  /**
   * The left operand of a fallback reads the same binding the assignment replaces.
   */
  const fallback = (node: ts.Expression): boolean =>
    ts.isParenthesizedExpression(node)
      ? fallback(node.expression)
      : ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) &&
        c.binding(node.left) === declaration;
  return assignments(c, declaration).every((write) => {
    if (!ts.isIdentifier(declaration.name)) return false;
    switch (write.operatorToken.kind) {
      case ts.SyntaxKind.EqualsToken:
        return queryAppend(c, write.left, undefined, write.right) || fallback(write.right);
      case ts.SyntaxKind.PlusEqualsToken:
        return querySuffix(write.right);
      case ts.SyntaxKind.BarBarEqualsToken:
      case ts.SyntaxKind.QuestionQuestionEqualsToken:
        return true;
      default:
        return false;
    }
  });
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
  if (!ts.isObjectLiteralExpression(node)) {
    const value = property(c, node, "method", bindings, seen);
    return value === null
      ? { present: false }
      : { present: true, method: value ? requestValue(c, value, bindings) : undefined };
  }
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
  const supplied = requestValue(c, node, bindings);
  const address = supplied?.replace(/^\{param\}(?=\/)/, "{origin}");
  const runtimeDestinationEvidence =
    address === undefined || /^(?:https?:\/\/)?\{(?:param|origin)\}/i.test(address)
      ? environmentOrigin(c, node, bindings)
      : undefined;
  if (runtimeDestinationEvidence) return { address, method: "GET", runtimeDestinationEvidence };
  // A segment chosen among literals yields one static request per choice instead of {param}.
  const choices = address?.includes("{param}")
    ? requestValues(c, node, bindings)?.map((value) =>
        value.replace(/^\{param\}(?=\/)/, "{origin}"),
      )
    : undefined;
  if (address !== undefined && choices && choices.length > 1)
    return { address, alternatives: choices, method: "GET" };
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
   * The function whose call returns this one, as with the inner function of `factory(base)(path)`.
   */
  const factoryOf = (owner: ts.SignatureDeclaration): ts.SignatureDeclaration | undefined => {
    let returned: ts.Node = owner;
    while (ts.isParenthesizedExpression(returned.parent)) returned = returned.parent;
    if (ts.isArrowFunction(returned.parent) && returned.parent.body === returned)
      return returned.parent;
    if (ts.isReturnStatement(returned.parent)) return scope(returned.parent);
  };
  /**
   * Expand only unresolved values that actually depend on this caller's parameters.
   */
  const dependent = (
    owner: ts.SignatureDeclaration,
    bindings: RequestBindings,
    chain: readonly (ts.CallExpression | ts.NewExpression)[],
  ): boolean => {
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
        const parameter = binding && ts.isBindingElement(binding) ? binding.parent.parent : binding;
        if (parameter && ts.isParameter(parameter)) {
          if (
            (parameter.parent === owner || parameter.parent === factoryOf(owner)) &&
            !bindings.has(parameter)
          ) {
            found = true;
            return;
          }
          // A parameter bound to a forwarded argument depends on whatever that argument depends on.
          const supplied = bindings.get(parameter);
          if (supplied) visit(supplied);
        }
      }
      if (!ts.isFunctionLike(value)) ts.forEachChild(value, visit);
    };
    for (const argument of node.arguments) visit(argument);
    for (const call of [node, ...chain])
      for (
        let parent: ts.Node | undefined = call.parent;
        parent && !ts.isFunctionLike(parent);
        parent = parent.parent
      )
        if (
          ts.isSwitchStatement(parent) ||
          ts.isIfStatement(parent) ||
          ts.isConditionalExpression(parent)
        )
          visit(ts.isConditionalExpression(parent) ? parent.condition : parent.expression);
    return found;
  };
  /**
   * Exclude statically unreachable switch cases after all caller bindings have been substituted.
   */
  const reachable = (call: ts.Node, bindings: RequestBindings): boolean => {
    let child: ts.Node = call;
    for (
      let node: ts.Node | undefined = call.parent;
      node && !ts.isFunctionLike(node);
      child = node, node = node.parent
    ) {
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const test = ts.isIfStatement(node) ? node.expression : node.condition;
        const selected = condition(c, test, bindings);
        const yes = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
        const no = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
        if ((selected === true && child === no) || (selected === false && child === yes))
          return false;
      }
      if (!ts.isCaseClause(node) && !ts.isDefaultClause(node)) continue;
      const block = node.parent;
      if (!ts.isCaseBlock(block) || !ts.isSwitchStatement(block.parent)) continue;
      const selected = requestValue(c, block.parent.expression, bindings);
      if (selected === undefined || selected.includes("{param}")) continue;
      const cases = block.clauses.filter(ts.isCaseClause);
      const choices = cases.map((clause) => requestValue(c, clause.expression, bindings));
      if (choices.some((choice) => choice === undefined || choice.includes("{param}"))) continue;
      const match = cases[choices.indexOf(selected)] ?? block.clauses.find(ts.isDefaultClause);
      if (!match) return false;
      const start = block.clauses.indexOf(match);
      const end = block.clauses.indexOf(node);
      if (start > end) return false;
      if (
        block.clauses.slice(start, end).some((clause) => {
          const last = clause.statements.at(-1);
          return (
            last &&
            (ts.isReturnStatement(last) ||
              ts.isThrowStatement(last) ||
              (ts.isBreakStatement(last) && !last.label))
          );
        })
      )
        return false;
    }
    return true;
  };
  /**
   * Request bindings link a shared transport's destination to the caller that supplied its input.
   */
  const emit = (
    bindings: RequestBindings,
    chain: readonly (ts.CallExpression | ts.NewExpression)[],
  ): void => {
    if (!reachable(node, bindings) || !chain.every((call) => reachable(call, bindings))) return;
    const origin = chain.at(-1);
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
    for (const address of input.alternatives ?? [input.address ?? "{dynamic}"])
      c.fragment.requests.push({
        from,
        protocol: "http",
        method:
          (!override.present || override.method === null ? input.method : override.method) ??
          "UNKNOWN",
        address,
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
   * Skip parentheses around a call so its use as a callee can be checked.
   */
  const outermost = (node: ts.Node): ts.Node => {
    let value = node;
    while (ts.isParenthesizedExpression(value.parent)) value = value.parent;
    return value;
  };
  /**
   * A returned function escapes its captured call sites when some call of its factory hands the
   * function on instead of invoking it, as in `run(factory(base))`.
   */
  const escapes = (owner: ts.SignatureDeclaration): boolean => {
    const factory = factoryOf(owner);
    return (
      !!factory &&
      c.callSites(factory).some((call) => {
        const value = outermost(call);
        return !ts.isCallExpression(value.parent) || value.parent.expression !== value;
      })
    );
  };
  /**
   * Source calls supply finite alternatives; recursion and unknown callers retain a request gap.
   */
  const collect = (
    owner: ts.SignatureDeclaration | undefined,
    bindings: RequestBindings = new Map(),
    chain: readonly (ts.CallExpression | ts.NewExpression)[] = [],
    seen = new Set<ts.SignatureDeclaration>(),
  ): void => {
    const input = requestInput(c, node.arguments[0], new Set(), bindings);
    const calls =
      owner && !seen.has(owner) && dependent(owner, bindings, chain) ? c.callSites(owner) : [];
    if ((input.runtimeProvided || (owner && escapes(owner))) && calls.length) emit(bindings, chain);
    if (!calls.length || !owner) {
      emit(bindings, chain);
      return;
    }
    for (const call of calls) {
      if (call.arguments?.some(ts.isSpreadElement)) {
        emit(bindings, chain.length ? chain : [call]);
        continue;
      }
      const supplied = new Map(bindings);
      owner.parameters.forEach((parameter, index) =>
        supplied.set(parameter, call.arguments?.[index] ?? parameter.initializer),
      );
      // Invoking a factory's result directly also supplies the factory's parameters.
      const factory = factoryOf(owner);
      let made: ts.Expression = call.expression;
      while (ts.isParenthesizedExpression(made)) made = made.expression;
      if (
        factory &&
        ts.isCallExpression(made) &&
        !made.arguments.some(ts.isSpreadElement) &&
        c.callSites(factory).includes(made)
      )
        factory.parameters.forEach((parameter, index) =>
          supplied.set(parameter, made.arguments[index] ?? parameter.initializer),
        );
      collect(scope(call), supplied, [...chain, call], new Set([...seen, owner]));
    }
  };
  collect(scope(node));
  return true;
}
