import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, expressionLabel, type TypeScriptContext } from "@flower-code-analysis/typescript";

/**
 * A callable retains the captured JSX caller that supplied it through component forwarding.
 */
export interface ReactTarget {
  /**
   * Source implementation, runtime callable, or explicit absent-value reference.
   */
  target: GraphNode;

  /**
   * Outermost captured JSX usage or source call supplying the callback value.
   */
  origin?: ts.JsxOpeningElement | ts.JsxSelfClosingElement | ts.CallExpression | ts.NewExpression;

  /**
   * A missing spread property permits an earlier assignment to supply the value.
   */
  missing?: boolean;
}

/**
 * Find the component owning a this.props access without crossing a nested function's own this.
 */
export function classPropsOwner(node: ts.Node): ts.ClassLikeDeclaration | undefined {
  if (
    !ts.isPropertyAccessExpression(node) ||
    node.name.text !== "props" ||
    node.expression.kind !== ts.SyntaxKind.ThisKeyword
  )
    return;
  return instanceOwner(node);
}

/**
 * A statement that always leaves its block.
 */
function exits(statement: ts.Statement): boolean {
  if (
    ts.isReturnStatement(statement) ||
    ts.isThrowStatement(statement) ||
    ts.isBreakStatement(statement) ||
    ts.isContinueStatement(statement)
  )
    return true;
  const last = ts.isBlock(statement) ? statement.statements.at(-1) : undefined;
  return !!last && exits(last);
}

/**
 * Whether a class component's defaultProps may supply a prop: a static object literal names its
 * keys, while any other form may supply every prop.
 */
export function classDefault(
  component: ts.ClassLikeDeclaration,
  name: string | undefined,
): boolean {
  const member = component.members.find(
    (item) => item.name && ts.isIdentifier(item.name) && item.name.text === "defaultProps",
  );
  if (!member) return false;
  const value = ts.isPropertyDeclaration(member) ? member.initializer : undefined;
  if (name === undefined || !value || !ts.isObjectLiteralExpression(value)) return true;
  return value.properties.some(
    (property) =>
      !property.name ||
      !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ||
      property.name.text === name,
  );
}

/**
 * The declaration a destructured binding reads, with the member path through nested patterns
 * such as `const { props: { onSave } } = this`.
 */
export function bindingSource(binding: ts.BindingElement):
  | {
      /**
       * Variable or parameter whose value the outermost pattern destructures.
       */
      container: ts.VariableDeclaration | ts.ParameterDeclaration;

      /**
       * Static member names from the container's value to the binding.
       */
      path: string[];
    }
  | undefined {
  const path: string[] = [];
  let element: ts.Node = binding;
  while (ts.isBindingElement(element)) {
    if (element.dotDotDotToken || !ts.isObjectBindingPattern(element.parent)) return;
    const key = element.propertyName ?? element.name;
    const text =
      ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)
        ? key.text
        : ts.isComputedPropertyName(key) && ts.isStringLiteralLike(key.expression)
          ? key.expression.text
          : undefined;
    if (text === undefined) return;
    path.unshift(text);
    element = element.parent.parent;
  }
  return ts.isVariableDeclaration(element) || ts.isParameter(element)
    ? { container: element, path }
    : undefined;
}

/**
 * The class whose instance `this` denotes at a node, without crossing a nested function's own this.
 */
export function instanceOwner(node: ts.Node): ts.ClassLikeDeclaration | undefined {
  for (let owner: ts.Node | undefined = node.parent; owner; owner = owner.parent) {
    if (ts.isClassLike(owner)) return owner;
    if (
      ts.isFunctionLike(owner) &&
      !ts.isArrowFunction(owner) &&
      (!ts.isClassLike(owner.parent) ||
        (ts.canHaveModifiers(owner) &&
          ts.getModifiers(owner)?.some((item) => item.kind === ts.SyntaxKind.StaticKeyword)))
    )
      return;
  }
}

/**
 * A class component uses its render method, or another captured instance method, as a stable scope anchor.
 */
export function classComponentTarget(
  c: TypeScriptContext,
  declaration: ts.Node | undefined,
): GraphNode | undefined {
  if (!declaration || !ts.isClassLike(declaration)) return;
  const methods = declaration.members.filter(
    (member): member is ts.MethodDeclaration =>
      ts.isMethodDeclaration(member) &&
      member.body !== undefined &&
      !member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword),
  );
  const render = methods.find(
    (member) => ts.isIdentifier(member.name) && member.name.text === "render",
  );
  return (render && c.target(render)) ?? methods.map((member) => c.target(member)).find(Boolean);
}

/**
 * Files that import React or hold JSX, where supplied values are component props.
 */
const reactFiles = new WeakMap<ts.SourceFile, boolean>();

/**
 * Evidence for a value supplied through a parameter: React prop evidence in React code, and a
 * framework-neutral name elsewhere, such as in server middleware.
 */
function inputEvidence(node: ts.Node, evidence: string): string {
  const file = node.getSourceFile();
  let react = reactFiles.get(file);
  if (react === undefined) {
    react =
      /\.[cm]?[jt]sx$/.test(file.fileName) ||
      file.statements.some(
        (statement) =>
          ts.isImportDeclaration(statement) &&
          ts.isStringLiteral(statement.moduleSpecifier) &&
          /^react(-dom|-native)?(\/|$)/.test(statement.moduleSpecifier.text),
      );
    reactFiles.set(file, react);
  }
  if (react) return evidence;
  return evidence === "react-callback-input"
    ? "source-callback-input"
    : evidence.replace(/^react-prop-/, "source-input-");
}

/**
 * Match callback props to captured component usages, retaining uncertainty for opaque overrides.
 */
export function reactProps(
  c: TypeScriptContext,
  component: (node: ts.Node) => GraphNode[] | undefined,
  returned: (
    node: ts.Node,
    resolve: (node: ts.Node) => ReactTarget[] | undefined,
  ) => ReactTarget[] | undefined,
  memoized: (node: ts.Node) => readonly ts.Node[] | undefined,
  forwardRefs: ReadonlySet<string>,
  injectedProps: (node: ts.Node, path: readonly string[]) => ReactTarget[] | undefined,
) {
  const uses = new Map<
    string,
    (ts.JsxOpeningElement | ts.JsxSelfClosingElement | ts.CallExpression)[]
  >();
  const implementations = new Map<string, ts.SignatureDeclaration>();
  const classComponents = new Map<string, ts.ClassLikeDeclaration>();
  const resolvedProps = new Map<string, ReactTarget[]>();

  /**
   * Accept immutable aliases without following reassigned local function values.
   */
  const immutable = (node: ts.VariableDeclaration) =>
    ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.Const);

  /**
   * Static property identities do not evaluate computed expressions or call target code.
   */
  const name = (node: ts.PropertyName | ts.BindingName) =>
    ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)
      ? node.text
      : ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)
        ? node.expression.text
        : undefined;

  /**
   * The member names a computed key can select, when the compiler proves each is a literal.
   */
  const literalKeys = (node: ts.Expression): string[] | undefined => {
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [node.text];
    const type = c.type(node);
    const members = type?.isUnion() ? type.types : type ? [type] : [];
    const keys = members.map((member) =>
      member.isStringLiteral() || member.isNumberLiteral() ? String(member.value) : undefined,
    );
    return keys.length && keys.every((key) => key !== undefined) ? (keys as string[]) : undefined;
  };

  /**
   * Omitted values are references, not invented callback implementations or executed operations.
   */
  function absent(node: ts.Node, path: readonly string[] = [], missing = false): ReactTarget {
    const location = c.location(node);
    return {
      missing,
      target: c.addNode("function", `${path.join(".") || "optional value"} omitted`, node, {
        id: `react-absent:${location.file}:${location.line}:${location.column}:${JSON.stringify(path)}`,
        properties: {
          display: "detail",
          sourceRole: "reference",
          valueAbsent: true,
          valueUndefined: node.kind !== ts.SyntaxKind.NullKeyword,
          implementationCaptured: false,
        },
      }),
    };
  }

  /**
   * An explicit outer property replaces earlier objects, even when a nested member is absent.
   * Parameter defaults apply to undefined values, never to explicit null values.
   */
  function field(
    node: ts.Node,
    tail: readonly string[],
    seen: Set<string>,
    fallback?: ts.Node,
  ): ReactTarget[] | undefined {
    const identity = `field:${c.location(node).file}:${node.getStart()}:${node.end}:${node.kind}:${JSON.stringify(tail)}`;
    if (seen.has(identity)) return;
    const visited = new Set([...seen, identity]);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return field(node.expression, tail, visited, fallback);
    if (ts.isConditionalExpression(node)) {
      const yes = field(node.whenTrue, tail, visited, fallback);
      const no = field(node.whenFalse, tail, visited, fallback);
      return yes && no ? [...yes, ...no] : undefined;
    }
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    )
      return field(declaration.initializer, tail, visited, fallback);
    const type = c.type(node);
    if (fallback && type && type.flags & ts.TypeFlags.Undefined)
      return field(fallback, tail, visited);
    if (!tail.length) return targets(node, visited);
    const values = object(node, tail, visited);
    return values === null
      ? [absent(node, tail)]
      : values?.map((value) => ({ ...value, missing: false }));
  }

  /**
   * Ordinary SDK method calls belong to the language analyzer, not prop invocation modeling.
   */
  function inputValue(node: ts.Node, seen = new Set<ts.Node>()): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    const classOwner = classPropsOwner(node);
    if (classOwner) {
      const target = classComponentTarget(c, classOwner);
      return !!target && uses.has(target.id);
    }
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    )
      return inputValue(node.expression, seen);
    // `prop ?? fallback` still calls the supplied prop whenever a caller passes one.
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    )
      return inputValue(node.left, seen);
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    )
      return inputValue(declaration.initializer, seen);
    const source = declaration && ts.isBindingElement(declaration) && bindingSource(declaration);
    const container = source ? source.container : declaration;
    if (
      container &&
      ts.isVariableDeclaration(container) &&
      immutable(container) &&
      container.initializer
    ) {
      // const { props: { onSave } } = this
      const owner =
        container.initializer.kind === ts.SyntaxKind.ThisKeyword &&
        source &&
        source.path[0] === "props" &&
        instanceOwner(container.initializer);
      if (owner) {
        const target = classComponentTarget(c, owner);
        return !!target && uses.has(target.id);
      }
      return inputValue(container.initializer, seen);
    }
    if (container && ts.isParameter(container)) {
      const owner = c.target(container.parent);
      return (
        !!owner &&
        uses.has(owner.id) &&
        !!implementations.get(owner.id)?.parameters.includes(container)
      );
    }
    return false;
  }

  /**
   * Follow a component's captured callers; every possible usage must supply a known callback.
   */
  function prop(
    id: string,
    path: readonly string[],
    seen: Set<string>,
    index = 0,
  ): ReactTarget[] | undefined {
    const [key, ...tail] = path;
    const identity = `${id}:${index}:${JSON.stringify(path)}`;
    const cached = resolvedProps.get(identity);
    if (cached) return cached;
    if (seen.has(identity)) return;
    const visited = new Set([...seen, identity]);
    const callers = uses.get(id);
    if (!callers?.length) return;
    const parameter = implementations.get(id)?.parameters[index];
    const component = classComponents.get(id);
    const classDefaults = !!component && classDefault(component, key);
    const fallback =
      parameter && ts.isObjectBindingPattern(parameter.name)
        ? parameter.name.elements.find(
            (item) => !item.dotDotDotToken && name(item.propertyName ?? item.name) === key,
          )?.initializer
        : path.length
          ? undefined
          : parameter?.initializer;
    const results = callers.map((caller) => {
      /**
       * Forwarded values keep their supplying caller rather than merging component instances.
       */
      const bind = (values: ReactTarget[] | undefined) =>
        values?.map((value) => ({ ...value, origin: value.origin ?? caller }));
      const pending: ReactTarget[] = [];
      if (ts.isCallExpression(caller)) {
        if (caller.arguments.some(ts.isSpreadElement)) return;
        const argument = caller.arguments[index];
        if (!path.length)
          return argument
            ? bind(field(argument, [], visited, fallback))
            : fallback
              ? bind(field(fallback, [], visited))
              : bind([absent(caller)]);
        const values = argument ? object(argument, path, visited) : null;
        if (values === undefined) return;
        if (values === null)
          return fallback ? bind(field(fallback, tail, visited)) : bind([absent(caller, path)]);
        return bind(values.map((value) => ({ ...value, missing: false })));
      }
      if (index !== 0 || !path.length) return;
      if (key === "children" && ts.isJsxOpeningElement(caller) && ts.isJsxElement(caller.parent)) {
        // Element children replace a `children` attribute; one expression child is the value itself.
        const body = caller.parent.children.filter(
          (child) => !ts.isJsxText(child) || !child.containsOnlyTriviaWhiteSpaces,
        );
        if (body.length) {
          const [only] = body;
          if (body.length > 1 || !ts.isJsxExpression(only) || !only.expression) return;
          return bind(field(only.expression, tail, visited, fallback));
        }
      }
      for (const attribute of [...caller.attributes.properties].reverse()) {
        if (ts.isJsxAttribute(attribute) && attribute.name.getText() === key) {
          const value = attribute.initializer;
          if (!value || !ts.isJsxExpression(value) || !value.expression) return;
          const resolved = field(value.expression, tail, visited, fallback);
          return resolved && bind([...pending, ...resolved]);
        }
        if (ts.isJsxSpreadAttribute(attribute)) {
          const result = object(attribute.expression, path, visited);
          if (result === undefined) return;
          if (result === null) continue;
          for (const value of result.filter((value) => !value.missing)) {
            if (fallback && !tail.length && value.target.properties?.valueUndefined === true) {
              const defaults = field(fallback, tail, visited);
              if (!defaults) return;
              pending.push(...defaults);
            } else pending.push(value);
          }
          if (!result.some((value) => value.missing)) return bind(pending);
        }
      }
      const remaining = fallback ? field(fallback, tail, visited) : [absent(caller, path)];
      if (classDefaults && !fallback) return;
      return remaining && bind([...pending, ...remaining]);
    });
    if (results.some((result) => result === undefined)) return;
    const resolved = [
      ...new Map(
        results
          .flatMap((result) => result!)
          .map((value) => [
            `${value.target.id}:${value.origin && c.location(value.origin).file}:${value.origin?.getStart()}`,
            value,
          ]),
      ).values(),
    ];
    resolvedProps.set(identity, resolved);
    return resolved;
  }

  /**
   * Recover object members in assignment order, including props forwarded by a source component.
   * Null means absent; undefined means an override could supply an unknown value.
   */
  function object(
    node: ts.Node,
    path: readonly string[],
    seen: Set<string>,
  ): ReactTarget[] | null | undefined {
    const [key, ...tail] = path;
    // A wrapper such as `{ … } as const` starts where its operand starts, so the span and kind identify it.
    const identity = `object:${c.location(node).file}:${node.getStart()}:${node.end}:${node.kind}:${JSON.stringify(path)}`;
    if (seen.has(identity)) return;
    const visited = new Set([...seen, identity]);
    const supplied = injectedProps(node, path);
    if (supplied) return supplied;
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return object(node.expression, path, visited);
    if (ts.isConditionalExpression(node)) {
      const yes = object(node.whenTrue, path, visited),
        no = object(node.whenFalse, path, visited);
      if (yes === null && no === null) return null;
      if (yes === null && no) return [...no, absent(node.whenTrue, path, true)];
      if (no === null && yes) return [...yes, absent(node.whenFalse, path, true)];
      return yes && no ? [...yes, ...no] : undefined;
    }
    // `flag && { … }` supplies no members when the flag is falsy.
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      const right = object(node.right, path, visited);
      if (right === null) return null;
      return right && [...right, absent(node.left, path, true)];
    }
    const classOwner = classPropsOwner(node);
    if (classOwner) {
      const target = classComponentTarget(c, classOwner);
      return target ? prop(target.id, path, visited) : undefined;
    }
    const instance =
      node.kind === ts.SyntaxKind.ThisKeyword && key === "props" && instanceOwner(node);
    if (instance) {
      const target = classComponentTarget(c, instance);
      return target ? prop(target.id, tail, visited) : undefined;
    }
    if (ts.isPropertyAccessExpression(node))
      return object(node.expression, [node.name.text, ...path], visited);
    if (ts.isObjectLiteralExpression(node)) {
      const pending: ReactTarget[] = [];
      for (const property of [...node.properties].reverse()) {
        if (ts.isSpreadAssignment(property)) {
          const result = object(property.expression, path, visited);
          if (result === undefined) return;
          if (result === null) continue;
          pending.push(...result.filter((value) => !value.missing));
          if (!result.some((value) => value.missing)) return pending;
        } else {
          const propertyName = name(property.name);
          if (propertyName === undefined) return;
          if (propertyName !== key) continue;
          const value = ts.isPropertyAssignment(property)
            ? property.initializer
            : ts.isShorthandPropertyAssignment(property)
              ? property.name
              : property;
          const resolved = field(value, tail, visited);
          return resolved && [...pending, ...resolved];
        }
      }
      return pending.length ? [...pending, absent(node, path, true)] : null;
    }
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    )
      return object(declaration.initializer, path, visited);
    if (declaration && ts.isParameter(declaration)) {
      const owner = c.target(declaration.parent);
      const index = owner
        ? implementations.get(owner.id)?.parameters.indexOf(declaration)
        : undefined;
      if (owner && index !== undefined && index >= 0) return prop(owner.id, path, visited, index);
    }
    if (
      declaration &&
      ts.isBindingElement(declaration) &&
      !declaration.dotDotDotToken &&
      ts.isObjectBindingPattern(declaration.parent)
    ) {
      const source = bindingSource(declaration);
      if (!source) return;
      const { container, path: members } = source;
      if (ts.isParameter(container)) {
        const owner = c.target(container.parent);
        const index = owner
          ? implementations.get(owner.id)?.parameters.indexOf(container)
          : undefined;
        if (owner && index !== undefined && index >= 0)
          return prop(owner.id, [...members, ...path], visited, index);
      } else if (immutable(container) && container.initializer)
        return object(container.initializer, [...members, ...path], visited);
    }
    if (
      declaration &&
      ts.isBindingElement(declaration) &&
      declaration.dotDotDotToken &&
      ts.isObjectBindingPattern(declaration.parent) &&
      ts.isParameter(declaration.parent.parent)
    ) {
      if (
        declaration.parent.elements.some(
          (item) => !item.dotDotDotToken && name(item.propertyName ?? item.name) === key,
        )
      )
        return null;
      const owner = c.target(declaration.parent.parent.parent);
      if (owner) return prop(owner.id, path, visited);
    }
    const wrapped = memoized(node);
    if (wrapped?.length) {
      const results = wrapped.map((value) => object(value, path, visited));
      if (results.every((value) => value === null)) return null;
      return results.every((value) => value !== null && value !== undefined)
        ? results.flatMap((value) => value!)
        : undefined;
    }
    const values = c.values(node, path);
    if (values?.length === 0) return null;
    if (values?.length && values.every((value) => value.missing)) return null;
    if (values?.length) {
      const results = values.map((value) =>
        (value.absent
          ? [{ ...absent(value.node, path), missing: value.missing }]
          : value.target
            ? [{ target: value.target }]
            : targets(value.node, visited)
        )?.map((target) => ({
          ...target,
          origin: target.origin ?? value.origin,
        })),
      );
      if (results.every((value) => value !== undefined)) return results.flatMap((value) => value!);
    }
    const sources = c.values(node);
    if (sources?.length && sources.every((value) => value.node !== node)) {
      const results = sources.map((value) => object(value.node, path, visited));
      if (results.every((value) => value === null)) return null;
      return results.every((value) => value !== null && value !== undefined)
        ? results.flatMap((value) => value!)
        : undefined;
    }
  }

  /**
   * Resolve source functions, supported React callable returns, and callback forwarding chains.
   */
  function targets(node: ts.Node, seen: Set<string>): ReactTarget[] | undefined {
    // An operand can start where its enclosing expression starts, so the span and kind identify it.
    const identity = `value:${c.location(node).file}:${node.getStart()}:${node.end}:${node.kind}`;
    if (seen.has(identity)) return;
    const visited = new Set([...seen, identity]);
    const type = c.type(node);
    if (type && type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) return [absent(node)];
    if (ts.isConditionalExpression(node)) {
      const yes = targets(node.whenTrue, visited),
        no = targets(node.whenFalse, visited);
      return yes && no ? [...yes, ...no] : undefined;
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      // A fallback runs only when the left operand may be omitted; callables themselves are truthy.
      const left = targets(node.left, visited);
      if (!left) return;
      const present = left.filter((item) => !item.target.properties?.valueAbsent);
      if (present.length === left.length) return left;
      const right = targets(node.right, visited);
      return right && [...present, ...right];
    }
    const target = c.target(node);
    if (target) return [{ target }];
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return targets(node.expression, visited);
    const hook = returned(node, (value) => targets(value, visited));
    if (hook) return hook;
    const library = c.libraryTarget(node);
    if (library) return [{ target: library }];
    if (ts.isPropertyAccessExpression(node))
      return object(node.expression, [node.name.text], visited) ?? undefined;
    if (ts.isElementAccessExpression(node)) {
      // A key whose type is a union of literals selects one of those members.
      const keys = literalKeys(node.argumentExpression);
      const found = keys?.map((key) => object(node.expression, [key], visited));
      return found?.every((item) => item) ? found.flatMap((item) => item ?? []) : undefined;
    }
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    )
      return targets(declaration.initializer, visited);
    if (declaration && ts.isParameter(declaration)) {
      const owner = c.target(declaration.parent);
      if (
        owner &&
        forwardRefs.has(owner.id) &&
        implementations.get(owner.id)?.parameters[1] === declaration
      )
        return prop(owner.id, ["ref"], visited);
      const index = owner
        ? implementations.get(owner.id)?.parameters.indexOf(declaration)
        : undefined;
      if (owner && index !== undefined && index >= 0) return prop(owner.id, [], visited, index);
    }
    if (
      declaration &&
      ts.isBindingElement(declaration) &&
      !declaration.dotDotDotToken &&
      ts.isObjectBindingPattern(declaration.parent)
    ) {
      const source = bindingSource(declaration);
      if (!source) return;
      const { container, path } = source;
      if (ts.isParameter(container)) {
        const owner = c.target(container.parent);
        const index = owner
          ? implementations.get(owner.id)?.parameters.indexOf(container)
          : undefined;
        if (owner && index !== undefined && index >= 0) return prop(owner.id, path, visited, index);
      } else if (immutable(container) && container.initializer)
        return object(container.initializer, path, visited) ?? undefined;
    }
  }

  /**
   * Direct truthiness guards remain valid even when strict null checking is disabled.
   */
  function guarded(call: ts.CallExpression, value: ts.Node): boolean {
    /**
     * Receiver identity prevents two objects sharing an interface from sharing a guard.
     */
    const same = (left: ts.Node, right: ts.Node): boolean => {
      if (ts.isParenthesizedExpression(left)) return same(left.expression, right);
      if (ts.isIdentifier(left) && ts.isIdentifier(right))
        return c.binding(left) === c.binding(right) && !!c.binding(left);
      if (left.kind === ts.SyntaxKind.ThisKeyword && right.kind === ts.SyntaxKind.ThisKeyword)
        return !!instanceOwner(left) && instanceOwner(left) === instanceOwner(right);
      return (
        ts.isPropertyAccessExpression(left) &&
        ts.isPropertyAccessExpression(right) &&
        left.name.text === right.name.text &&
        same(left.expression, right.expression)
      );
    };
    /**
     * True AND conditions and false OR conditions keep each truthiness check they contain.
     */
    const present = (condition: ts.Node, truthy: boolean): boolean => {
      if (ts.isParenthesizedExpression(condition)) return present(condition.expression, truthy);
      if (
        ts.isPrefixUnaryExpression(condition) &&
        condition.operator === ts.SyntaxKind.ExclamationToken
      )
        return present(condition.operand, !truthy);
      if (truthy && same(condition, value)) return true;
      return (
        ts.isBinaryExpression(condition) &&
        ((truthy && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) ||
          (!truthy && condition.operatorToken.kind === ts.SyntaxKind.BarBarToken)) &&
        (present(condition.left, truthy) || present(condition.right, truthy))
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
      // An earlier `if (!value) return;` leaves the block whenever the value is absent.
      if (
        ts.isBlock(parent) &&
        parent.statements
          .slice(0, Math.max(parent.statements.indexOf(child as ts.Statement), 0))
          .some(
            (statement) =>
              ts.isIfStatement(statement) &&
              !statement.elseStatement &&
              exits(statement.thenStatement) &&
              present(statement.expression, false),
          )
      )
        return true;
    }
    return false;
  }

  return {
    /**
     * Runtime-specific rules can inspect supplied ref objects without claiming they are callables.
     */
    resolve(node: ts.Node) {
      return targets(node, new Set());
    },
    /**
     * Callables a component's JSX usages supply to one of its props, as flow values so hooks and
     * refs receiving the prop keep the supplied implementations; omissions stay absent values.
     * Components with source call sites are left to ordinary parameter flow, which keeps the
     * supplied expressions.
     */
    supplied(node: ts.Node) {
      if (!ts.isIdentifier(node) || !inputValue(node)) return;
      const declaration = c.binding(node);
      const container =
        declaration && ts.isBindingElement(declaration)
          ? bindingSource(declaration)?.container
          : declaration;
      const owner = container && ts.isParameter(container) ? c.target(container.parent) : undefined;
      const callers = owner && uses.get(owner.id);
      if (!callers?.every((caller) => !ts.isCallExpression(caller) && !ts.isNewExpression(caller)))
        return;
      const values = targets(node, new Set());
      return values?.map((value) =>
        value.target.properties?.valueAbsent
          ? { node, absent: true }
          : { node, target: value.target, origin: value.origin },
      );
    },
    /**
     * Recover source members from a known object, including imperative handle factories.
     * An empty path asks for the supplied value itself, such as a method passed as a prop.
     */
    members(node: ts.Node, path: readonly string[]) {
      return path.length ? object(node, path, new Set()) : field(node, [], new Set());
    },
    /**
     * Contextual bindings keep shared component callbacks from joining unrelated screen callers.
     */
    connect(
      call: ts.CallExpression,
      value: ts.Node,
      evidence: string,
      resolved = targets(value, new Set()),
    ): boolean {
      if (!resolved?.length) return false;
      if (resolved.some((flow) => flow.target.properties?.reactRef === true)) return false;
      if (
        resolved.some((flow) => flow.target.properties?.valueAbsent === true) &&
        !call.questionDotToken &&
        !guarded(call, value)
      ) {
        const binding = c.binding(value);
        const declared =
          binding && "name" in binding && binding.name
            ? c.type(binding.name as ts.Node)
            : undefined;
        const current = c.type(value);
        /**
         * Compiler narrowing proves a guarded call cannot execute for an omitted value.
         */
        const nullable = (type: ts.Type) =>
          !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null));
        if (
          !declared?.isUnion() ||
          !declared.types.some(nullable) ||
          !current?.getCallSignatures().length ||
          (current.isUnion() && current.types.some(nullable))
        )
          return false;
      }
      const owner = c.owner(call);
      const location = c.location(value);
      const occurrence = call.expression === value ? call : value;
      let input: GraphNode | undefined;
      for (const flow of resolved) {
        if (!flow.origin) {
          c.addEdge(
            owner,
            flow.target,
            occurrence,
            flow.target.properties?.valueAbsent ? "reference" : "callback",
            "inferred",
            inputEvidence(call, evidence),
          );
          continue;
        }
        input ??= c.addNode("function", `${expressionLabel(value)} callback input`, value, {
          id: `react-input:${owner.id}:${location.file}:${location.line}:${location.column}`,
          properties: {
            display: "detail",
            sourceRole: "reference",
            callbackInput: true,
            callOwnerId: owner.id,
          },
        });
        c.addEdge(
          owner,
          input,
          occurrence,
          "reference",
          "inferred",
          inputEvidence(call, "react-callback-input"),
        );
        const origin = c.location(flow.origin);
        const binding = c.addNode("function", `${expressionLabel(value)} bound callback`, value, {
          id: `react-binding:${input.id}:${origin.file}:${origin.line}:${origin.column}:${flow.target.id}`,
          properties: {
            display: "detail",
            sourceRole: "reference",
            callbackBinding: true,
            inputId: input.id,
            callOwnerId: owner.id,
            bindingFile: origin.file,
            bindingLine: origin.line,
          },
        });
        c.addEdge(
          c.owner(flow.origin),
          binding,
          flow.origin,
          "reference",
          "inferred",
          inputEvidence(flow.origin, "react-prop-binding"),
        );
        c.addEdge(
          binding,
          flow.target,
          occurrence,
          flow.target.properties?.valueAbsent ? "reference" : "callback",
          "inferred",
          inputEvidence(call, evidence),
        );
      }
      return true;
    },
    /**
     * Record component identities and JSX uses before resolving any callback invocation.
     */
    prepare() {
      const sites: (ts.JsxOpeningElement | ts.JsxSelfClosingElement | ts.CallExpression)[] = [];
      for (const file of c.files)
        walk(file, (node) => {
          if (ts.isClassLike(node)) {
            const target = classComponentTarget(c, node);
            if (target) classComponents.set(target.id, node);
          }
          if (
            ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node)
          ) {
            const target = c.target(node);
            if (target) implementations.set(target.id, node);
          }
          if (
            ts.isJsxOpeningElement(node) ||
            ts.isJsxSelfClosingElement(node) ||
            ts.isCallExpression(node)
          )
            sites.push(node);
        });
      let changed = true;
      while (changed) {
        changed = false;
        for (const node of sites) {
          const value = ts.isCallExpression(node) ? node.expression : node.tagName;
          const direct = c.target(value);
          if (ts.isCallExpression(node) && !direct && !inputValue(value)) continue;
          const classTarget =
            !ts.isCallExpression(node) && classComponentTarget(c, c.declaration(value));
          const resolved = ts.isCallExpression(node)
            ? direct && [direct]
            : classTarget
              ? [classTarget]
              : component(value);
          // An omitted optional callback invokes nothing, so it does not hide the supplied ones.
          const candidates =
            resolved ||
            targets(value, new Set())
              ?.map((item) => item.target)
              .filter((target) => !target.properties?.valueAbsent);
          if (
            !candidates?.length ||
            candidates.some(
              (target) => !implementations.has(target.id) && !classComponents.has(target.id),
            )
          )
            continue;
          for (const target of candidates) {
            const callers = uses.get(target.id) ?? [];
            if (callers.includes(node)) continue;
            callers.push(node);
            uses.set(target.id, callers);
            resolvedProps.clear();
            changed = true;
            if (!ts.isCallExpression(node) && !c.target(value))
              c.addEdge(
                c.owner(node),
                target,
                node,
                "reference",
                "inferred",
                "react-wrapped-component",
              );
          }
        }
      }
    },
    /**
     * Complete captured prop bindings contribute inferred application callback edges.
     */
    call(node: ts.CallExpression): boolean {
      if (c.target(node.expression) || !inputValue(node.expression)) return false;
      // A method of a built-in object, such as `items.map`, is not a supplied value even when the
      // receiver is, so its callback arguments stay calls of the caller.
      if (ts.isPropertyAccessExpression(node.expression)) {
        const method = c.declaration(node.expression);
        if (method && c.declarationProvider(method)?.standard) return false;
      }
      if (!this.connect(node, node.expression, "react-prop-callback")) return false;
      for (const argument of node.arguments) {
        const target = c.target(argument);
        if (target)
          c.addEdge(
            c.owner(node),
            target,
            argument,
            "reference",
            "inferred",
            inputEvidence(node, "react-prop-argument"),
          );
      }
      return true;
    },
  };
}
