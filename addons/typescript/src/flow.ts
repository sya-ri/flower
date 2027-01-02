import { evaluation } from "./evaluation.ts";
import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, expressionLabel, type TypeScriptContext } from "./index.ts";
import { sourceMutations } from "./mutations.ts";
import { switchEnds } from "./rules.ts";

/**
 * A literal runtime guard selects a property value without trusting a type assertion.
 */
interface SourceDiscriminant {
  /**
   * Direct property compared on the guarded receiver.
   */
  key: string;

  /**
   * Source string literal used by the runtime comparison.
   */
  value: string;

  /**
   * Whether this branch requires equality rather than inequality.
   */
  equal: boolean;
}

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
   * Selected callable signature retained before a source wrapper erases its SDK return type.
   */
  type?: ts.Type;

  /**
   * Outermost captured call supplying this function input.
   */
  origin?: ts.CallExpression | ts.NewExpression | ts.JsxOpeningElement | ts.JsxSelfClosingElement;

  /**
   * Captured omission or explicit nullish value, without an invented callable implementation.
   */
  absent?: boolean;

  /**
   * Explicit null does not activate JavaScript parameter defaults.
   */
  absentNull?: boolean;

  /**
   * A false boolean gate is not an omitted argument and does not activate a parameter default.
   */
  absentFalsy?: boolean;

  /**
   * Remaining receiver depth at a nullish container; a leaf guard cannot protect its parent.
   */
  absentPath?: number;

  /**
   * A branch lacking an object property permits an earlier spread assignment to supply it.
   */
  missing?: boolean;
}

/**
 * Shared lookup stack for value and library resolution, which reenter each other.
 * A result is reusable when every cycle it hit closed at its own frame or deeper.
 */
export interface ResolutionCycles {
  /**
   * Start a lookup and return its stack depth.
   */
  enter(): number;

  /**
   * Record that a reentrant lookup stopped at the active frame of the given depth.
   */
  cut(depth: number): void;

  /**
   * Finish a lookup and report whether its result is independent of its active ancestors.
   */
  leave(depth: number): boolean;
}

/**
 * Two `this` keywords denote the same object when the same class or function binds both; arrow
 * functions and instance methods do not bind their own.
 */
function sameThis(left: ts.Node, right: ts.Node): boolean {
  /**
   * The class or ordinary function that binds `this` at a node.
   */
  const scope = (node: ts.Node) =>
    ts.findAncestor(
      node.parent,
      (item) =>
        ts.isClassLike(item) ||
        (ts.isFunctionLike(item) && !ts.isArrowFunction(item) && !ts.isClassLike(item.parent)),
    );
  return right.kind === ts.SyntaxKind.ThisKeyword && !!scope(left) && scope(left) === scope(right);
}

/**
 * The length of a tuple type whose elements are all required, as a spread of it supplies exactly
 * that many arguments.
 */
function tupleLength(type: ts.Type | undefined): number | undefined {
  if (!type || !(type.flags & ts.TypeFlags.Object)) return;
  if (!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) return;
  const target = (type as ts.TypeReference).target as ts.TupleType;
  if (
    !(target.objectFlags & ts.ObjectFlags.Tuple) ||
    target.hasRestElement ||
    target.minLength !== target.fixedLength
  )
    return;
  return target.fixedLength;
}

/**
 * Follow source inputs, object members, and factory returns without executing application code.
 */
export function sourceValues(
  c: TypeScriptContext,
  frameworkValues: (node: ts.Node, path: readonly string[]) => SourceValue[] | undefined,
  cycles: ResolutionCycles,
) {
  const evaluator = evaluation(c);
  const callers = new Map<string, (ts.CallExpression | ts.NewExpression)[]>();
  const functions = new Map<string, ts.FunctionLikeDeclaration>();
  const indirect: (ts.CallExpression | ts.NewExpression)[] = [];
  const resolving = new Map<string, number>();
  const occurrences = new WeakMap<ts.Node, string>();
  let resolved = new WeakMap<ts.Node, Map<string, SourceValue[] | undefined>>();

  /**
   * Stack depth of each active identity and occurrence, used to locate the frame a cycle closes at.
   */
  const frames = new Map<string, number>();

  /**
   * Calls whose arguments currently supply each function's inputs while its returns are resolved.
   */
  const boundCalls = new Map<ts.FunctionLikeDeclaration, ts.CallExpression | ts.NewExpression>();

  /**
   * Occurrences of the active bound calls; values resolved under different bindings differ.
   */
  const bindingContext: string[] = [];

  /**
   * Bind a function and the enclosing curried factories to the call that supplies their inputs.
   * A function already bound on the active stack keeps its outer binding so recursion stays finite.
   */
  function bindCall(
    implementation: ts.FunctionLikeDeclaration,
    call: ts.CallExpression | ts.NewExpression,
  ): () => void {
    const added: ts.FunctionLikeDeclaration[] = [];
    let current: ts.FunctionLikeDeclaration | undefined = implementation;
    let site: ts.Node = call;
    while (current && (ts.isCallExpression(site) || ts.isNewExpression(site))) {
      if (boundCalls.has(current)) break;
      boundCalls.set(current, site);
      bindingContext.push(`${c.source(site).path}:${site.getStart()}:${site.end}`);
      added.push(current);
      // f(a)(b): the function called with b closes over the inputs that f received from f(a).
      const factoryCall: ts.Node = site.expression;
      if (!ts.isCallExpression(factoryCall)) break;
      const factory = c.target(factoryCall.expression);
      const outer = factory && functions.get(factory.id);
      if (!outer || !isWithin(current, outer)) break;
      current = outer;
      site = factoryCall;
    }
    return () => {
      for (const item of added) boundCalls.delete(item);
      bindingContext.length -= added.length;
    };
  }

  /**
   * Whether a function is declared inside another function's body.
   */
  function isWithin(inner: ts.Node, outer: ts.Node): boolean {
    for (let node: ts.Node | undefined = inner.parent; node; node = node.parent)
      if (node === outer) return true;
    return false;
  }

  /**
   * Caller discovery invalidates earlier values; cached results belong to one caller generation.
   */
  let generation = 0;
  let cachedGeneration = 0;
  const mutations = sourceMutations(c);
  const discriminantCache = new Map<ts.Node, SourceDiscriminant[]>();

  /**
   * A compiler member shared by source alternatives needs value flow instead of one representative.
   */
  function memberAlternatives(node: ts.Node): boolean {
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
    if (memberWrites(node)) return true;
    let receiver: ts.Node = node.expression;
    const seen = new Set<ts.Node>();
    while (!seen.has(receiver)) {
      seen.add(receiver);
      if (ts.isConditionalExpression(receiver)) return true;
      if (ts.isCallExpression(receiver) && c.target(receiver.expression)) return true;
      if (
        ts.isParenthesizedExpression(receiver) ||
        ts.isAsExpression(receiver) ||
        ts.isNonNullExpression(receiver) ||
        ts.isAwaitExpression(receiver)
      ) {
        receiver = receiver.expression;
        continue;
      }
      const binding = c.binding(receiver);
      if (binding && ts.isVariableDeclaration(binding) && binding.initializer) {
        receiver = binding.initializer;
        continue;
      }
      break;
    }
    const type = c.type(node.expression);
    if (type?.isUnion()) return true;
    const name = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : node.argumentExpression && c.value(node.argumentExpression);
    return name !== undefined && (type?.getProperty(name)?.declarations?.length ?? 0) > 1;
  }

  /**
   * A captured member assignment takes precedence over a compiler's initial method representative.
   */
  function memberWrites(node: ts.Node): boolean {
    return (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      mutations.at(node).length > 0
    );
  }

  /**
   * Replacing an SDK receiver does not replace its declared method; direct method writes do.
   */
  function runtimeMemberWrites(node: ts.Node, path: readonly string[] = []): boolean {
    return mutations.at(node, path).some((write) => !write.path.length);
  }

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
   * Runtime comparisons constrain captured object alternatives at the actual read occurrence.
   */
  function discriminants(node: ts.Node): SourceDiscriminant[] {
    const cached = discriminantCache.get(node);
    if (cached) return cached;
    const constraints: SourceDiscriminant[] = [];
    /**
     * Binding identity keeps equally spelled locals and unrelated object members separate.
     */
    const same = (left: ts.Node, right: ts.Node): boolean => {
      if (ts.isParenthesizedExpression(left)) return same(left.expression, right);
      if (ts.isParenthesizedExpression(right)) return same(left, right.expression);
      if (ts.isIdentifier(left) && ts.isIdentifier(right))
        return !!c.binding(left) && c.binding(left) === c.binding(right);
      if (left.kind === ts.SyntaxKind.ThisKeyword) return sameThis(left, right);
      return (
        ts.isPropertyAccessExpression(left) &&
        ts.isPropertyAccessExpression(right) &&
        left.name.text === right.name.text &&
        same(left.expression, right.expression)
      );
    };
    /**
     * True conjunctions and false disjunctions establish every constituent comparison.
     */
    const condition = (expression: ts.Node, truthy: boolean): void => {
      if (ts.isParenthesizedExpression(expression)) return condition(expression.expression, truthy);
      if (
        ts.isPrefixUnaryExpression(expression) &&
        expression.operator === ts.SyntaxKind.ExclamationToken
      )
        return condition(expression.operand, !truthy);
      if (!ts.isBinaryExpression(expression)) return;
      const operator = expression.operatorToken.kind;
      if (
        (truthy && operator === ts.SyntaxKind.AmpersandAmpersandToken) ||
        (!truthy && operator === ts.SyntaxKind.BarBarToken)
      ) {
        condition(expression.left, truthy);
        condition(expression.right, truthy);
      }
      if (
        operator !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
        operator !== ts.SyntaxKind.ExclamationEqualsEqualsToken
      )
        return;
      for (const [member, literal] of [
        [expression.left, expression.right],
        [expression.right, expression.left],
      ]) {
        if (
          !ts.isPropertyAccessExpression(member) ||
          !same(member.expression, node) ||
          !ts.isStringLiteralLike(literal)
        )
          continue;
        const changed = mutations.at(member);
        if (changed.some((write) => !write.path.length)) continue;
        constraints.push({
          key: member.name.text,
          value: literal.text,
          equal: truthy === (operator === ts.SyntaxKind.EqualsEqualsEqualsToken),
        });
      }
    };
    /**
     * A terminating preceding guard constrains statements that can still execute in its block.
     */
    const exits = (statement: ts.Statement): boolean =>
      ts.isReturnStatement(statement) ||
      ts.isThrowStatement(statement) ||
      (ts.isBlock(statement) &&
        !!statement.statements.length &&
        exits(statement.statements.at(-1)!));
    let child = node;
    for (
      let parent = node.parent;
      parent && !ts.isFunctionLike(parent);
      child = parent, parent = parent.parent
    ) {
      if (ts.isIfStatement(parent)) {
        if (child === parent.thenStatement) condition(parent.expression, true);
        if (child === parent.elseStatement) condition(parent.expression, false);
      }
      if (ts.isConditionalExpression(parent)) {
        if (child === parent.whenTrue) condition(parent.condition, true);
        if (child === parent.whenFalse) condition(parent.condition, false);
      }
      if (ts.isBlock(parent))
        for (const statement of parent.statements) {
          if (statement === child) break;
          if (
            ts.isIfStatement(statement) &&
            !statement.elseStatement &&
            exits(statement.thenStatement)
          )
            condition(statement.expression, false);
        }
    }
    discriminantCache.set(node, constraints);
    return constraints;
  }

  /**
   * Unknown discriminants retain their gap; only contradicted literal source objects are excluded.
   */
  function narrowed(
    node: ts.Node,
    initializer: ts.Node,
    path: readonly string[],
    seen: Set<string>,
    awaited: boolean,
  ): SourceValue[] | undefined {
    const constraints = path.length ? discriminants(node) : [];
    if (!constraints.length) return resolve(initializer, path, seen, awaited);
    const values = resolve(initializer, [], seen, awaited);
    if (!values) return;
    const selected = values.filter(
      (value) =>
        !constraints.some((constraint) => {
          const actual = resolve(value.node, [constraint.key], seen);
          const literals = actual?.map((item) => c.value(item.node));
          return (
            literals?.length &&
            literals.every(
              (literal) =>
                literal !== undefined &&
                (constraint.equal ? literal !== constraint.value : literal === constraint.value),
            )
          );
        }),
    );
    const members = selected.map<SourceValue[] | undefined>((value) =>
      value.absent
        ? [{ ...value, absentPath: path.length }]
        : resolve(value.node, path, seen, awaited)?.map((item) => ({
            ...item,
            origin: value.origin ?? item.origin,
          })),
    );
    return members.every((value) => value !== undefined)
      ? members.flatMap((value) => value!)
      : undefined;
  }

  /**
   * Whether a statement always leaves its block, so code after it runs only when it is skipped.
   */
  function exits(statement: ts.Statement): boolean {
    if (
      ts.isThrowStatement(statement) ||
      ts.isReturnStatement(statement) ||
      ts.isBreakStatement(statement) ||
      ts.isContinueStatement(statement)
    )
      return true;
    if (ts.isBlock(statement)) {
      const last = statement.statements.at(-1);
      return !!last && exits(last);
    }
    return (
      ts.isIfStatement(statement) &&
      !!statement.elseStatement &&
      exits(statement.thenStatement) &&
      exits(statement.elseStatement)
    );
  }

  /**
   * Whether two expressions read the same immutable reference: one binding and the same member names.
   */
  function sameReference(left: ts.Expression, right: ts.Expression): boolean {
    while (ts.isParenthesizedExpression(left) || ts.isNonNullExpression(left))
      left = left.expression;
    while (ts.isParenthesizedExpression(right) || ts.isNonNullExpression(right))
      right = right.expression;
    if (ts.isIdentifier(left) && ts.isIdentifier(right))
      return !!c.binding(left) && c.binding(left) === c.binding(right);
    if (left.kind === ts.SyntaxKind.ThisKeyword) return sameThis(left, right);
    return (
      ts.isPropertyAccessExpression(left) &&
      ts.isPropertyAccessExpression(right) &&
      left.name.text === right.name.text &&
      sameReference(left.expression, right.expression)
    );
  }

  /**
   * A null or undefined literal.
   */
  function nullish(value: ts.Expression): boolean {
    return (
      value.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(value) && value.text === "undefined")
    );
  }

  /**
   * Whether a condition is true whenever the referenced value is absent.
   */
  function absentTest(condition: ts.Expression, reference: ts.Expression): boolean {
    while (ts.isParenthesizedExpression(condition)) condition = condition.expression;
    if (
      ts.isPrefixUnaryExpression(condition) &&
      condition.operator === ts.SyntaxKind.ExclamationToken
    )
      return sameReference(condition.operand, reference);
    if (!ts.isBinaryExpression(condition)) return false;
    const operator = condition.operatorToken.kind;
    if (operator === ts.SyntaxKind.BarBarToken)
      return absentTest(condition.left, reference) || absentTest(condition.right, reference);
    if (
      operator === ts.SyntaxKind.EqualsEqualsToken ||
      operator === ts.SyntaxKind.EqualsEqualsEqualsToken
    )
      return (
        (sameReference(condition.left, reference) && nullish(condition.right)) ||
        (sameReference(condition.right, reference) && nullish(condition.left))
      );
    return false;
  }

  /**
   * Whether a condition is true only when the referenced value is present.
   */
  function presenceTest(condition: ts.Expression, reference: ts.Expression): boolean {
    while (ts.isParenthesizedExpression(condition)) condition = condition.expression;
    if (sameReference(condition, reference)) return true;
    if (!ts.isBinaryExpression(condition)) return false;
    const operator = condition.operatorToken.kind;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken)
      return presenceTest(condition.left, reference) || presenceTest(condition.right, reference);
    if (
      operator === ts.SyntaxKind.ExclamationEqualsToken ||
      operator === ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
      return (
        (sameReference(condition.left, reference) && nullish(condition.right)) ||
        (sameReference(condition.right, reference) && nullish(condition.left))
      );
    return false;
  }

  /**
   * The argument a call supplies to a parameter position, null when it supplies none, or
   * undefined when a spread of unknown length may supply it.
   */
  function argumentAt(
    call: ts.CallExpression | ts.NewExpression,
    index: number,
  ): ts.Expression | null | undefined {
    let position = 0;
    for (const argument of call.arguments ?? []) {
      if (!ts.isSpreadElement(argument)) {
        if (position === index) return argument;
        position++;
        continue;
      }
      const length = tupleLength(c.type(argument.expression));
      if (length === undefined || index < position + length) return;
      position += length;
    }
    return null;
  }

  /**
   * Whether the reference is known present where it is read: an enclosing truthiness guard, or an
   * earlier statement in an enclosing block that exits whenever the value is absent.
   */
  function guardedPresent(node: ts.Expression): boolean {
    let current: ts.Node = node;
    while (current.parent && !ts.isFunctionLike(current) && !ts.isSourceFile(current)) {
      const parent: ts.Node = current.parent;
      if (ts.isIfStatement(parent) && parent.thenStatement === current) {
        if (presenceTest(parent.expression, node)) return true;
      } else if (ts.isConditionalExpression(parent) && parent.whenTrue === current) {
        if (presenceTest(parent.condition, node)) return true;
      } else if (
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        parent.right === current
      ) {
        if (presenceTest(parent.left, node)) return true;
      } else if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
        const index = parent.statements.indexOf(current as ts.Statement);
        for (const statement of parent.statements.slice(0, Math.max(index, 0)))
          if (
            ts.isIfStatement(statement) &&
            !statement.elseStatement &&
            absentTest(statement.expression, node) &&
            exits(statement.thenStatement)
          )
            return true;
      }
      current = parent;
    }
    return false;
  }

  /**
   * Source factories retain nullish and implicit returns as values instead of losing guarded paths.
   */
  function outcomes(
    declaration: ts.FunctionLikeDeclaration | undefined,
    awaited: boolean,
  ): SourceValue[] | undefined {
    if (
      !declaration ||
      !(
        ts.isFunctionDeclaration(declaration) ||
        ts.isFunctionExpression(declaration) ||
        ts.isArrowFunction(declaration) ||
        ts.isMethodDeclaration(declaration)
      ) ||
      !declaration.body ||
      declaration.asteriskToken ||
      (!awaited && declaration.modifiers?.some((item) => item.kind === ts.SyntaxKind.AsyncKeyword))
    )
      return;
    const body = declaration.body;
    if (!ts.isBlock(body)) return [{ node: body }];
    const values: SourceValue[] = [];
    /**
     * Only supported terminating statements exclude a possible fallthrough return.
     */
    const terminates = (node: ts.Node | undefined): boolean =>
      !!node &&
      (ts.isReturnStatement(node) ||
        ts.isThrowStatement(node) ||
        (ts.isBlock(node) && terminates(node.statements.at(-1))) ||
        (ts.isSwitchStatement(node) && switchEnds(node, terminates)) ||
        (ts.isIfStatement(node) &&
          terminates(node.thenStatement) &&
          terminates(node.elseStatement)));
    /**
     * Nested callback returns belong to their own captured implementation.
     */
    const visit = (node: ts.Node) => {
      if (node !== body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
      if (ts.isReturnStatement(node))
        values.push(node.expression ? { node: node.expression } : { node, absent: true });
      ts.forEachChild(node, visit);
    };
    visit(body);
    if (!terminates(body)) values.push({ node: body, absent: true });
    return values.length ? values : undefined;
  }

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
    // Rules may know the values a library supplies to a callback, such as array iteration elements.
    const framework = frameworkValues(node, path);
    if (framework !== undefined) return framework;
    const owner = c.target(node.parent);
    const implementation = owner && functions.get(owner.id);
    const bound = implementation && boundCalls.get(implementation);
    // While a call's returns are resolved, its own arguments are the only supplied inputs.
    const calls = bound ? [bound] : owner && callers.get(owner.id);
    if (!implementation || !calls?.length || node.dotDotDotToken) return;
    const index = implementation.parameters.indexOf(node);
    const values = calls.map((call) => {
      const argument = argumentAt(call, index);
      if (argument === undefined) return;
      const supplied = argument ?? undefined;
      const type = supplied && c.type(supplied);
      const value =
        supplied && !(type && type.flags & ts.TypeFlags.Undefined) ? supplied : node.initializer;
      if (!value)
        return [{ node: supplied ?? node, absent: true, absentPath: path.length, origin: call }];
      const resolvedValues = resolve(value, path, seen);
      // An argument read under a guard that proves it present cannot supply its absence.
      const suppliedValues =
        resolvedValues && supplied && guardedPresent(supplied)
          ? resolvedValues.filter(
              (item) => !(item.absent && (item.absentPath ?? 0) === path.length),
            )
          : resolvedValues;
      const defaults = suppliedValues?.map((item) => {
        const values =
          item.absent &&
          !item.absentNull &&
          !item.absentFalsy &&
          (item.absentPath ?? 0) === path.length &&
          node.initializer
            ? resolve(node.initializer, path, seen)
            : [item];
        return values?.map((value) => ({ ...value, origin: item.origin ?? value.origin ?? call }));
      });
      return defaults && defaults.every((value) => value !== undefined)
        ? defaults.flatMap((value) => value!)
        : undefined;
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
    return [...pending, { node, absent: true, missing: true, absentPath: path.length - 1 }];
  }

  /**
   * Recover positional destructuring only when every step has a static key and no default or rest.
   */
  function bindingSource(
    binding: ts.BindingElement,
    path: readonly string[],
    seen: Set<string>,
  ): SourceValue[] | undefined {
    if (binding.initializer) return;
    const pattern = binding.parent;
    if (binding.dotDotDotToken) {
      // An object rest element keeps every member the pattern did not take out by name.
      if (!ts.isObjectBindingPattern(pattern) || !path.length) return;
      const taken = pattern.elements
        .filter((element) => element !== binding)
        .map((element) => name(element.propertyName ?? element.name));
      if (taken.some((item) => item === undefined || item === path[0])) return;
    }
    const key = binding.dotDotDotToken
      ? undefined
      : ts.isArrayBindingPattern(pattern)
        ? String(pattern.elements.indexOf(binding))
        : name(binding.propertyName ?? binding.name);
    if (key === undefined && !binding.dotDotDotToken) return;
    const parent = pattern.parent;
    const nested = key === undefined ? [...path] : [key, ...path];
    if (ts.isBindingElement(parent)) return bindingSource(parent, nested, seen);
    if (ts.isParameter(parent)) return parameter(parent, nested, seen);
    if (ts.isVariableDeclaration(parent) && immutable(parent) && parent.initializer)
      return resolve(parent.initializer, nested, seen);
  }

  /**
   * Native Promise.all preserves literal input positions after fulfillment.
   * Reject local implementations, captured method overrides, and arrays with unknown positions.
   */
  function fulfilledTupleElement(call: ts.CallExpression, key: string): ts.Expression | undefined {
    const expression = call.expression;
    if (
      !ts.isPropertyAccessExpression(expression) ||
      !ts.isIdentifier(expression.expression) ||
      expression.expression.text !== "Promise" ||
      expression.name.text !== "all" ||
      call.arguments.length !== 1 ||
      !/^(0|[1-9][0-9]*)$/.test(key) ||
      runtimeMemberWrites(expression)
    )
      return;
    const declaration = c.declaration(expression);
    if (
      !declaration ||
      !ts.isMethodSignature(declaration) ||
      !ts.isInterfaceDeclaration(declaration.parent) ||
      declaration.parent.name.text !== "PromiseConstructor"
    )
      return;
    const provider = c.declarationProvider(declaration);
    const promise = c.declaration(expression.expression);
    const constructorProvider = promise && c.declarationProvider(promise);
    if (
      !provider?.standard ||
      !provider.name.startsWith("lib.") ||
      !promise ||
      !ts.isVariableDeclaration(promise) ||
      !constructorProvider?.standard ||
      !constructorProvider.name.startsWith("lib.")
    )
      return;
    let array = call.arguments[0];
    while (
      ts.isParenthesizedExpression(array) ||
      ts.isAsExpression(array) ||
      ts.isSatisfiesExpression(array)
    )
      array = array.expression;
    if (!ts.isArrayLiteralExpression(array) || array.elements.some(ts.isSpreadElement)) return;
    const element = array.elements[Number(key)];
    return element && !ts.isOmittedExpression(element) ? element : undefined;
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
    let occurrence = occurrences.get(node);
    if (occurrence === undefined) {
      occurrence = `${c.source(node).path}:${node.getStart()}:${node.end}:${node.kind}`;
      occurrences.set(node, occurrence);
    }
    const memberKey = path.length ? JSON.stringify(path) : "";
    const binding = bindingContext.length ? `@${bindingContext.join("|")}` : "";
    const identity = `${occurrence}:${memberKey}${binding}`;
    const cacheKey = `${awaited ? `await:${memberKey}` : memberKey}${binding}`;
    occurrence += binding;
    if (cachedGeneration !== generation) {
      resolved = new WeakMap();
      cachedGeneration = generation;
    }
    let cache = resolved.get(node);
    if (cache?.has(cacheKey)) return cache.get(cacheKey);
    const previousDepth = resolving.get(occurrence);
    if (seen.has(identity) || (previousDepth !== undefined && path.length >= previousDepth)) {
      cycles.cut(frames.get(seen.has(identity) ? identity : occurrence) ?? 0);
      return;
    }
    resolving.set(occurrence, path.length);
    seen.add(identity);
    const frame = cycles.enter();
    const previousFrame = frames.get(occurrence);
    frames.set(identity, frame);
    frames.set(occurrence, frame);
    let result: SourceValue[] | undefined;
    try {
      result = resolveValue(node, path, seen, awaited);
      return result;
    } finally {
      seen.delete(identity);
      frames.delete(identity);
      if (previousFrame === undefined) frames.delete(occurrence);
      else frames.set(occurrence, previousFrame);
      if (previousDepth === undefined) resolving.delete(occurrence);
      else resolving.set(occurrence, previousDepth);
      if (cycles.leave(frame)) {
        if (!cache) resolved.set(node, (cache = new Map()));
        cache.set(cacheKey, result);
      }
    }
  }

  /**
   * Resolve one value while the occurrence is active on this traversal's stack.
   */
  function resolveValue(
    node: ts.Node,
    path: readonly string[],
    visited: Set<string>,
    awaited: boolean,
  ): SourceValue[] | undefined {
    const framework = frameworkValues(node, path);
    if (framework !== undefined) return framework;
    const resolvedMember =
      path.length && !runtimeMemberWrites(node, path) ? c.memberTarget(node, path) : undefined;
    if (resolvedMember) return [{ node, target: resolvedMember, type: c.memberType(node, path) }];
    const type = c.type(node);
    if (type && type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null))
      return [
        {
          node,
          absent: true,
          absentNull: node.kind === ts.SyntaxKind.NullKeyword || !!(type.flags & ts.TypeFlags.Null),
          absentPath: path.length,
        },
      ];
    if (!path.length) {
      const target = !memberAlternatives(node)
        ? (c.target(node) ?? c.libraryTarget(node))
        : runtimeMemberWrites(node)
          ? undefined
          : c.libraryTarget(node);
      if (target) return [{ node, target, type: c.type(node) }];
    }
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
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      const left = c.type(node.left);
      const boolean =
        left &&
        (left.isUnion() ? left.types : [left]).every(
          (type) => !!(type.flags & ts.TypeFlags.BooleanLike),
        );
      if (boolean) {
        const values = resolve(node.right, path, visited, awaited);
        return (
          values && [
            ...values,
            { node: node.left, absent: true, absentFalsy: true, absentPath: path.length },
          ]
        );
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      // An absent left operand falls through to the right operand.
      const left = resolve(node.left, path, visited, awaited);
      const right = left && resolve(node.right, path, visited, awaited);
      return left && right
        ? [
            ...left.filter((value) => !(value.absent && (value.absentPath ?? 0) === path.length)),
            ...right,
          ]
        : undefined;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const values = resolve(node.expression, [node.name.text, ...path], visited);
      const target = !path.length && !memberWrites(node) && c.target(node);
      if (values ?? target) return values ?? [{ node, target: target as GraphNode }];
      // A static name can select a member whose computed key evaluates to it; static members that
      // ordinary resolution rejected, such as ones replaced by captured writes, stay unresolved.
      const computed = memberWrites(node)
        ? []
        : evaluator.members(node.expression, node.name, new Map(), true);
      const resolved = computed.map((value) => resolve(value, path, visited, awaited));
      return computed.length && resolved.every((value) => value !== undefined)
        ? resolved.flatMap((value) => value!)
        : undefined;
    }
    if (ts.isElementAccessExpression(node)) {
      // Static evaluation marks unknown template parts as `{param}`; such a key is not exact.
      const key = node.argumentExpression && c.value(node.argumentExpression);
      if (key !== undefined && !key.includes("{param}"))
        return resolve(node.expression, [key, ...path], visited);
      // A key typed as a few string literals selects each corresponding member.
      const keyType = node.argumentExpression && c.type(node.argumentExpression);
      const literals = keyType && (keyType.isUnion() ? keyType.types : [keyType]);
      if (
        literals?.length &&
        literals.length <= 8 &&
        literals.every((type) => type.isStringLiteral() || type.isNumberLiteral())
      ) {
        const selected = literals.map((type) =>
          resolve(
            node.expression,
            [String((type as ts.StringLiteralType | ts.NumberLiteralType).value), ...path],
            visited,
            awaited,
          ),
        );
        if (selected.every((value) => value !== undefined))
          return selected.flatMap((value) => value!);
      }
      // A computed key derived from the same inputs as a computed member selects that member.
      const values =
        node.argumentExpression && !memberWrites(node)
          ? evaluator.members(node.expression, node.argumentExpression)
          : [];
      const resolved = values.map((value) => resolve(value, path, visited, awaited));
      return values.length && resolved.every((value) => value !== undefined)
        ? resolved.flatMap((value) => value!)
        : undefined;
    }
    if (ts.isObjectLiteralExpression(node))
      return path.length ? member(node, path, visited) : [{ node }];
    // A literal position selects its element when no spread or hole comes before it, as when
    // `const [value, setValue] = useCustom()` reads the array a source hook returns.
    if (ts.isArrayLiteralExpression(node)) {
      if (!path.length) return [{ node }];
      if (!/^(0|[1-9][0-9]*)$/.test(path[0])) return;
      const index = Number(path[0]);
      if (node.elements.slice(0, index + 1).some(ts.isSpreadElement)) return;
      const element = node.elements[index];
      // A hole or a position past the end reads undefined.
      if (!element || ts.isOmittedExpression(element))
        return [
          { node: element ?? node, absent: true, missing: true, absentPath: path.length - 1 },
        ];
      return resolve(element, path.slice(1), visited, awaited);
    }
    const binding = c.binding(node);
    if (binding && ts.isVariableDeclaration(binding) && immutable(binding) && binding.initializer) {
      const root = mutations.receiver(node);
      const assigned =
        root?.binding === binding && !root.path.length ? mutations.at(node, path) : [];
      const narrowedValues = narrowed(node, binding.initializer, path, visited, awaited);
      // An exiting `if (!value)` guard before this reference excludes the value's own absence.
      const initial =
        narrowedValues && ts.isIdentifier(node) && guardedPresent(node)
          ? narrowedValues.filter(
              (value) => !(value.absent && (value.absentPath ?? 0) === path.length),
            )
          : narrowedValues;
      // One unknown producer makes the whole result unknown. Avoid exploring sibling cycles.
      if (!initial || !assigned.length) return initial;
      const values = [...initial];
      for (const write of assigned) {
        const later = write.value && resolve(write.value, write.path, visited, awaited);
        if (!later) return;
        for (const value of later) values.push(value);
      }
      return values;
    }
    if (binding && ts.isParameter(binding)) return parameter(binding, path, visited);
    // Destructuring reads every pattern level, so a value missing above the binding throws first.
    if (binding && ts.isBindingElement(binding) && !binding.initializer)
      return bindingSource(binding, path, visited)?.filter(
        (value) => !value.absent || (value.absentPath ?? 0) <= path.length,
      );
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
      if (awaited && path.length) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const exported = c.moduleExport(node, path[0]);
          if (exported && path.length === 1) return [{ node, target: exported }];
          const value = c.moduleExportValue(node, path[0]);
          return value && resolve(value, path.slice(1), visited);
        }
        const element = fulfilledTupleElement(node, path[0]);
        if (element) return resolve(element, path.slice(1), visited, true);
      }
      const direct = c.target(node.expression);
      const callees = direct
        ? [{ node: node.expression, target: direct }]
        : resolve(node.expression, [], visited);
      const possible = callees?.some((value) => value.absent)
        ? callees.filter((value) => value.absent).every((value) => guarded(node, value.absentPath))
          ? callees.filter((value) => !value.absent)
          : undefined
        : callees;
      if (
        path.length &&
        possible?.length &&
        possible.every((value) => value.target?.runtime === "library")
      ) {
        const members = possible.map((value) => {
          const signatures = (value.type ?? c.type(value.node))?.getCallSignatures();
          const returned = signatures?.map((signature) => signature.getReturnType());
          if (!returned?.length || !returned.every((type) => type === returned[0])) return;
          const target = c.memberTarget(value.node, path, returned[0], value.target);
          return target
            ? { ...value, target, type: c.memberType(value.node, path, returned[0]) }
            : undefined;
        });
        if (members.every((value) => value !== undefined)) return members.map((value) => value!);
      }
      if (
        possible?.length &&
        possible.every(
          (value) =>
            !value.absent && functions.has((value.target ?? c.target(value.node))?.id ?? ""),
        )
      ) {
        const values = possible.map((value) => {
          const implementation = functions.get((value.target ?? c.target(value.node))!.id)!;
          const release = bindCall(implementation, node);
          try {
            const returned = outcomes(implementation, awaited);
            const results = returned?.map((value) =>
              value.absent
                ? [{ ...value, absentPath: path.length }]
                : resolve(value.node, path, visited, awaited),
            );
            return results?.length && results.every((value) => value !== undefined)
              ? results.flatMap((value) => value!)
              : undefined;
          } finally {
            release();
          }
        });
        if (values.every((value) => value !== undefined)) return values.flatMap((value) => value!);
      }
    }
    if (!path.length) return [{ node }];
  }

  /**
   * Direct truthiness checks prevent a known omitted callback from being invoked.
   */
  function guarded(call: ts.CallExpression, depth = 0): boolean {
    if (call.questionDotToken && depth === 0) return true;
    /**
     * Compare receiver bindings rather than the spelling of interface member names.
     */
    const same = (left: ts.Node, right: ts.Node): boolean => {
      if (ts.isParenthesizedExpression(left)) return same(left.expression, right);
      if (ts.isIdentifier(left) && ts.isIdentifier(right))
        return !!c.binding(left) && c.binding(left) === c.binding(right);
      if (left.kind === ts.SyntaxKind.ThisKeyword) return sameThis(left, right);
      return (
        ts.isPropertyAccessExpression(left) &&
        ts.isPropertyAccessExpression(right) &&
        left.name.text === right.name.text &&
        same(left.expression, right.expression)
      );
    };
    /**
     * A method receiver must exist before its callable member can be reached.
     */
    const receivers: ts.Node[] = [call.expression];
    let receiver: ts.Node = call.expression;
    while (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver)) {
      if (receiver.questionDotToken && receivers.length === depth) return true;
      receiver = receiver.expression;
      receivers.push(receiver);
    }
    const checked = receivers[depth];
    const binding = checked && ts.isIdentifier(checked) ? c.binding(checked) : undefined;
    const capturedConstant = !!binding && ts.isVariableDeclaration(binding) && immutable(binding);
    /**
     * False OR conditions and true AND conditions preserve each established truthiness check.
     */
    const present = (condition: ts.Node, truthy: boolean): boolean => {
      if (ts.isParenthesizedExpression(condition)) return present(condition.expression, truthy);
      if (
        ts.isPrefixUnaryExpression(condition) &&
        condition.operator === ts.SyntaxKind.ExclamationToken
      )
        return present(condition.operand, !truthy);
      if (truthy && receivers[depth] && same(condition, receivers[depth])) return true;
      return (
        ts.isBinaryExpression(condition) &&
        ((truthy && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) ||
          (!truthy && condition.operatorToken.kind === ts.SyntaxKind.BarBarToken)) &&
        (present(condition.left, truthy) || present(condition.right, truthy))
      );
    };
    let child: ts.Node = call;
    for (let parent = child.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isFunctionLike(parent)) {
        if (!capturedConstant || (!ts.isArrowFunction(parent) && !ts.isFunctionExpression(parent)))
          break;
        continue;
      }
      if (
        ts.isIfStatement(parent) &&
        parent.thenStatement === child &&
        present(parent.expression, true)
      )
        return true;
      if (
        ts.isBinaryExpression(parent) &&
        parent.right === child &&
        ((parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          present(parent.left, true)) ||
          (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken && present(parent.left, false)))
      )
        return true;
      if (
        ts.isConditionalExpression(parent) &&
        ((parent.whenTrue === child && present(parent.condition, true)) ||
          (parent.whenFalse === child && present(parent.condition, false)))
      )
        return true;
    }
    return false;
  }

  /**
   * Known source and library callable values retain application caller contexts.
   */
  function connect(call: ts.CallExpression, runtimeMethodOnly = false): boolean {
    const values = resolve(call.expression);
    if (values?.some((value) => value.absent && !guarded(call, value.absentPath))) return false;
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
    if (
      runtimeMethodOnly &&
      targets.some(
        (value) =>
          value.target?.runtime !== "library" ||
          String(
            value.target.properties?.declarationPackage ?? value.target.properties?.libraryModule,
          ).startsWith("lib."),
      )
    )
      return false;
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
        const target = !memberWrites(node.expression) ? c.target(node.expression) : undefined;
        if (target && memberAlternatives(node.expression)) indirect.push(node);
        if (!target) {
          indirect.push(node);
          return;
        }
        const calls = callers.get(target.id) ?? [];
        calls.push(node);
        callers.set(target.id, calls);
        generation++;
      }
    });
  return {
    resolve,
    /**
     * Library resolution can reenter this solver and must avoid caching partial results.
     */
    resolving: () => resolving.size > 0,
    /**
     * Callers discovered so far; results computed under an older generation are stale.
     */
    generation: () => generation,
    connect,
    memberAlternatives,
    memberWrites,
    stableConstantMember: mutations.stableConstantMember,
    /**
     * Expose only possible assignments and leave compound or nested changes opaque.
     */
    writes(node: ts.Node, path: readonly string[] = []) {
      return mutations.at(node, path).map((write) => (write.path.length ? undefined : write.value));
    },
    runtimeMemberWrites,
    /**
     * Runtime contracts must account for source invocations of the same callback body.
     */
    callSites(node: ts.Node) {
      const target = c.target(node);
      return target ? (callers.get(target.id) ?? []) : [];
    },
    /**
     * Literal module exports and source function values can expose additional captured callers.
     */
    prepare() {
      let changed = true;
      while (changed) {
        changed = false;
        for (const call of indirect) {
          if (c.dependency(call.expression)) {
            const supplied = frameworkValues(call.expression, []);
            if (
              !supplied?.length ||
              !supplied.every(
                (value) =>
                  !value.absent && functions.has((value.target ?? c.target(value.node))?.id ?? ""),
              )
            )
              continue;
          }
          const values = resolve(call.expression);
          if (
            values?.some(
              (value) =>
                value.absent && (!ts.isCallExpression(call) || !guarded(call, value.absentPath)),
            )
          )
            continue;
          // A call choosing between a library function and a source fallback still calls the
          // fallback whenever it is chosen.
          const targets = values
            ?.filter((value) => !value.absent)
            .map((value) => value.target ?? c.target(value.node))
            .filter((target) => !!target && functions.has(target.id));
          if (!targets?.length) continue;
          for (const target of targets) {
            if (!target) continue;
            const calls = callers.get(target.id) ?? [];
            if (calls.includes(call)) continue;
            calls.push(call);
            callers.set(target.id, calls);
            generation++;
            changed = true;
          }
        }
      }
    },
  };
}
