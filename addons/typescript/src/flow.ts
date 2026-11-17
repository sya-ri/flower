import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { completeFactoryReturns } from "./rules.ts";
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
   * A selected runtime member survives structural source annotations without a synthetic AST.
   */
  target?: GraphNode;

  /**
   * Outermost captured call supplying this function input.
   */
  origin?: ts.CallExpression | ts.NewExpression;

  /**
   * Captured omission or explicit nullish value, without an invented callable implementation.
   */
  absent?: boolean;

  /**
   * A branch lacking an object property permits an earlier spread assignment to supply it.
   */
  missing?: boolean;
}

/**
 * Follow source inputs, object members, and factory returns without executing application code.
 */
export function sourceValues(c: TypeScriptContext) {
  const callers = new Map<string, (ts.CallExpression | ts.NewExpression)[]>();
  const functions = new Map<string, ts.FunctionLikeDeclaration>();
  const indirect: (ts.CallExpression | ts.NewExpression)[] = [];
  const resolving = new Map<string, number>();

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
    const callback = node.parent;
    const registration = callback.parent;
    if (
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
      callback.parameters[0] === node &&
      ts.isCallExpression(registration) &&
      registration.arguments[0] === callback &&
      ts.isPropertyAccessExpression(registration.expression) &&
      registration.expression.name.text === "then" &&
      ts.isCallExpression(registration.expression.expression) &&
      path.length >= 1
    ) {
      const target = c.moduleExport(registration.expression.expression, path[0]);
      if (target && path.length === 1) return [{ node, target }];
      if (target?.runtime === "library") {
        const exported = [target.properties?.libraryExport, ...path.slice(1)].join(".");
        const member = c.addNode(
          "external",
          `${target.properties?.libraryModule}::${exported}`,
          node,
          {
            id: `library:${c.source(node).projectId}:${target.properties?.libraryModule}:${exported}`,
            runtime: "library",
            layer: "library",
            properties: { ...target.properties, libraryExport: exported },
          },
        );
        return [{ node, target: member }];
      }
    }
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
      const supplied = call.arguments?.[index];
      const type = supplied && c.type(supplied);
      const value =
        supplied && !(type && type.flags & ts.TypeFlags.Undefined) ? supplied : node.initializer;
      if (!value && !path.length) return [{ node: supplied ?? node, absent: true, origin: call }];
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
    const pending: SourceValue[] = [];
    for (const property of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const value = resolve(property.expression, path, seen);
        if (value === undefined) return;
        if (!value.length) continue;
        pending.push(...value.filter((item) => !item.missing));
        if (!value.some((item) => item.missing)) return pending;
      } else {
        const keyName = name(property.name);
        if (keyName === undefined) return;
        if (keyName !== key) continue;
        const value = resolve(
          ts.isPropertyAssignment(property)
            ? property.initializer
            : ts.isShorthandPropertyAssignment(property)
              ? property.name
              : property,
          tail,
          seen,
        );
        return (
          value && [
            ...pending,
            ...(value.length
              ? value.map((item) => ({ ...item, missing: false }))
              : [{ node: property, absent: true }]),
          ]
        );
      }
    }
    return pending.length ? [...pending, { node, absent: true, missing: true }] : [];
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
    const occurrence = `${c.location(node).file}:${node.getStart()}:${node.end}:${node.kind}`;
    const identity = `${occurrence}:${JSON.stringify(path)}`;
    const previousDepth = resolving.get(occurrence);
    if (seen.has(identity) || (previousDepth !== undefined && path.length >= previousDepth)) return;
    resolving.set(occurrence, path.length);
    try {
      const visited = new Set([...seen, identity]);
      const resolvedMember = path.length ? c.memberTarget(node, path) : undefined;
      if (resolvedMember) return [{ node, target: resolvedMember }];
      const type = !path.length && c.type(node);
      if (type && type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null))
        return [{ node, absent: true }];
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
        if (yes && no && path.length) {
          if (!yes.length && no.length)
            return [...no, { node: node.whenTrue, absent: true, missing: true }];
          if (!no.length && yes.length)
            return [...yes, { node: node.whenFalse, absent: true, missing: true }];
        }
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
        const direct = c.target(node.expression);
        const callees = direct
          ? [{ node: node.expression, target: direct }]
          : resolve(node.expression, [], visited);
        if (
          callees?.length &&
          callees.every(
            (value) =>
              !value.absent && functions.has((value.target ?? c.target(value.node))?.id ?? ""),
          )
        ) {
          const values = callees.map((value) => {
            const implementation = functions.get((value.target ?? c.target(value.node))!.id);
            const returned = completeFactoryReturns(implementation, awaited);
            const results = returned?.map((value) => resolve(value, path, visited, awaited));
            return results?.length && results.every((value) => value !== undefined)
              ? results.flatMap((value) => value!)
              : undefined;
          });
          if (values.every((value) => value !== undefined))
            return values.flatMap((value) => value!);
        }
      }
      if (!path.length) return [{ node }];
    } finally {
      if (previousDepth === undefined) resolving.delete(occurrence);
      else resolving.set(occurrence, previousDepth);
    }
  }

  /**
   * Direct truthiness checks prevent a known omitted callback from being invoked.
   */
  function guarded(call: ts.CallExpression): boolean {
    if (call.questionDotToken) return true;
    /**
     * Compare receiver bindings rather than the spelling of interface member names.
     */
    const same = (left: ts.Node, right: ts.Node): boolean => {
      if (ts.isParenthesizedExpression(left)) return same(left.expression, right);
      if (ts.isIdentifier(left) && ts.isIdentifier(right))
        return !!c.binding(left) && c.binding(left) === c.binding(right);
      return (
        ts.isPropertyAccessExpression(left) &&
        ts.isPropertyAccessExpression(right) &&
        left.name.text === right.name.text &&
        same(left.expression, right.expression)
      );
    };
    let child: ts.Node = call;
    for (
      let parent = child.parent;
      parent && !ts.isFunctionLike(parent);
      child = parent, parent = parent.parent
    ) {
      if (
        ts.isIfStatement(parent) &&
        parent.thenStatement === child &&
        same(parent.expression, call.expression)
      )
        return true;
      if (
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        parent.right === child &&
        same(parent.left, call.expression)
      )
        return true;
    }
    return false;
  }

  /**
   * Known source and library callable values retain application caller contexts.
   */
  function connect(call: ts.CallExpression): boolean {
    const values = resolve(call.expression);
    if (values?.some((value) => value.absent) && !guarded(call)) return false;
    const targets = values?.map((value) => ({
      ...value,
      target: value.absent
        ? c.addNode("function", "optional value omitted", value.node, {
            properties: {
              sourceRole: "reference",
              display: "detail",
              valueAbsent: true,
              implementationCaptured: false,
            },
          })
        : (value.target ?? c.target(value.node) ?? c.libraryTarget(value.node)),
    }));
    if (!targets?.length || targets.some((value) => !value.target)) return false;
    const owner = c.owner(call);
    const location = c.location(call);
    let input: GraphNode | undefined;
    for (const value of targets) {
      const target = value.target!;
      if (!value.origin) {
        c.addEdge(
          owner,
          target,
          call,
          value.absent ? "reference" : "call",
          "inferred",
          "typescript-source-value",
        );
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
      c.addEdge(
        binding,
        target,
        call,
        value.absent ? "reference" : "callback",
        "inferred",
        "typescript-source-value",
      );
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
        if (!target) {
          indirect.push(node);
          return;
        }
        const calls = callers.get(target.id) ?? [];
        calls.push(node);
        callers.set(target.id, calls);
      }
    });
  return {
    resolve,
    connect,
    /**
     * Literal module exports and source function values can expose additional captured callers.
     */
    prepare() {
      let changed = true;
      while (changed) {
        changed = false;
        for (const call of indirect) {
          if (c.dependency(call.expression)) continue;
          const values = resolve(call.expression);
          const targets = values?.map(
            (value) => !value.absent && (value.target ?? c.target(value.node)),
          );
          if (!targets?.length || targets.some((target) => !target || !functions.has(target.id)))
            continue;
          for (const target of targets) {
            if (!target) continue;
            const calls = callers.get(target.id) ?? [];
            if (calls.includes(call)) continue;
            calls.push(call);
            callers.set(target.id, calls);
            changed = true;
          }
        }
      }
    },
  };
}
