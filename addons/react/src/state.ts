import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";

/**
 * A captured hook state retains its initializer and every statically captured setter input.
 */
interface StateSource {
  /**
   * The first tuple binding identifies reads of this state value.
   */
  value: ts.BindingElement;

  /**
   * The setter's binding distinguishes updates from equally named application functions.
   */
  setter: ts.BindingElement;

  /**
   * The optional initial state is evaluated under React's lazy-initializer contract.
   */
  initial?: ts.Node;

  /**
   * Captured direct updates and updater functions contribute possible state values.
   */
  updates: ts.Node[];

  /**
   * Escaping setters prevent a complete update set from being established.
   */
  opaque: boolean;
}

/**
 * Retain source values loaded into React state without executing hooks or updater functions.
 */
export function reactState(
  c: TypeScriptContext,
  api: (node: ts.Node) => string | undefined,
): Pick<TypeScriptRule, "resolveValue"> {
  const states = new Map<ts.BindingElement, StateSource>();
  const setters = new Map<ts.BindingElement, StateSource>();
  const resolving = new Set<StateSource>();

  /**
   * Setter aliases require a stable source binding.
   */
  function setter(node: ts.Node, seen = new Set<ts.Node>()): StateSource | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    const binding = c.binding(node);
    if (binding && ts.isBindingElement(binding)) return setters.get(binding);
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const &&
      binding.initializer
    )
      return setter(binding.initializer, seen);
  }

  /**
   * Source callbacks can be inspected; opaque callable state producers remain unknown.
   */
  function callback(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
    const declaration = c.declaration(node) ?? node;
    return ts.isArrowFunction(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isFunctionDeclaration(declaration)
      ? declaration
      : undefined;
  }

  for (const file of c.files)
    walk(file, (node) => {
      if (
        !ts.isVariableDeclaration(node) ||
        !ts.isArrayBindingPattern(node.name) ||
        !node.initializer ||
        !ts.isCallExpression(node.initializer) ||
        api(node.initializer.expression) !== "useState" ||
        !ts.isVariableDeclarationList(node.parent) ||
        !(node.parent.flags & ts.NodeFlags.Const)
      )
        return;
      const [value, update] = node.name.elements;
      if (
        !value ||
        !update ||
        !ts.isBindingElement(value) ||
        !ts.isBindingElement(update) ||
        !ts.isIdentifier(value.name) ||
        !ts.isIdentifier(update.name)
      )
        return;
      const state: StateSource = {
        value,
        setter: update,
        initial: node.initializer.arguments[0],
        updates: [],
        opaque: false,
      };
      states.set(value, state);
      setters.set(update, state);
    });
  for (const file of c.files)
    walk(file, (node) => {
      if (!ts.isIdentifier(node)) return;
      const state = setter(node);
      if (!state) return;
      const parent = node.parent;
      if (ts.isBindingElement(parent) && parent.name === node) return;
      if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isVariableDeclarationList(parent.parent) &&
        parent.parent.flags & ts.NodeFlags.Const
      )
        return;
      if (
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.arguments[0] &&
        !parent.arguments.some(ts.isSpreadElement)
      )
        state.updates.push(parent.arguments[0]);
      else state.opaque = true;
    });

  /**
   * A runtime typeof guard can exclude primitive states before reading an object's component field.
   */
  function objectGuard(node: ts.Node, state: StateSource): boolean {
    let child = node;
    for (
      let parent = node.parent;
      parent && !ts.isFunctionLike(parent);
      child = parent, parent = parent.parent
    ) {
      if (
        !ts.isIfStatement(parent) ||
        parent.thenStatement !== child ||
        !ts.isBinaryExpression(parent.expression) ||
        parent.expression.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
      )
        continue;
      const { left, right } = parent.expression;
      for (const [type, literal] of [
        [left, right],
        [right, left],
      ])
        if (
          ts.isTypeOfExpression(type) &&
          c.binding(type.expression) === state.value &&
          ts.isStringLiteralLike(literal) &&
          literal.text === "object"
        )
          return true;
    }
    return false;
  }

  /**
   * Returning the previous state leaves the existing alternatives intact rather than introducing a cycle.
   */
  function choices(node: ts.Node, previous?: ts.ParameterDeclaration): ts.Node[] | undefined {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return choices(node.expression, previous);
    if (previous && c.binding(node) === previous) return [];
    if (ts.isConditionalExpression(node)) {
      const yes = choices(node.whenTrue, previous),
        no = choices(node.whenFalse, previous);
      return yes && no ? [...yes, ...no] : undefined;
    }
    return [node];
  }

  /**
   * Function-valued setter arguments are React updaters, never direct stored component functions.
   */
  function supplied(node: ts.Node): ts.Node[] | undefined {
    const fn = callback(node);
    if (!fn) return c.type(node)?.getCallSignatures().length ? undefined : [node];
    const returned = completeFactoryReturns(fn);
    const values = returned?.map((value) => choices(value, fn.parameters[0]));
    return values?.length && values.every((value) => value !== undefined)
      ? values.flatMap((value) => value!)
      : undefined;
  }

  return {
    /**
     * Object states retain their captured fields while unknown updates preserve a missing-value path.
     */
    resolveValue(node, path) {
      const binding = c.binding(node);
      const state = binding && ts.isBindingElement(binding) ? states.get(binding) : undefined;
      if (!state || state.opaque || resolving.has(state)) return;
      resolving.add(state);
      try {
        const inputs = [...(state.initial ? [state.initial] : []), ...state.updates].map(supplied);
        if (!inputs.length || inputs.some((value) => value === undefined)) return;
        const values = inputs.flatMap((value) => value!).map((value) => c.values(value));
        if (values.some((value) => value === undefined)) return;
        const onlyObjects = objectGuard(node, state);
        const selected = values
          .flatMap((value) => value!)
          .filter((value) => {
            if (!onlyObjects) return true;
            const type = c.type(value.node);
            return !(
              type &&
              (type.flags &
                (ts.TypeFlags.StringLike |
                  ts.TypeFlags.NumberLike |
                  ts.TypeFlags.BooleanLike |
                  ts.TypeFlags.Undefined |
                  ts.TypeFlags.BigIntLike |
                  ts.TypeFlags.ESSymbolLike) ||
                type.getCallSignatures().length)
            );
          });
        const members = selected.map((value) =>
          path.length ? c.values(value.node, path) : [value],
        );
        return members.length && members.every((value) => value !== undefined)
          ? members.flatMap((value) => value!)
          : undefined;
      } finally {
        resolving.delete(state);
      }
    },
  };
}
