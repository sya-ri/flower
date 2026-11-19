import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { callbackInputs } from "@flower-code-analysis/typescript/callbacks";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import {
  evaluation,
  returnedExpressions,
  type AppliedFunction,
  type Environment,
} from "@flower-code-analysis/typescript/evaluation";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";

/**
 * Declaration packages allowed to define zustand's state creator inputs.
 */
const providers = ["zustand"];

/**
 * Store factories and middlewares whose argument is a state creator, with that argument's index.
 * See https://zustand.docs.pmnd.rs/apis/create-store and the middleware reference pages.
 */
const creatorArguments: Record<string, Record<string, number>> = {
  zustand: { create: 0, createStore: 0 },
  "zustand/vanilla": { createStore: 0 },
  "zustand/react": { create: 0 },
  "zustand/traditional": { createWithEqualityFn: 0 },
  "zustand/middleware": { persist: 0, devtools: 0, subscribeWithSelector: 0, combine: 1 },
  "zustand/middleware/immer": { immer: 0 },
};

/**
 * Store API members that zustand supplies to a state creator's third parameter.
 */
const storeApiMembers = ["setState", "getState", "getInitialState", "subscribe"];

/**
 * Hooks that apply a selector to a store's state, with the selector's argument index.
 * See https://zustand.docs.pmnd.rs/hooks/use-store.
 */
const selectorHooks: Record<string, Record<string, number>> = {
  zustand: { useStore: 1 },
  "zustand/react": { useStore: 1 },
  "zustand/traditional": { useStoreWithEqualityFn: 1 },
};

/**
 * Selector wrappers that call the wrapped selector with the same state.
 */
const selectorWrappers: Record<string, string[]> = {
  "zustand/shallow": ["useShallow"],
  "zustand/react/shallow": ["useShallow"],
};

/**
 * A documented module export.
 */
interface LibraryExport {
  /**
   * Import specifier of the module.
   */
  module: string;

  /**
   * Exported name.
   */
  exported: string;
}

/**
 * Bound recursion through nested slice creators.
 */
const maxDepth = 32;

/**
 * A selector function registered for a store, with the bindings of the factory call that built it.
 */
interface SelectorRegistration {
  /**
   * Store expression passed to the selector hook.
   */
  store: ts.Expression;

  /**
   * Formal inputs bound by the selector factory chain.
   */
  environment: Environment;
}

/**
 * Function-like declarations that can produce a state object.
 */
type SourceFunction = ts.SignatureDeclaration & {
  /**
   * Captured implementation body.
   */
  body?: ts.ConciseBody;
};

/**
 * Remove syntax that keeps the runtime value unchanged.
 */
function unwrap(node: ts.Node): ts.Node {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    node = node.expression;
  return node;
}

/**
 * Compare state types; inference can drop an alias while keeping the same intersection members.
 */
function sameType(left: ts.Type | undefined, right: ts.Type | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.aliasSymbol && left.aliasSymbol === right.aliasSymbol)
    return (left.aliasTypeArguments ?? []).every(
      (argument, index) => argument === right.aliasTypeArguments?.[index],
    );
  if ((left.isIntersection() && right.isIntersection()) || (left.isUnion() && right.isUnion())) {
    const members = new Set((left as ts.UnionOrIntersectionType).types);
    const others = (right as ts.UnionOrIntersectionType).types;
    return members.size === others.length && others.every((type) => members.has(type));
  }
  return false;
}

/**
 * zustand calls a state creator with `set`, `get`, and the store API; none are application code.
 * Selectors and `get()` read the object the creator returns, so their members resolve to it.
 */
export function zustandRules(c: TypeScriptContext): TypeScriptRule {
  const inputs = callbackInputs(c);
  const evaluator = evaluation(c);
  const creators = new Set<SourceFunction>();
  const stores = new Map<ts.CallExpression, Set<SourceFunction>>();
  const stateTypes = new Map<SourceFunction, ts.Type | undefined>();
  const selectors = new Map<ts.ParameterDeclaration, SelectorRegistration[]>();

  /**
   * The documented zustand export a callee names.
   */
  const exportOf = (callee: ts.Node): LibraryExport | undefined => {
    const dependency = c.dependency(callee);
    const module = dependency?.properties?.libraryModule;
    const exported = dependency?.properties?.libraryExport;
    return typeof module === "string" && typeof exported === "string"
      ? { module, exported }
      : undefined;
  };

  /**
   * Identify a documented factory call, including the curried `create<T>()(creator)` form.
   */
  const creatorIndex = (node: ts.CallExpression): number | undefined => {
    for (const callee of [
      node.expression,
      ts.isCallExpression(node.expression) && !node.expression.arguments.length
        ? node.expression.expression
        : undefined,
    ]) {
      const found = callee && exportOf(callee);
      const index = found && creatorArguments[found.module]?.[found.exported];
      if (index !== undefined) return index;
    }
    return undefined;
  };

  /**
   * Resolve a captured function from a function expression, declaration, or immutable alias.
   */
  const functionOf = (node: ts.Node): SourceFunction | undefined => {
    const value = unwrap(node);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    const declaration = ts.isIdentifier(value) ? c.binding(value) : undefined;
    if (declaration && ts.isFunctionDeclaration(declaration) && declaration.body)
      return declaration;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      (ts.isArrowFunction(unwrap(declaration.initializer)) ||
        ts.isFunctionExpression(unwrap(declaration.initializer)))
    )
      return unwrap(declaration.initializer) as SourceFunction;
    return undefined;
  };

  /**
   * Register a state creator, following middlewares and source factories that return one.
   */
  const registerCreator = (
    node: ts.Node,
    factory: ts.CallExpression,
    seen = new Set<ts.Node>(),
  ) => {
    if (seen.has(node)) return;
    seen.add(node);
    // Every factory calls its state creator with the same documented `StateCreator` inputs.
    const contract = { module: "zustand", exported: "StateCreator", providers };
    inputs.register(node, 0, { ...contract, members: [""] });
    inputs.register(node, 1, { ...contract, members: [""] });
    inputs.register(node, 2, { ...contract, members: storeApiMembers });
    const fn = functionOf(node);
    if (fn) {
      creators.add(fn);
      stores.get(factory)!.add(fn);
      stateTypes.set(
        fn,
        c.memberType(factory, ["getState"])?.getCallSignatures()[0]?.getReturnType(),
      );
    }
    const value = unwrap(node);
    if (!ts.isCallExpression(value)) return;
    const wrapped = creatorIndex(value);
    if (wrapped !== undefined && value.arguments[wrapped])
      for (const item of c.values(value.arguments[wrapped]) ?? [])
        if (!item.absent) registerCreator(item.node, factory, seen);
    for (const returned of completeFactoryReturns(c.declaration(value.expression)) ?? [])
      registerCreator(returned, factory, seen);
  };

  /**
   * Values an expression may hold, enumerating a forwarded parameter's callers one by one so a
   * single untraceable caller does not hide the others.
   */
  const suppliedNodes = (node: ts.Node, seen = new Set<ts.Node>()): ts.Node[] => {
    if (seen.has(node)) return [];
    seen.add(node);
    const values = c.values(node);
    if (values) return values.filter((value) => !value.absent).map((value) => value.node);
    const value = unwrap(node);
    const declaration = ts.isIdentifier(value) ? c.binding(value) : undefined;
    if (!declaration || !ts.isParameter(declaration) || declaration.dotDotDotToken) return [];
    const owner = declaration.parent;
    if (!ts.isFunctionLike(owner)) return [];
    const index = owner.parameters.indexOf(declaration);
    return c.callSites(owner).flatMap((site) => {
      const argument = site.arguments?.[index];
      return argument && !site.arguments!.slice(0, index + 1).some(ts.isSpreadElement)
        ? suppliedNodes(argument, seen)
        : [];
    });
  };

  /**
   * Register the state parameter of a selector applied to a store.
   */
  const registerSelector = (node: ts.Node, store: ts.Expression, seen = new Set<ts.Node>()) => {
    for (const { fn, environment } of selectorFunctions(node, seen))
      if (fn.parameters[0])
        selectors.set(fn.parameters[0], [
          ...(selectors.get(fn.parameters[0]) ?? []),
          { store, environment },
        ]);
  };

  /**
   * Values supplied by providers of the React context a `useContext` or `use` call reads.
   * See https://zustand.docs.pmnd.rs/guides/initialize-state-with-props.
   */
  const contextValues = (call: ts.CallExpression): ts.Expression[] => {
    const reader = c.imported(call.expression);
    if (reader?.module !== "react" || !["useContext", "use"].includes(reader.name)) return [];
    const context = call.arguments[0] && c.binding(call.arguments[0]);
    if (!context) return [];
    const supplied: ts.Expression[] = [];
    for (const file of c.files)
      walk(file, (node) => {
        if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
        const tag =
          ts.isPropertyAccessExpression(node.tagName) && node.tagName.name.text === "Provider"
            ? node.tagName.expression
            : node.tagName;
        if (!ts.isIdentifier(tag) || c.binding(tag) !== context) return;
        for (const attribute of node.attributes.properties)
          if (
            ts.isJsxAttribute(attribute) &&
            attribute.name.getText() === "value" &&
            attribute.initializer &&
            ts.isJsxExpression(attribute.initializer) &&
            attribute.initializer.expression
          )
            supplied.push(attribute.initializer.expression);
      });
    return supplied;
  };

  /**
   * State creators of the stores an expression may hold.
   */
  const storeCreators = (store: ts.Node, seen = new Set<ts.Node>()): Set<SourceFunction> => {
    const found = new Set<SourceFunction>();
    if (seen.has(store)) return found;
    seen.add(store);
    for (const item of c.values(store) ?? []) {
      if (item.absent) continue;
      const value = unwrap(item.node);
      if (!ts.isCallExpression(value)) continue;
      // A store shared through React context comes from the values its providers supply.
      for (const supplied of contextValues(value))
        for (const fn of storeCreators(supplied, seen)) found.add(fn);
      const known = stores.get(value);
      if (known) for (const fn of known) found.add(fn);
      else
        for (const returned of completeFactoryReturns(c.declaration(value.expression)) ?? [])
          for (const fn of storeCreators(returned, seen)) found.add(fn);
    }
    return found;
  };

  /**
   * Read a property name, evaluating computed keys with the bindings of the call chain.
   */
  const propertyName = (name: ts.PropertyName, environment: Environment): string | undefined =>
    ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
      ? name.text
      : ts.isComputedPropertyName(name)
        ? evaluator.string(name.expression, environment)
        : undefined;

  /**
   * Values a state creator assigns to one top-level state member.
   */
  const stateMember = (
    fn: ts.SignatureDeclaration,
    name: string,
    environment: Environment = new Map(),
    depth = 0,
  ): ts.Node[] =>
    returnedExpressions(fn).flatMap((value) => objectMember(value, name, environment, depth + 1));

  /**
   * Values an object expression assigns to a member; later members and spreads override earlier ones.
   * Slice creators are followed with their call arguments so computed keys can be evaluated.
   */
  const objectMember = (
    node: ts.Node,
    name: string,
    environment: Environment,
    depth: number,
  ): ts.Node[] => {
    if (depth > maxDepth) return [];
    const value = unwrap(node);
    if (ts.isObjectLiteralExpression(value)) {
      let found: ts.Node[] = [];
      for (const property of value.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = objectMember(property.expression, name, environment, depth + 1);
          if (spread.length) found = spread;
        } else if (
          (ts.isPropertyAssignment(property) ||
            ts.isShorthandPropertyAssignment(property) ||
            ts.isMethodDeclaration(property)) &&
          propertyName(property.name, environment) === name
        )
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
        ...objectMember(value.whenTrue, name, environment, depth + 1),
        ...objectMember(value.whenFalse, name, environment, depth + 1),
      ];
    if (ts.isCallExpression(value))
      return evaluator
        .functions(value.expression, environment)
        .flatMap((applied) =>
          stateMember(
            applied.fn,
            name,
            evaluator.bind(applied.fn, value, environment, applied.environment),
            depth + 1,
          ),
        );
    if (ts.isIdentifier(value)) {
      const declaration = c.binding(value);
      if (declaration && ts.isParameter(declaration)) {
        const binding = environment.get(declaration);
        return binding && "expression" in binding
          ? objectMember(binding.expression, name, binding.environment, depth + 1)
          : [];
      }
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
        return objectMember(declaration.initializer, name, environment, depth + 1);
    }
    return [];
  };

  /**
   * State creators whose state an expression holds: selector states and `get()` results.
   */
  const stateOwners = (node: ts.Node): SourceFunction[] => {
    const value = unwrap(node);
    const declaration = ts.isIdentifier(value) ? c.binding(value) : undefined;
    if (declaration && ts.isParameter(declaration) && selectors.has(declaration)) {
      const owned = new Set(
        selectors
          .get(declaration)!
          .flatMap((registration) => [...storeCreators(registration.store)]),
      );
      if (owned.size) return [...owned];
      const type = c.type(value);
      return [...creators].filter((fn) => sameType(type, stateTypes.get(fn)));
    }
    if (!ts.isCallExpression(value) || value.arguments.length) return [];
    const input = inputs.input(value.expression);
    if (
      input?.contract.module === "zustand" &&
      (input.path.join(".") === "" || input.path.join(".") === "getState")
    )
      return input.parameters
        .map((parameter) => parameter.parent as SourceFunction)
        .filter((owner) => creators.has(owner));
    if (
      ts.isPropertyAccessExpression(value.expression) &&
      value.expression.name.text === "getState"
    )
      return [...storeCreators(value.expression.expression)];
    return [];
  };

  /**
   * Selector functions applied by a selector hook call, unwrapping selector wrappers.
   */
  const selectorFunctions = (node: ts.Node, seen = new Set<ts.Node>()): AppliedFunction[] => {
    if (seen.has(node)) return [];
    seen.add(node);
    const value = unwrap(node);
    if (ts.isCallExpression(value)) {
      const wrapper = exportOf(value.expression);
      if (wrapper && selectorWrappers[wrapper.module]?.includes(wrapper.exported))
        return value.arguments[0]
          ? (c.values(value.arguments[0]) ?? []).flatMap((item) =>
              item.absent ? [] : selectorFunctions(item.node, seen),
            )
          : [];
    }
    // Selector factories keep their arguments so keys computed from them can be evaluated.
    return evaluator.functions(value);
  };

  /**
   * A selector's `state[key]` read, with the key evaluated in each registration's bindings.
   */
  const selectedByKey = (node: ts.Node, path: readonly string[]) => {
    const value = unwrap(node);
    if (!ts.isElementAccessExpression(value)) return;
    const receiver = unwrap(value.expression);
    const declaration = ts.isIdentifier(receiver) ? c.binding(receiver) : undefined;
    const registrations =
      declaration && ts.isParameter(declaration) ? selectors.get(declaration) : undefined;
    if (!registrations) return;
    const keys = registrations.map((registration) =>
      evaluator.string(value.argumentExpression, registration.environment),
    );
    if (keys.some((key) => key === undefined)) return;
    const owners = stateOwners(receiver);
    const values = owners.flatMap((fn) =>
      [...new Set(keys as string[])].flatMap((key) => stateMember(fn, key)),
    );
    if (!values.length) return;
    if (!path.length) return values.map((item) => ({ node: item }));
    const nested = values.flatMap((item) => c.values(item, path) ?? []);
    return nested.length ? nested : undefined;
  };

  /**
   * A selector hook returns what its selector returns for the store's state.
   */
  const selected = (node: ts.Node, path: readonly string[]) => {
    const value = unwrap(node);
    if (!ts.isCallExpression(value)) return;
    const hook = exportOf(value.expression);
    const index = hook && selectorHooks[hook.module]?.[hook.exported];
    const selector = index === undefined ? undefined : value.arguments[index];
    if (!selector) return;
    // Keep each selector's supplying caller so shared hooks bind per call site.
    const values = (c.values(selector) ?? []).flatMap((item) =>
      item.absent
        ? []
        : selectorFunctions(item.node)
            .map((applied) => applied.fn)
            .flatMap(returnedExpressions)
            .flatMap((returned) =>
              (c.values(returned, path) ?? []).map((value) => ({
                ...value,
                origin: value.origin ?? item.origin,
              })),
            ),
    );
    return values.length ? values : undefined;
  };

  return {
    id: "zustand",

    /**
     * Seed state creator parameters and selector states before ordinary call traversal begins.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          const index = creatorIndex(node);
          const argument = index === undefined ? undefined : node.arguments[index];
          if (argument) {
            stores.set(node, stores.get(node) ?? new Set());
            for (const value of c.values(argument) ?? [])
              if (!value.absent) registerCreator(value.node, node);
          }
        });
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          const hook = exportOf(node.expression);
          const index = hook && selectorHooks[hook.module]?.[hook.exported];
          const [store] = node.arguments;
          const selector = index === undefined ? undefined : node.arguments[index];
          if (!store || !selector) return;
          for (const value of suppliedNodes(selector)) registerSelector(value, store);
        });
    },

    /**
     * Members read from a store's state resolve to the values its state creator returns.
     */
    resolveValue(node, path) {
      const computed = selectedByKey(node, path);
      if (computed) return computed;
      const selection = selected(node, path);
      if (selection) return selection;
      if (!path.length) return;
      const owners = stateOwners(node);
      if (!owners.length) return;
      const values = owners.flatMap((fn) => stateMember(fn, path[0]));
      if (!values.length) return;
      if (path.length === 1) return values.map((value) => ({ node: value }));
      const nested = values.flatMap((value) => c.values(value, path.slice(1)) ?? []);
      return nested.length ? nested : undefined;
    },

    /**
     * Calls to the supplied `set`, `get`, and store API become library boundaries.
     */
    call(node) {
      return inputs.call(node);
    },
  };
}

/**
 * zustand semantics remain an optional analyzer outside the core and language adapter.
 */
export function createZustandAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["zustand"], dependencyRoot, [zustandRules]),
    id: "zustand",
  };
}

/**
 * Standalone analysis reads installed zustand declarations without executing dependency code.
 */
export const zustandAdapter = createZustandAdapter();
