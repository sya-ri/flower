import ts from "typescript";
import type { TypeScriptContext } from "./index.ts";

/**
 * A formal input bound to the expression a caller supplied, or to an already evaluated string.
 */
export type Binding =
  | {
      /**
       * Argument expression supplied by the caller.
       */
      expression: ts.Expression;

      /**
       * Bindings in effect where the argument was written.
       */
      environment: Environment;
    }
  | {
      /**
       * Exact string value, such as a callback argument produced by a string builtin.
       */
      value: string;
    };

/**
 * Formal inputs bound along one chain of source calls.
 */
export type Environment = ReadonlyMap<ts.ParameterDeclaration, Binding>;

/**
 * A captured function reached with the bindings of the call chain that produced it.
 */
export interface AppliedFunction {
  /**
   * Captured function implementation.
   */
  fn: ts.SignatureDeclaration;

  /**
   * Bindings in effect for the function's body.
   */
  environment: Environment;
}

/**
 * Bound recursion through call chains and string evaluation.
 */
const maxDepth = 24;

/**
 * Remove syntax that keeps the runtime value unchanged.
 */
function unwrap(node: ts.Node): ts.Node {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
    node = node.expression;
  return node;
}

/**
 * Expressions a captured function returns, excluding nested function bodies.
 */
export function returnedExpressions(fn: ts.SignatureDeclaration): ts.Expression[] {
  const body = (fn as ts.FunctionLikeDeclaration).body;
  if (!body) return [];
  if (!ts.isBlock(body)) return [body];
  const found: ts.Expression[] = [];
  /**
   * Visit statements owned by this function only.
   */
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
  return found;
}

/**
 * A known literal part of a symbolic string.
 */
interface TextTerm {
  /**
   * Discriminant.
   */
  kind: "text";

  /**
   * Literal text.
   */
  value: string;
}

/**
 * A formal input that no call in the chain bound.
 */
interface InputTerm {
  /**
   * Discriminant.
   */
  kind: "input";

  /**
   * Unbound parameter, compared by identity.
   */
  parameter: ts.ParameterDeclaration;
}

/**
 * A function argument, such as a replacement callback, compared by identity.
 */
interface FunctionTerm {
  /**
   * Discriminant.
   */
  kind: "function";

  /**
   * Function expression.
   */
  node: ts.Node;
}

/**
 * A string builtin applied to a symbolic receiver.
 */
interface ApplyTerm {
  /**
   * Discriminant.
   */
  kind: "apply";

  /**
   * Builtin method name.
   */
  name: string;

  /**
   * Symbolic receiver.
   */
  receiver: Term;

  /**
   * Symbolic arguments.
   */
  arguments: Term[];
}

/**
 * Concatenated parts with adjacent literals joined.
 */
interface ConcatTerm {
  /**
   * Discriminant.
   */
  kind: "concat";

  /**
   * Ordered parts.
   */
  parts: Term[];
}

/**
 * A symbolic string: unbound formal inputs stay symbols, and builtins on them stay applications.
 */
type Term = TextTerm | InputTerm | FunctionTerm | ApplyTerm | ConcatTerm;

/**
 * Evaluate source call chains with their argument bindings, without executing analyzed code.
 */
export function evaluation(c: TypeScriptContext) {
  /**
   * Bind a call's positional arguments to a function's formal inputs; rest inputs stay unbound.
   */
  function bind(
    fn: ts.SignatureDeclaration,
    call: ts.CallExpression,
    environment: Environment,
    outer: Environment,
  ): Environment {
    const bound = new Map(outer);
    let position = 0;
    for (const argument of call.arguments) {
      if (ts.isSpreadElement(argument)) break;
      const parameter = fn.parameters[position++];
      if (!parameter || parameter.dotDotDotToken) break;
      bound.set(parameter, { expression: argument, environment });
    }
    return bound;
  }

  /**
   * Captured functions an expression evaluates to, with the bindings of the chain producing them.
   */
  function functions(
    node: ts.Node,
    environment: Environment = new Map(),
    depth = 0,
  ): AppliedFunction[] {
    if (depth > maxDepth) return [];
    const value = unwrap(node);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
      return [{ fn: value, environment }];
    if (ts.isConditionalExpression(value))
      return [
        ...functions(value.whenTrue, environment, depth + 1),
        ...functions(value.whenFalse, environment, depth + 1),
      ];
    if (ts.isCallExpression(value))
      return functions(value.expression, environment, depth + 1).flatMap((applied) => {
        const inner = bind(applied.fn, value, environment, applied.environment);
        return returnedExpressions(applied.fn).flatMap((returned) =>
          functions(returned, inner, depth + 1),
        );
      });
    if (!ts.isIdentifier(value)) return [];
    const declaration = c.binding(value);
    if (!declaration) return [];
    if (ts.isParameter(declaration)) {
      const binding = environment.get(declaration);
      return binding && "expression" in binding
        ? functions(binding.expression, binding.environment, depth + 1)
        : [];
    }
    if (ts.isFunctionDeclaration(declaration) && declaration.body)
      return [{ fn: declaration, environment }];
    if (
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return functions(declaration.initializer, environment, depth + 1);
    return [];
  }

  /**
   * String builtins whose results depend only on their receiver and literal arguments.
   */
  function builtin(
    receiver: string,
    name: string,
    call: ts.CallExpression,
    environment: Environment,
    depth: number,
  ): string | undefined {
    const strings = call.arguments.map((argument) => string(argument, environment, depth + 1));
    const numbers = call.arguments.map((argument) => {
      const item = unwrap(argument);
      return ts.isNumericLiteral(item) ? Number(item.text) : undefined;
    });
    /**
     * Accept at most the documented number of arguments.
     */
    const known = (count: number) => call.arguments.length <= count;
    switch (name) {
      case "toUpperCase":
      case "toLocaleUpperCase":
        return call.arguments.length ? undefined : receiver.toUpperCase();
      case "toLowerCase":
      case "toLocaleLowerCase":
        return call.arguments.length ? undefined : receiver.toLowerCase();
      case "trim":
        return receiver.trim();
      case "trimStart":
        return receiver.trimStart();
      case "trimEnd":
        return receiver.trimEnd();
      case "charAt":
        return known(1) && numbers[0] !== undefined ? receiver.charAt(numbers[0]) : undefined;
      case "at":
        return known(1) && numbers[0] !== undefined ? receiver.at(numbers[0]) : undefined;
      case "slice":
      case "substring":
        if (!known(2) || numbers.some((item) => item === undefined)) return undefined;
        return name === "slice"
          ? receiver.slice(...(numbers as number[]))
          : receiver.substring(...(numbers as [number, number?]));
      case "concat":
        return strings.every((item) => item !== undefined)
          ? receiver.concat(...(strings as string[]))
          : undefined;
      case "replace":
      case "replaceAll":
        return replace(receiver, name, call, environment, depth);
      default:
        return undefined;
    }
  }

  /**
   * Apply `replace` with a literal pattern and a string or expression-bodied callback replacement.
   */
  function replace(
    receiver: string,
    name: "replace" | "replaceAll",
    call: ts.CallExpression,
    environment: Environment,
    depth: number,
  ): string | undefined {
    const [patternNode, replacementNode] = call.arguments.map(unwrap);
    if (!patternNode || !replacementNode || call.arguments.length !== 2) return undefined;
    let pattern: string | RegExp | undefined;
    if (ts.isRegularExpressionLiteral(patternNode)) {
      const text = patternNode.text;
      const end = text.lastIndexOf("/");
      try {
        pattern = new RegExp(text.slice(1, end), text.slice(end + 1));
      } catch {
        return undefined;
      }
    } else pattern = string(patternNode, environment, depth + 1);
    if (pattern === undefined) return undefined;
    const callback =
      (ts.isArrowFunction(replacementNode) || ts.isFunctionExpression(replacementNode)) &&
      returnedExpressions(replacementNode).length === 1
        ? replacementNode
        : undefined;
    const literal = callback ? undefined : string(replacementNode, environment, depth + 1);
    if (!callback && literal === undefined) return undefined;
    let failed = false;
    /**
     * Evaluate the replacement for one match with its groups bound to the callback inputs.
     */
    const replacer = (...match: unknown[]) => {
      const inner = new Map(environment);
      callback!.parameters.forEach((parameter, index) => {
        if (typeof match[index] === "string") inner.set(parameter, { value: match[index] });
      });
      const result = string(returnedExpressions(callback!)[0], inner, depth + 1);
      if (result === undefined) failed = true;
      return result ?? "";
    };
    let result: string;
    try {
      result =
        name === "replace"
          ? callback
            ? receiver.replace(pattern, replacer)
            : receiver.replace(pattern, literal!)
          : callback
            ? receiver.replaceAll(pattern, replacer)
            : receiver.replaceAll(pattern, literal!);
    } catch {
      return undefined;
    }
    return failed ? undefined : result;
  }

  /**
   * Evaluate an exact string; any unknown part leaves the whole value unknown.
   */
  function string(
    node: ts.Node | undefined,
    environment: Environment = new Map(),
    depth = 0,
  ): string | undefined {
    if (!node || depth > maxDepth) return undefined;
    const value = unwrap(node);
    if (ts.isStringLiteralLike(value)) return value.text;
    if (ts.isNumericLiteral(value)) return String(Number(value.text));
    if (ts.isTemplateExpression(value)) {
      let result = value.head.text;
      for (const span of value.templateSpans) {
        const part = string(span.expression, environment, depth + 1);
        if (part === undefined) return undefined;
        result += part + span.literal.text;
      }
      return result;
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = string(value.left, environment, depth + 1);
      const right = left === undefined ? undefined : string(value.right, environment, depth + 1);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (ts.isCallExpression(value)) {
      const callee = unwrap(value.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const receiver = string(callee.expression, environment, depth + 1);
        if (receiver !== undefined)
          return builtin(receiver, callee.name.text, value, environment, depth);
      }
      const results = new Set(
        functions(callee, environment, depth + 1).flatMap((applied) => {
          const inner = bind(applied.fn, value, environment, applied.environment);
          return returnedExpressions(applied.fn).map((returned) =>
            string(returned, inner, depth + 1),
          );
        }),
      );
      return results.size === 1 ? [...results][0] : undefined;
    }
    if (!ts.isIdentifier(value)) return undefined;
    const declaration = c.binding(value);
    if (declaration && ts.isParameter(declaration)) {
      const binding = environment.get(declaration);
      if (!binding) return undefined;
      return "value" in binding
        ? binding.value
        : string(binding.expression, binding.environment, depth + 1);
    }
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return string(declaration.initializer, environment, depth + 1);
    return c.value(value);
  }

  /**
   * Join adjacent literal parts so equal values compare structurally.
   */
  const concat = (parts: Term[]): Term => {
    const flat: Term[] = [];
    for (const part of parts.flatMap((item) => (item.kind === "concat" ? item.parts : [item]))) {
      const last = flat.at(-1);
      if (part.kind === "text" && last?.kind === "text")
        flat[flat.length - 1] = { kind: "text", value: last.value + part.value };
      else if (!(part.kind === "text" && part.value === "")) flat.push(part);
    }
    return flat.length === 1 ? flat[0] : flat.length ? { kind: "concat", parts: flat } : text("");
  };

  /**
   * A literal term.
   */
  const text = (value: string): Term => ({ kind: "text", value });

  /**
   * Structural equality, with formal inputs and functions compared by declaration identity.
   */
  const same = (left: Term, right: Term): boolean => {
    if (left.kind !== right.kind) return false;
    switch (left.kind) {
      case "text":
        return left.value === (right as typeof left).value;
      case "input":
        return left.parameter === (right as typeof left).parameter;
      case "function":
        return left.node === (right as typeof left).node;
      case "apply": {
        const other = right as typeof left;
        return (
          left.name === other.name &&
          same(left.receiver, other.receiver) &&
          left.arguments.length === other.arguments.length &&
          left.arguments.every((argument, index) => same(argument, other.arguments[index]))
        );
      }
      case "concat": {
        const other = right as typeof left;
        return (
          left.parts.length === other.parts.length &&
          left.parts.every((part, index) => same(part, other.parts[index]))
        );
      }
    }
  };

  /**
   * Evaluate a symbolic string; unknown values other than unbound formal inputs leave it unknown.
   */
  function term(node: ts.Node | undefined, environment: Environment, depth = 0): Term | undefined {
    if (!node || depth > maxDepth) return undefined;
    const exact = string(node, environment, depth);
    if (exact !== undefined) return text(exact);
    const value = unwrap(node);
    if (ts.isRegularExpressionLiteral(value)) return text(value.text);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
      return { kind: "function", node: value };
    if (ts.isTemplateExpression(value)) {
      const parts: Term[] = [text(value.head.text)];
      for (const span of value.templateSpans) {
        const part = term(span.expression, environment, depth + 1);
        if (!part) return undefined;
        parts.push(part, text(span.literal.text));
      }
      return concat(parts);
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = term(value.left, environment, depth + 1);
      const right = left && term(value.right, environment, depth + 1);
      return left && right ? concat([left, right]) : undefined;
    }
    if (ts.isCallExpression(value)) {
      const callee = unwrap(value.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const receiver = term(callee.expression, environment, depth + 1);
        if (receiver && receiver.kind !== "text" && receiver.kind !== "function") {
          const args = value.arguments.map((argument) => term(argument, environment, depth + 1));
          return args.every((argument) => argument !== undefined)
            ? { kind: "apply", name: callee.name.text, receiver, arguments: args as Term[] }
            : undefined;
        }
      }
      const results = functions(callee, environment, depth + 1).flatMap((applied) => {
        const inner = bind(applied.fn, value, environment, applied.environment);
        return returnedExpressions(applied.fn).map((returned) => term(returned, inner, depth + 1));
      });
      return results.length && results.every((item) => item && same(item, results[0]!))
        ? results[0]
        : undefined;
    }
    if (!ts.isIdentifier(value)) return undefined;
    const declaration = c.binding(value);
    if (declaration && ts.isParameter(declaration)) {
      const binding = environment.get(declaration);
      if (!binding) return { kind: "input", parameter: declaration };
      return "value" in binding
        ? text(binding.value)
        : term(binding.expression, binding.environment, depth + 1);
    }
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return term(declaration.initializer, environment, depth + 1);
    return undefined;
  }

  /**
   * Values an object expression assigns to a computed member, following the call chain that built
   * it so keys derived from the same inputs match even when their strings are unknown.
   */
  function members(
    receiver: ts.Node,
    key: ts.Expression | ts.MemberName,
    environment: Environment = new Map(),
    computedOnly = false,
  ): ts.Node[] {
    const wanted =
      ts.isIdentifier(key) && ts.isPropertyAccessExpression(key.parent) && key.parent.name === key
        ? text(key.text)
        : ts.isPrivateIdentifier(key)
          ? undefined
          : term(key, environment);
    if (!wanted) return [];
    /**
     * Values assigned to the wanted key within one object-producing expression.
     */
    const visit = (node: ts.Node, scope: Environment, depth: number): ts.Node[] => {
      if (depth > maxDepth) return [];
      const value = unwrap(node);
      if (ts.isObjectLiteralExpression(value)) {
        let found: ts.Node[] = [];
        for (const property of value.properties) {
          if (ts.isSpreadAssignment(property)) {
            const spread = visit(property.expression, scope, depth + 1);
            if (spread.length) found = spread;
            continue;
          }
          if (
            !ts.isPropertyAssignment(property) &&
            !ts.isShorthandPropertyAssignment(property) &&
            !ts.isMethodDeclaration(property)
          )
            continue;
          const name = ts.isComputedPropertyName(property.name)
            ? term(property.name.expression, scope)
            : !computedOnly &&
                (ts.isIdentifier(property.name) ||
                  ts.isStringLiteralLike(property.name) ||
                  ts.isNumericLiteral(property.name))
              ? text(property.name.text)
              : undefined;
          if (name && same(name, wanted))
            found = [
              ts.isPropertyAssignment(property)
                ? property.initializer
                : ts.isShorthandPropertyAssignment(property)
                  ? property.name
                  : property,
            ];
        }
        return found;
      }
      if (ts.isConditionalExpression(value))
        return [
          ...visit(value.whenTrue, scope, depth + 1),
          ...visit(value.whenFalse, scope, depth + 1),
        ];
      if (ts.isCallExpression(value))
        return functions(value.expression, scope).flatMap((applied) => {
          const inner = bind(applied.fn, value, scope, applied.environment);
          return returnedExpressions(applied.fn).flatMap((returned) =>
            visit(returned, inner, depth + 1),
          );
        });
      if (!ts.isIdentifier(value)) return [];
      const declaration = c.binding(value);
      if (declaration && ts.isParameter(declaration)) {
        const binding = scope.get(declaration);
        return binding && "expression" in binding
          ? visit(binding.expression, binding.environment, depth + 1)
          : [];
      }
      return declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer
        ? visit(declaration.initializer, scope, depth + 1)
        : [];
    };
    return visit(receiver, environment, 0);
  }

  return { bind, functions, string, members };
}
