import ts from "typescript";
import { addExecutionContext } from "flower-code-analysis";
import type { GraphNode } from "flower-code-analysis";
import { expressionLabel, walk, type TypeScriptContext } from "./index.ts";
export { assignedValues } from "./assignments.ts";

/**
 * Join framework base paths without changing URL origins.
 */
export function joinPath(...parts: string[]): string {
  return `/${parts
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/")}`;
}

/**
 * Unwrap the native Object.freeze call without assuming that a local alias named Object is native.
 */
export function frozenArgument(
  c: TypeScriptContext,
  call: ts.CallExpression,
): ts.Expression | undefined {
  const access = call.expression;
  if (
    !ts.isPropertyAccessExpression(access) ||
    access.name.text !== "freeze" ||
    call.arguments.length !== 1
  )
    return;
  const object = c.declaration(access.expression);
  const method = c.declaration(access);
  if (
    object &&
    ts.isVariableDeclaration(object) &&
    object.name.getText() === "Object" &&
    c.declarationProvider(object)?.standard &&
    method &&
    c.declarationProvider(method)?.standard
  )
    return call.arguments[0];
}

/**
 * Factory returns exclude nested callbacks, which belong to different functions.
 */
export function factoryReturns(declaration: ts.Declaration | undefined): ts.Expression[] {
  const candidate =
    declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (
    !candidate ||
    !(
      ts.isFunctionDeclaration(candidate) ||
      ts.isFunctionExpression(candidate) ||
      ts.isMethodDeclaration(candidate) ||
      ts.isArrowFunction(candidate)
    ) ||
    !candidate.body
  )
    return [];
  if (!ts.isBlock(candidate.body)) return [candidate.body];
  const returned: ts.Expression[] = [];

  /**
   * Collect factory returns without entering implementations owned by nested functions.
   */
  const visit = (node: ts.Node) => {
    if (node !== candidate.body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isReturnStatement(node) && node.expression) returned.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(candidate.body);
  return returned;
}

/**
 * The implementation a factory call invokes, including the function returned by a curried factory
 * call such as `validate(options)(input)` or `const optional = validate(true)`.
 */
function factoryDeclaration(
  c: TypeScriptContext,
  node: ts.Expression,
  seen = new Set<ts.Node>(),
): ts.Declaration | undefined {
  if (seen.has(node)) return;
  seen.add(node);
  /**
   * The single function a factory call returns.
   */
  const returnedFunction = (call: ts.CallExpression) => {
    const returned = factoryReturns(factoryDeclaration(c, call.expression, seen));
    const [value] = returned;
    return returned.length === 1 && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
      ? value
      : undefined;
  };
  if (ts.isCallExpression(node)) return returnedFunction(node);
  const declaration = c.declaration(node);
  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer &&
    ts.isCallExpression(declaration.initializer) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & ts.NodeFlags.Const
  )
    return returnedFunction(declaration.initializer) ?? declaration;
  if (
    declaration &&
    ts.isPropertyAssignment(declaration) &&
    (ts.isArrowFunction(declaration.initializer) ||
      ts.isFunctionExpression(declaration.initializer))
  )
    return declaration.initializer;
  return declaration;
}

/**
 * Values appended to a const array literal by push or unshift calls in its scope.
 */
function pushedElements(
  c: TypeScriptContext,
  declaration: ts.VariableDeclaration,
): ts.Expression[] {
  if (
    !declaration.initializer ||
    !ts.isArrayLiteralExpression(declaration.initializer) ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    !(declaration.parent.flags & ts.NodeFlags.Const)
  )
    return [];
  const scope = ts.findAncestor(declaration, (node) => ts.isBlock(node) || ts.isSourceFile(node));
  const pushed: ts.Expression[] = [];
  if (scope)
    walk(scope, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["push", "unshift"].includes(node.expression.name.text) &&
        c.binding(node.expression.expression) === declaration
      )
        pushed.push(...node.arguments);
    });
  return pushed;
}

/**
 * Every path through the statement ends in a return with a value.
 */
function returnsValue(statement: ts.Statement): boolean {
  if (ts.isReturnStatement(statement)) return !!statement.expression;
  if (ts.isBlock(statement)) {
    const last = statement.statements.at(-1);
    return !!last && returnsValue(last);
  }
  if (ts.isSwitchStatement(statement)) return switchEnds(statement, returnsValue);
  return (
    ts.isIfStatement(statement) &&
    !!statement.elseStatement &&
    returnsValue(statement.thenStatement) &&
    returnsValue(statement.elseStatement)
  );
}

/**
 * A switch with a default clause never completes normally when no break leaves it and each
 * clause either falls through to the next one or ends the way `ends` accepts.
 */
export function switchEnds(
  statement: ts.SwitchStatement,
  ends: (statement: ts.Statement) => boolean,
): boolean {
  const clauses = statement.caseBlock.clauses;
  if (!clauses.some(ts.isDefaultClause)) return false;
  let escapes = false;
  /**
   * An unlabeled break outside nested loops and switches, or any labeled break, leaves the switch.
   */
  const visit = (node: ts.Node, nested: boolean) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isBreakStatement(node) && (node.label || !nested)) escapes = true;
    const inner = nested || ts.isIterationStatement(node, false) || ts.isSwitchStatement(node);
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  for (const clause of clauses) for (const item of clause.statements) visit(item, false);
  if (escapes) return false;
  return clauses.every((clause, index) => {
    const last = clause.statements.at(-1);
    return last ? ends(last) : index < clauses.length - 1;
  });
}

/**
 * A callable factory must return a value on every supported path and preserve Promise semantics.
 */
export function completeFactoryReturns(
  declaration: ts.Declaration | undefined,
  awaited = false,
): ts.Expression[] | undefined {
  const candidate =
    declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (
    !candidate ||
    !(
      ts.isFunctionDeclaration(candidate) ||
      ts.isFunctionExpression(candidate) ||
      ts.isArrowFunction(candidate) ||
      ts.isMethodDeclaration(candidate)
    ) ||
    !candidate.body ||
    candidate.asteriskToken ||
    (!awaited &&
      candidate.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword))
  )
    return;
  if (ts.isBlock(candidate.body) && !returnsValue(candidate.body)) return;
  let empty = false;
  /**
   * Nested implementations do not contribute return paths to their containing factory.
   */
  const inspect = (node: ts.Node) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node) && !node.expression) empty = true;
    ts.forEachChild(node, inspect);
  };
  // An expression body, such as a returned handler, holds no return statement of the factory.
  if (ts.isBlock(candidate.body)) inspect(candidate.body);
  const returned = factoryReturns(candidate);
  return !empty && returned.length ? returned : undefined;
}

/**
 * Link registrations to handler symbols and retain evidence for unknown handlers.
 */
export function connectHandlers(
  c: TypeScriptContext,
  entry: GraphNode,
  handlers: readonly ts.Expression[],
  evidence: string,
  seen = new Set<ts.Node>(),
  unwrap?: (handler: ts.Expression) => readonly ts.Expression[] | undefined,
) {
  for (const handler of handlers) {
    if (seen.has(handler)) {
      c.fragment.unresolved.push({
        from: entry.id,
        ...c.location(handler),
        expression: expressionLabel(handler).slice(0, 180),
        reason: "cyclic-handler-factory",
      });
      continue;
    }
    const visited = new Set([...seen, handler]);
    const unwrapped = unwrap?.(handler);
    if (unwrapped) {
      connectHandlers(c, entry, unwrapped, evidence, visited, unwrap);
      continue;
    }
    if (ts.isArrayLiteralExpression(handler)) {
      connectHandlers(c, entry, handler.elements, evidence, visited, unwrap);
      continue;
    }
    // A spread array or a conditional registers each handler it can supply.
    if (ts.isSpreadElement(handler) || ts.isParenthesizedExpression(handler)) {
      connectHandlers(c, entry, [handler.expression], evidence, visited, unwrap);
      continue;
    }
    if (ts.isConditionalExpression(handler)) {
      connectHandlers(c, entry, [handler.whenTrue, handler.whenFalse], evidence, visited, unwrap);
      continue;
    }
    const target = c.target(handler);
    const declaration = c.declaration(handler);
    if (target) {
      for (const context of entry.executionContexts ?? []) addExecutionContext(target, context);
      if (ts.isCallExpression(handler)) {
        const factory = c.target(handler.expression);
        if (factory)
          c.addEdge(entry, factory, handler, "registration", "inferred", `${evidence}-factory`);
        // The values the factory receives configure this entry's handler.
        c.adopt(handler, entry);
      }
      if (entry.kind === "api") {
        target.layer = "service";
        target.runtime = "server";
      } else if (entry.kind === "screen") {
        target.layer = "client";
        target.runtime = entry.runtime;
      }
      c.addEdge(entry, target, handler, "call", "resolved", evidence);
    } else if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      connectHandlers(
        c,
        entry,
        [declaration.initializer, ...pushedElements(c, declaration)],
        evidence,
        visited,
        unwrap,
      );
    } else if (ts.isCallExpression(handler) && c.target(handler.expression)) {
      c.addEdge(
        entry,
        c.target(handler.expression)!,
        handler,
        "registration",
        "inferred",
        `${evidence}-factory`,
      );
      c.adopt(handler, entry);
      const returned = factoryReturns(factoryDeclaration(c, handler.expression));
      if (!returned.length)
        c.fragment.unresolved.push({
          from: entry.id,
          ...c.location(handler),
          expression: expressionLabel(handler).slice(0, 180),
          reason: "dynamic-handler-factory",
        });
      connectHandlers(c, entry, returned, `${evidence}-returned`, visited, unwrap);
    } else {
      const library =
        (ts.isCallExpression(handler) &&
          !!c.type(handler)?.getCallSignatures().length &&
          c.libraryTarget(handler)) ||
        c.dependency(ts.isCallExpression(handler) ? handler.expression : handler);
      if (library) {
        c.addEdge(entry, library, handler, "library", "inferred", `${evidence}-library-boundary`);
        /**
         * Preserve supplied source callbacks without claiming which branch the library invokes.
         */
        const callback = (value: ts.Node) => {
          const target = c.target(value);
          if (target) {
            c.addEdge(entry, target, value, "callback", "inferred", `${evidence}-library-callback`);
            return;
          }
          if (ts.isObjectLiteralExpression(value))
            for (const property of value.properties) {
              if (ts.isPropertyAssignment(property)) callback(property.initializer);
              else if (ts.isShorthandPropertyAssignment(property)) callback(property.name);
              else if (ts.isMethodDeclaration(property)) callback(property);
            }
          else if (ts.isArrayLiteralExpression(value))
            for (const element of value.elements) callback(element);
        };
        if (ts.isCallExpression(handler))
          for (const argument of handler.arguments) callback(argument);
        continue;
      }
      const imported = c.imported(ts.isCallExpression(handler) ? handler.expression : handler);
      c.fragment.unresolved.push({
        from: entry.id,
        ...c.location(handler),
        expression: expressionLabel(handler).slice(0, 180),
        reason: imported ? `external-route-handler:${imported.module}` : "unresolved-route-handler",
      });
    }
  }
}
