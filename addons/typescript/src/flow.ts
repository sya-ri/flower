import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { factoryReturns } from "./rules.ts";
import { walk, expressionLabel, type TypeScriptContext } from "./index.ts";

/**
 * Source values preserve the caller that supplied a formal input across forwarding functions.
 */
export interface SourceValue {
  /**
   * Captured expression supplying the value, before application type annotations replace its symbol.
   */
  node: ts.Node;

  /**
   * Outermost captured call supplying this function input.
   */
  origin?: ts.CallExpression | ts.NewExpression;
}

/**
 * Follow source inputs, object members, and factory returns without executing application code.
 */
export function sourceValues(c: TypeScriptContext) {
  const callers = new Map<string, (ts.CallExpression | ts.NewExpression)[]>();
  const functions = new Map<string, ts.FunctionLikeDeclaration>();

  /**
   * Value-flow aliases require immutable local bindings.
   */
  const immutable = (node: ts.VariableDeclaration) =>
    ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.Const);

  /**
   * Static object keys keep computed and opaque overrides unresolved.
   */
  const name = (node: ts.PropertyName | ts.BindingName) =>
    ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)
      ? node.text
      : ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)
        ? node.expression.text
        : undefined;

  /**
   * Every captured caller must supply a known value before a formal input can be resolved.
   */
  function parameter(
    node: ts.ParameterDeclaration,
    path: readonly string[],
    seen: Set<string>,
  ): SourceValue[] | undefined {
    const owner = c.target(node.parent);
    const implementation = owner && functions.get(owner.id);
    const calls = owner && callers.get(owner.id);
    if (!implementation || !calls?.length || node.dotDotDotToken) return;
    const index = implementation.parameters.indexOf(node);
    const values = calls.map((call) => {
      if (
        call.arguments?.some(
          (argument, position) => position <= index && ts.isSpreadElement(argument),
        )
      )
        return;
      const value = call.arguments?.[index] ?? node.initializer;
      return (
        value &&
        resolve(value, path, seen)?.map((item) => ({ ...item, origin: item.origin ?? call }))
      );
    });
    return values.every((value) => value !== undefined)
      ? values.flatMap((value) => value!)
      : undefined;
  }

  /**
   * Source object properties honor spread order; an opaque later spread blocks earlier values.
   */
  function member(
    node: ts.ObjectLiteralExpression,
    path: readonly string[],
    seen: Set<string>,
  ): SourceValue[] | undefined {
    const [key, ...tail] = path;
    for (const property of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const value = resolve(property.expression, path, seen);
        if (value === undefined || value.length) return value;
      } else {
        const keyName = name(property.name);
        if (keyName === undefined) return;
        if (keyName !== key) continue;
        return resolve(
          ts.isPropertyAssignment(property)
            ? property.initializer
            : ts.isShorthandPropertyAssignment(property)
              ? property.name
              : property,
          tail,
          seen,
        );
      }
    }
    return [];
  }

  /**
   * Preserve only supported immutable paths; cycles and unknown branches remain explicit gaps.
   */
  function resolve(
    node: ts.Node,
    path: readonly string[] = [],
    seen = new Set<string>(),
    awaited = false,
  ): SourceValue[] | undefined {
    const identity = `${c.location(node).file}:${node.getStart()}:${JSON.stringify(path)}`;
    if (seen.has(identity)) return;
    const visited = new Set([...seen, identity]);
    if (!path.length && (c.target(node) || c.libraryTarget(node))) return [{ node }];
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return resolve(node.expression, path, visited, awaited);
    if (ts.isAwaitExpression(node)) return resolve(node.expression, path, visited, true);
    if (ts.isConditionalExpression(node)) {
      const yes = resolve(node.whenTrue, path, visited),
        no = resolve(node.whenFalse, path, visited);
      return yes && no ? [...yes, ...no] : undefined;
    }
    if (ts.isPropertyAccessExpression(node))
      return resolve(node.expression, [node.name.text, ...path], visited);
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression && c.value(node.argumentExpression);
      return key === undefined ? undefined : resolve(node.expression, [key, ...path], visited);
    }
    if (ts.isObjectLiteralExpression(node))
      return path.length ? member(node, path, visited) : [{ node }];
    const binding = c.binding(node);
    if (binding && ts.isVariableDeclaration(binding) && immutable(binding) && binding.initializer)
      return resolve(binding.initializer, path, visited, awaited);
    if (binding && ts.isParameter(binding)) return parameter(binding, path, visited);
    if (
      binding &&
      ts.isBindingElement(binding) &&
      !binding.dotDotDotToken &&
      ts.isObjectBindingPattern(binding.parent)
    ) {
      const key = name(binding.propertyName ?? binding.name);
      if (key === undefined) return;
      const container = binding.parent.parent;
      if (ts.isParameter(container)) return parameter(container, [key, ...path], visited);
      if (ts.isVariableDeclaration(container) && immutable(container) && container.initializer)
        return resolve(container.initializer, [key, ...path], visited);
    }
    if (ts.isCallExpression(node)) {
      const target = c.target(node.expression);
      const implementation = target && functions.get(target.id);
      if (
        implementation &&
        !implementation.asteriskToken &&
        (awaited ||
          !implementation.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
          )) &&
        implementation.body &&
        (!ts.isBlock(implementation.body) ||
          (implementation.body.statements.length > 0 &&
            ts.isReturnStatement(implementation.body.statements.at(-1)!)))
      ) {
        const returned = factoryReturns(implementation);
        let emptyReturn = false;
        /**
         * A return without a value is an unknown callable path, excluding nested implementations.
         */
        const inspect = (child: ts.Node) => {
          if (child !== implementation.body && (ts.isFunctionLike(child) || ts.isClassLike(child)))
            return;
          if (ts.isReturnStatement(child) && !child.expression) emptyReturn = true;
          ts.forEachChild(child, inspect);
        };
        inspect(implementation.body);
        if (emptyReturn) return;
        const values = returned.map((value) => resolve(value, path, visited, awaited));
        if (values.length && values.every((value) => value !== undefined))
          return values.flatMap((value) => value!);
      }
    }
    if (!path.length) return [{ node }];
  }

  /**
   * Known source and library callable values retain application caller contexts.
   */
  function connect(call: ts.CallExpression): boolean {
    const values = resolve(call.expression);
    const targets = values?.map((value) => ({
      ...value,
      target: c.target(value.node) ?? c.libraryTarget(value.node),
    }));
    if (!targets?.length || targets.some((value) => !value.target)) return false;
    const owner = c.owner(call);
    const location = c.location(call);
    let input: GraphNode | undefined;
    for (const value of targets) {
      const target = value.target!;
      if (!value.origin) {
        c.addEdge(owner, target, call, "call", "inferred", "typescript-source-value");
        continue;
      }
      input ??= c.addNode("function", `${expressionLabel(call.expression)} callback input`, call, {
        id: `typescript-input:${owner.id}:${location.file}:${location.line}:${location.column}`,
        properties: {
          display: "detail",
          sourceRole: "reference",
          callbackInput: true,
          callOwnerId: owner.id,
        },
      });
      c.addEdge(owner, input, call, "reference", "inferred", "typescript-callback-input");
      const origin = c.location(value.origin);
      const binding = c.addNode(
        "function",
        `${expressionLabel(call.expression)} bound callback`,
        call,
        {
          id: `typescript-binding:${input.id}:${origin.file}:${origin.line}:${origin.column}:${target.id}`,
          properties: {
            display: "detail",
            sourceRole: "reference",
            callbackBinding: true,
            inputId: input.id,
            callOwnerId: owner.id,
            bindingFile: origin.file,
            bindingLine: origin.line,
          },
        },
      );
      c.addEdge(
        c.owner(value.origin),
        binding,
        value.origin,
        "reference",
        "inferred",
        "typescript-input-binding",
      );
      c.addEdge(binding, target, call, "callback", "inferred", "typescript-source-value");
    }
    return true;
  }

  for (const file of c.files)
    walk(file, (node) => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isConstructorDeclaration(node)
      ) {
        const target = c.target(node);
        if (target) functions.set(target.id, node);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const target = c.target(node.expression);
        if (!target) return;
        const calls = callers.get(target.id) ?? [];
        calls.push(node);
        callers.set(target.id, calls);
      }
    });
  return { resolve, connect };
}
