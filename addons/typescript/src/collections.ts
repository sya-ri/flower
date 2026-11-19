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

  /**
   * Standard array iteration methods whose first callback input is an element of the receiver.
   */
  const iterations = new Set([
    "map",
    "forEach",
    "filter",
    "find",
    "findIndex",
    "findLast",
    "findLastIndex",
    "some",
    "every",
    "flatMap",
  ]);

  /**
   * Standard array methods returning a subset or reordering of the receiver's elements.
   */
  const subsets = new Set(["filter", "slice", "toSorted", "toReversed"]);

  /**
   * Array methods and writes that can replace elements after the literal is created.
   */
  const mutators = new Set([
    "push",
    "pop",
    "shift",
    "unshift",
    "splice",
    "sort",
    "reverse",
    "fill",
    "copyWithin",
  ]);

  /**
   * Captured const array literals and whether captured source can write to them.
   */
  const arrays = new Map<ts.VariableDeclaration, readonly ts.Expression[] | false>();

  /**
   * Elements of a captured const array literal that no captured source writes to.
   */
  function elements(node: ts.Expression): readonly ts.Expression[] | undefined {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      node = node.expression;
    if (ts.isConditionalExpression(node)) {
      // Each branch contributes possible elements, as in a feature-gated `...(flag ? [a] : [])`.
      const yes = elements(node.whenTrue);
      const no = elements(node.whenFalse);
      return yes && no ? [...yes, ...no] : undefined;
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items: ts.Expression[] = [];
      for (const element of node.elements) {
        if (ts.isOmittedExpression(element)) return;
        if (!ts.isSpreadElement(element)) {
          items.push(element);
          continue;
        }
        const spread = elements(element.expression);
        if (!spread) return;
        items.push(...spread);
      }
      return items;
    }
    // Possible elements of a filtered or sliced array are the receiver's elements.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      subsets.has(node.expression.name.text) &&
      standard(node.expression, node.expression.name.text)
    )
      return elements(node.expression.expression);
    const declaration = c.declaration(node);
    if (declaration && ts.isParameter(declaration) && !declaration.dotDotDotToken)
      return parameterElements(node, declaration);
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer
    )
      return;
    const cached = arrays.get(declaration);
    if (cached !== undefined) return cached || undefined;
    arrays.set(declaration, false);
    const literal = elements(declaration.initializer);
    let written = !literal;
    for (const file of c.files)
      walk(file, (reference) => {
        if (written || !ts.isIdentifier(reference) || reference === declaration.name) return;
        if (c.declaration(reference) !== declaration) return;
        const parent = reference.parent;
        if (
          (ts.isPropertyAccessExpression(parent) &&
            parent.expression === reference &&
            mutators.has(parent.name.text)) ||
          (ts.isElementAccessExpression(parent) &&
            parent.expression === reference &&
            ts.isBinaryExpression(parent.parent) &&
            parent.parent.left === parent &&
            parent.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            parent.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
        )
          written = true;
      });
    arrays.set(declaration, written ? false : literal!);
    return written ? undefined : literal;
  }

  /**
   * Parameters whose captured source may replace their elements.
   */
  const writtenParameters = new Map<ts.ParameterDeclaration, boolean>();

  /**
   * Elements of a parameter whose every supplied value is an array literal its function never writes.
   */
  function parameterElements(
    node: ts.Expression,
    parameter: ts.ParameterDeclaration,
  ): readonly ts.Expression[] | undefined {
    if (!writtenParameters.has(parameter)) {
      let written = false;
      walk(parameter.parent, (reference) => {
        if (written || !ts.isIdentifier(reference) || reference === parameter.name) return;
        if (c.declaration(reference) !== parameter) return;
        const parent = reference.parent;
        written =
          (ts.isPropertyAccessExpression(parent) &&
            parent.expression === reference &&
            mutators.has(parent.name.text)) ||
          (ts.isElementAccessExpression(parent) &&
            parent.expression === reference &&
            ts.isBinaryExpression(parent.parent) &&
            parent.parent.left === parent &&
            parent.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            parent.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
          (ts.isBinaryExpression(parent) &&
            parent.left === reference &&
            parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment);
      });
      writtenParameters.set(parameter, written);
    }
    if (writtenParameters.get(parameter)) return;
    const values = c.values(node);
    if (!values?.length || values.some((value) => value.absent)) return;
    const items: ts.Expression[] = [];
    for (const value of values) {
      if (!ts.isExpression(value.node) || value.node === node) return;
      const supplied = elements(value.node);
      if (!supplied) return;
      items.push(...supplied);
    }
    return items;
  }

  /**
   * A callback's first input iterates a captured array when a standard iteration method receives it.
   */
  function iterated(node: ts.Node): readonly ts.Expression[] | undefined {
    const parameter = ts.isParameter(node) ? node : c.binding(node);
    if (!parameter || !ts.isParameter(parameter) || parameter.dotDotDotToken) return;
    const callback = parameter.parent;
    if (
      (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) ||
      callback.parameters[0] !== parameter
    )
      return;
    const call = callback.parent;
    if (
      !ts.isCallExpression(call) ||
      call.arguments[0] !== callback ||
      !ts.isPropertyAccessExpression(call.expression) ||
      !iterations.has(call.expression.name.text) ||
      !standard(call.expression, call.expression.name.text)
    )
      return;
    return elements(call.expression.expression);
  }

  return {
    id: "typescript-collections",
    /**
     * Iteration retains possible registered callbacks; it does not assert that each subscription executes.
     */
    resolveValue(node, path) {
      const items = iterated(node);
      if (items) {
        const values = items.map((item) => c.values(item, path));
        return values.length && values.every((value) => value !== undefined)
          ? values.flatMap((value) => value!)
          : undefined;
      }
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
