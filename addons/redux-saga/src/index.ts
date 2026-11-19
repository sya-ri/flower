import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";

/**
 * Effects that run a worker saga for each matching action, with the argument positions of the
 * action pattern and the worker.
 */
const helpers: Readonly<Record<string, readonly [pattern: number, worker: number]>> = {
  takeEvery: [0, 1],
  takeLatest: [0, 1],
  takeLeading: [0, 1],
  throttle: [1, 2],
  debounce: [1, 2],
};

/**
 * Effects that call a function with the arguments that follow it.
 */
const invokers = new Set(["call", "fork", "spawn"]);

/**
 * The action types a worker takes and the parameter receiving the action, which follows the
 * extra arguments its registration passes.
 */
interface Taken {
  /**
   * Literal action types the worker's registrations match.
   */
  types: Set<string>;
  /**
   * Position of the action parameter, or undefined when registrations disagree.
   */
  index: number | undefined;
}

/**
 * Connect dispatched actions to the worker sagas that take them, and supply each worker's action
 * input from the actions dispatched with a matching type.
 */
export function reduxSagaRules(c: TypeScriptContext): TypeScriptRule {
  const takes = new Map<ts.SignatureDeclaration, Taken>();
  const workers = new Map<string, ts.SignatureDeclaration[]>();
  // Arguments each effect passes to the function it calls, or undefined after a spread.
  const invocations = new Map<ts.SignatureDeclaration, (readonly ts.Expression[] | undefined)[]>();
  // Action types awaited by `take` effects.
  const awaited = new Map<ts.CallExpression, string[]>();
  const escaped = new Set<ts.SignatureDeclaration>();
  let actions: Map<string, ts.Expression[]> | undefined;

  /**
   * The name a saga is referenced by: its declaration's or its const binding's.
   */
  function declaredName(saga: ts.SignatureDeclaration): string | undefined {
    if (ts.isFunctionDeclaration(saga)) return saga.name?.text;
    const parent = saga.parent;
    return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
      ? parent.name.text
      : undefined;
  }

  /**
   * A reference that declares, imports, or exports the name, calls it, or hands it to an effect.
   */
  function handled(node: ts.Identifier): boolean {
    const parent = node.parent;
    if (
      (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) &&
      parent.name === node
    )
      return true;
    if (
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isExportAssignment(parent)
    )
      return true;
    if (!ts.isCallExpression(parent)) return false;
    if (parent.expression === node) return true;
    const name = effect(parent.expression);
    if (name === undefined) return false;
    if (invokers.has(name)) return parent.arguments[0] === node;
    const positions = helpers[name];
    return !!positions && parent.arguments[positions[1]] === node;
  }

  /**
   * Name of a redux-saga effect imported directly or through a namespace.
   */
  function effect(node: ts.Expression): string | undefined {
    const direct = c.imported(node);
    if (direct?.module === "redux-saga/effects") return direct.name;
    if (!ts.isPropertyAccessExpression(node)) return;
    const owner = c.imported(node.expression);
    return owner?.module === "redux-saga/effects" && owner.name === "*"
      ? node.name.text
      : undefined;
  }

  /**
   * A worker passed by reference, including a function stored in a const.
   */
  function worker(node: ts.Expression): ts.SignatureDeclaration | undefined {
    const declaration = c.declaration(node) ?? node;
    const value =
      ts.isVariableDeclaration(declaration) && declaration.initializer
        ? declaration.initializer
        : declaration;
    return ts.isFunctionDeclaration(value) ||
      ts.isFunctionExpression(value) ||
      ts.isArrowFunction(value)
      ? value
      : undefined;
  }

  /**
   * Literal action types a pattern matches; functions and wildcards match unknown actions.
   */
  function patterns(node: ts.Expression): string[] | undefined {
    const elements = ts.isArrayLiteralExpression(node) ? [...node.elements] : [node];
    const types = elements.map((element) => c.value(element));
    return types.every((type) => type !== undefined && type !== "*")
      ? (types as string[])
      : undefined;
  }

  /**
   * A call handing one action to the store, as `dispatch(action)` or the `put` effect.
   */
  function dispatched(node: ts.CallExpression): ts.Expression | undefined {
    if (node.arguments.length !== 1 || ts.isSpreadElement(node.arguments[0])) return;
    const callee = node.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
    const put = effect(callee);
    return name === "dispatch" || put === "put" || put === "putResolve"
      ? node.arguments[0]
      : undefined;
  }

  /**
   * Literal types of a dispatched action, or none when any possible type is unknown.
   */
  function typesOf(action: ts.Expression): string[] | undefined {
    const values = c.values(action, ["type"]);
    if (!values?.length) return;
    const types = values.map((value) => (value.absent ? undefined : c.value(value.node)));
    return types.every((type) => type !== undefined) ? (types as string[]) : undefined;
  }

  /**
   * Dispatched actions by type, collected once source flow is available.
   */
  function dispatches(): Map<string, ts.Expression[]> {
    if (actions) return actions;
    actions = new Map();
    for (const file of c.files)
      walk(file, (node) => {
        const action = ts.isCallExpression(node) ? dispatched(node) : undefined;
        if (!action) return;
        for (const type of new Set(typesOf(action))) {
          if (!workers.has(type) && ![...awaited.values()].some((types) => types.includes(type)))
            continue;
          actions!.set(type, [...(actions!.get(type) ?? []), action]);
        }
      });
    return actions;
  }

  /**
   * Members of the actions dispatched with any of the given types.
   */
  function supplied(types: readonly string[], path: readonly string[]) {
    const dispatched = types.flatMap((type) => dispatches().get(type) ?? []);
    if (!dispatched.length) return;
    const values = dispatched.map((action) => c.values(action, path));
    return values.every((value) => value !== undefined)
      ? values.flatMap((value) => value!)
      : undefined;
  }

  return {
    id: "redux-saga",

    /**
     * Index worker registrations before calls are extracted.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          const name = effect(node.expression);
          if (name === undefined) return;
          const spread = node.arguments.some(ts.isSpreadElement);
          if (invokers.has(name) && node.arguments[0]) {
            const saga = worker(node.arguments[0]);
            if (saga)
              invocations.set(saga, [
                ...(invocations.get(saga) ?? []),
                spread ? undefined : node.arguments.slice(1),
              ]);
            return;
          }
          if (name === "take" && node.arguments.length === 1) {
            const types = patterns(node.arguments[0]);
            if (types) awaited.set(node, types);
            return;
          }
          const positions = helpers[name];
          if (!positions || spread || node.arguments.length < positions[1] + 1) return;
          const pattern = node.arguments[positions[0]];
          const saga = worker(node.arguments[positions[1]]);
          const types = pattern && patterns(pattern);
          if (!saga || !types) return;
          // Extra arguments precede the action in the worker's parameters.
          const extra = node.arguments.slice(positions[1] + 1);
          const taken = takes.get(saga) ?? { types: new Set(), index: extra.length };
          if (taken.index !== extra.length) taken.index = undefined;
          for (const type of types) {
            taken.types.add(type);
            workers.set(type, [...(workers.get(type) ?? []), saga]);
          }
          takes.set(saga, taken);
          invocations.set(saga, [...(invocations.get(saga) ?? []), extra]);
        });
      // A function also used as a value elsewhere may be called with arguments not seen here.
      const names = new Map<string, ts.SignatureDeclaration[]>();
      for (const saga of invocations.keys()) {
        const name = declaredName(saga);
        if (name) names.set(name, [...(names.get(name) ?? []), saga]);
      }
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isIdentifier(node) || !names.has(node.text) || handled(node)) return;
          const saga = worker(node);
          if (saga && invocations.has(saga)) escaped.add(saga);
        });
    },

    /**
     * A dispatched action runs every worker taking its type.
     */
    call(node) {
      const action = ts.isCallExpression(node) ? dispatched(node) : undefined;
      if (!action || !workers.size) return;
      const sagas = new Set(
        [...new Set(typesOf(action))].flatMap((type) => workers.get(type) ?? []),
      );
      for (const saga of sagas) {
        const target = c.target(saga);
        if (target)
          c.addEdge(
            c.owner(node),
            target,
            node,
            "call",
            "inferred",
            "redux-saga-dispatched-action",
          );
      }
    },

    /**
     * A worker's action is one of the actions dispatched with a type it takes.
     */
    resolveValue(node, path) {
      // `yield take(pattern)` resumes with one of the actions dispatched with a matching type.
      if (ts.isYieldExpression(node) && node.expression && ts.isCallExpression(node.expression)) {
        const types = awaited.get(node.expression);
        return types && supplied(types, path);
      }
      if (!ts.isParameter(node) || !ts.isFunctionLike(node.parent) || node.dotDotDotToken) return;
      const owner = node.parent;
      const index = owner.parameters.indexOf(node);
      const taken = takes.get(owner);
      if (taken && taken.index === index) return supplied([...taken.types], path);
      // Arguments that `call`, `fork`, and registrations pass, alongside direct source calls.
      const effects = invocations.get(owner);
      if (!effects || escaped.has(owner) || effects.some((args) => !args)) return;
      const sites = [
        ...effects.map((args) => args![index]),
        ...c.callSites(owner).map((call) => call.arguments?.[index]),
      ];
      const values = sites.map((argument) =>
        argument
          ? c.values(argument, path)
          : node.initializer
            ? c.values(node.initializer, path)
            : [{ node, absent: true, absentPath: path.length }],
      );
      return values.every((value) => value !== undefined)
        ? values.flatMap((value) => value!)
        : undefined;
    },
  };
}
