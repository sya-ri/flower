import ts from "typescript";
import { addExecutionContext } from "flower-code-analysis";
import { reactProps, type ReactTarget } from "./props.ts";
import { reactComponents } from "./components.ts";
import { reactContexts } from "./contexts.ts";
import { reactState } from "./state.ts";
import { reactRef, reactRefs, refCurrentValues } from "./refs.ts";
import { reactHocs } from "./hocs.ts";
import { reactLifecycles } from "./lifecycle.ts";
import { reactNavigation } from "./navigation.ts";
import { unrenderedComponents } from "./unrendered.ts";
import {
  createTypeScriptAdapter,
  walk,
  expressionLabel,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { factoryReturns } from "@flower-code-analysis/typescript/rules";

/**
 * Follow imported React APIs and immutable hook returns without interpreting component execution.
 * Unknown callback targets remain explicit gaps rather than inferred implementations.
 */
export function reactRules(c: TypeScriptContext): TypeScriptRule {
  const hocs = reactHocs(c);
  const lifecycles = reactLifecycles(c);
  const recognized = new Set<ts.CallExpression>();
  const eventMethods = new Set([
    "preventDefault",
    "stopPropagation",
    "isDefaultPrevented",
    "isPropagationStopped",
    "persist",
  ]);
  const apis = new Set([
    "use",
    "useState",
    "useReducer",
    "useContext",
    "useRef",
    "useEffect",
    "useLayoutEffect",
    "useInsertionEffect",
    "useMemo",
    "useCallback",
    "useImperativeHandle",
    "useDebugValue",
    "useDeferredValue",
    "useId",
    "useTransition",
    "useSyncExternalStore",
    "useOptimistic",
    "useActionState",
    "useEffectEvent",
    "createContext",
    "createRef",
    "createElement",
    "cloneElement",
    "isValidElement",
    "memo",
    "forwardRef",
    "lazy",
    "startTransition",
    "cache",
  ]);
  const callbacks: Record<string, number[]> = {
    useEffect: [0],
    useLayoutEffect: [0],
    useInsertionEffect: [0],
    useMemo: [0],
    useCallback: [0],
    useImperativeHandle: [1],
    useReducer: [0, 2],
    useOptimistic: [1],
    useActionState: [0],
    useEffectEvent: [0],
    useSyncExternalStore: [0, 1, 2],
    memo: [0, 1],
    forwardRef: [0],
    lazy: [0],
    startTransition: [0],
    cache: [0],
  };

  /**
   * Accept aliases only when their binding cannot be reassigned.
   */
  function immutable(node: ts.VariableDeclaration): boolean {
    return ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.Const);
  }

  /**
   * Identify named imports, namespace members, and constant aliases by their React origin.
   */
  function api(node: ts.Node, seen = new Set<ts.Node>()): string | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return api(node.expression, seen);
    const imported = c.imported(node);
    if (imported?.module === "react" && apis.has(imported.name)) return imported.name;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const root = c.imported(node.expression);
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
      if (
        root?.module === "react" &&
        ["*", "default"].includes(root.name) &&
        name &&
        apis.has(name)
      )
        return name;
    }
    const declaration = c.declaration(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    )
      return api(declaration.initializer, seen);
  }

  /**
   * Recover a hook's returned function through constant aliases and exact tuple positions.
   */
  function returned(
    node: ts.Node,
    seen = new Set<ts.Node>(),
  ): [string, ts.CallExpression] | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isCallExpression(node)) {
      const name = api(node.expression);
      if (name && ["useCallback", "useEffectEvent", "cache"].includes(name)) return [name, node];
    }
    const declaration = c.declaration(node);
    if (!declaration) {
      const values = c.values(node);
      if (values?.length === 1 && values[0].node !== node) return returned(values[0].node, seen);
      return;
    }
    if (
      ts.isVariableDeclaration(declaration) &&
      immutable(declaration) &&
      declaration.initializer
    ) {
      if (ts.isCallExpression(declaration.initializer)) {
        const name = api(declaration.initializer.expression);
        if (name && ["useCallback", "useEffectEvent", "cache"].includes(name))
          return [name, declaration.initializer];
      }
      return returned(declaration.initializer, seen);
    }
    if (
      !ts.isBindingElement(declaration) ||
      declaration.dotDotDotToken ||
      !ts.isArrayBindingPattern(declaration.parent)
    )
      return;
    const binding = declaration.parent;
    const variable = binding.parent;
    if (
      !ts.isVariableDeclaration(variable) ||
      !immutable(variable) ||
      !variable.initializer ||
      !ts.isCallExpression(variable.initializer)
    )
      return;
    const name = api(variable.initializer.expression);
    if (
      binding.elements.indexOf(declaration) === 1 &&
      name &&
      ["useState", "useReducer", "useOptimistic", "useActionState", "useTransition"].includes(name)
    )
      return [name, variable.initializer];
  }

  const components = reactComponents(c, api);
  const states = reactState(c, api);
  const contexts = reactContexts(c, api);

  /**
   * Hook-returned callables retain external runtime identity and supplied reducer implementations.
   */
  function callable(
    node: ts.Node,
    resolve: (node: ts.Node) => ReactTarget[] | undefined,
  ): ReactTarget[] | undefined {
    if (contexts.read(node)) return contexts.values(node, resolve);
    const reference = reactRef(c, node, api);
    if (reference) return [{ target: reference }];
    const result = returned(node);
    if (!result) return;
    const [factory, initializer] = result;
    if (["useCallback", "useEffectEvent", "cache"].includes(factory))
      return initializer.arguments[0] ? resolve(initializer.arguments[0]) : undefined;
    const location = c.location(initializer);
    const boundary = c.addNode("external", `react::${factory} returned function`, initializer, {
      id: `react-return:${location.file}:${location.line}:${location.column}:${factory}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: "react",
        libraryExport: factory,
        returnedFunction: true,
        implementationCaptured: false,
      },
    });
    const reducer = ["useReducer", "useActionState"].includes(factory)
      ? initializer.arguments[0]
      : factory === "useOptimistic"
        ? initializer.arguments[1]
        : undefined;
    if (reducer)
      for (const value of resolve(reducer) ?? [])
        if (!value.origin)
          c.addEdge(
            boundary,
            value.target,
            reducer,
            "callback",
            "inferred",
            "react-hook-return-callback",
          );
    return [{ target: boundary }];
  }

  /**
   * A forwarded JSX prop can originate in a registered router or Redux wrapper.
   */
  function injectedProps(node: ts.Node, path: readonly string[]): ReactTarget[] | undefined {
    return hocs.resolve(node, (value, keys) => props.members(value, keys), path);
  }

  /**
   * The values a `useMemo` call returns are the returns of its source factory.
   */
  function memoized(node: ts.Node) {
    if (!ts.isCallExpression(node) || api(node.expression) !== "useMemo" || !node.arguments[0])
      return;
    const factory = c.declaration(node.arguments[0]) ?? node.arguments[0];
    if (
      ts.isArrowFunction(factory) ||
      ts.isFunctionExpression(factory) ||
      ts.isFunctionDeclaration(factory)
    )
      return factoryReturns(factory);
  }

  const props = reactProps(
    c,
    components.targets,
    callable,
    memoized,
    components.forwardRefs,
    injectedProps,
  );
  const refs = reactRefs(c, props, api, components.targets);
  const navigation = reactNavigation(c, hocs.routes, hocs.component, (node) =>
    hocs.resolve(node, props.members),
  );
  const unrendered = unrenderedComponents(c);

  /**
   * Preserve potential callback execution and distinguish missing application targets from known hooks.
   */
  function callback(
    call: ts.CallExpression,
    argument: ts.Expression | undefined,
    evidence: string,
    required = true,
  ) {
    if (!argument) return;
    if (props.connect(call, argument, evidence)) return;
    if (required)
      c.fragment.unresolved.push({
        from: c.owner(call).id,
        ...c.location(argument),
        expression: expressionLabel(argument).slice(0, 180),
        reason: "react-callback-target",
      });
  }

  return {
    id: "react",
    /**
     * Calls inside components the analyzed sources never render are unreached code.
     */
    unreached(node) {
      return unrendered.unreached(node);
    },
    /**
     * Hook-returned function values retain their implementations when forwarded through source code.
     */
    resolveValue(node, path) {
      const dispatch = !path.length && hocs.dispatchValue(node);
      if (dispatch) return [{ node, target: dispatch }];
      const state = states.resolveValue?.(node, path);
      if (state !== undefined) return state;
      const context = contexts.members(node, path);
      if (context !== undefined) return context;
      const current = refCurrentValues(c, node, path, api);
      if (current !== undefined) return current;
      const returned = memoized(node);
      if (returned?.length) {
        const values = returned.map((value) => c.values(value, path));
        return values.every((value) => value !== undefined)
          ? values.flatMap((value) => value!)
          : undefined;
      }
      if (path.length) return;
      // A prop a wrapper or JSX caller supplies, so calls through it reach the supplied function.
      if (ts.isPropertyAccessExpression(node) || ts.isIdentifier(node)) {
        const injected = hocs.resolve(node, props.members);
        if (injected?.length)
          return injected.map((value) =>
            value.target.properties?.valueAbsent
              ? { node, absent: true }
              : { node, target: value.target, origin: value.origin },
          );
        // Direct prop calls connect through the call hook; other reads receive the supplied values.
        const callee = ts.isCallExpression(node.parent) && node.parent.expression === node;
        const supplied = !callee && props.supplied(node);
        if (supplied && supplied.length) return supplied;
      }
      const declaration = c.binding(node);
      const tuple =
        declaration &&
        ts.isBindingElement(declaration) &&
        ts.isArrayBindingPattern(declaration.parent);
      if (
        !(
          ts.isCallExpression(node) &&
          ["useCallback", "useEffectEvent", "cache"].includes(api(node.expression) ?? "")
        ) &&
        !tuple
      )
        return;
      const values = callable(node, (value) => props.resolve(value));
      return values?.map((value) => ({ node, target: value.target, origin: value.origin }));
    },
    /**
     * Record React provenance and callbacks before generic unresolved-call extraction.
     */
    prepare() {
      contexts.prepare();
      hocs.prepare();
      props.prepare();
      refs.prepare();
      lifecycles.prepare();
      for (const file of c.files) {
        let count = 0;
        walk(file, (node) => {
          if (!ts.isCallExpression(node) || c.target(node.expression)) return;
          const name = api(node.expression);
          if (name) {
            recognized.add(node);
            count++;
            const boundary = c.addNode("external", `react::${name}`, node, {
              id: `library:${c.source(node).projectId}:react:${name}`,
              runtime: "library",
              layer: "library",
              properties: {
                sourceRole: "reference",
                libraryModule: "react",
                libraryExport: name,
                implementationCaptured: false,
              },
            });
            c.addEdge(c.owner(node), boundary, node, "library", "resolved", "react-api");
            for (const index of callbacks[name] ?? [])
              callback(node, node.arguments[index], "react-hook-callback");
            if (
              ["useEffect", "useLayoutEffect", "useInsertionEffect", "useEffectEvent"].includes(
                name,
              ) &&
              node.arguments[0]
            )
              for (const value of props.resolve(node.arguments[0]) ?? [])
                addExecutionContext(value.target, {
                  name: "browser",
                  confidence: "resolved",
                  evidence: "react-client-effect",
                  ...c.location(node),
                });
            if (name === "useState" || name === "createElement")
              callback(node, node.arguments[0], "react-initializer-reference", false);
            return;
          }
          const result = returned(node.expression);
          if (!result) return;
          recognized.add(node);
          count++;
          const [factory, initializer] = result;
          props.connect(node, node.expression, "react-returned-function");
          if (
            ["useReducer", "useActionState", "useCallback", "useEffectEvent", "cache"].includes(
              factory,
            )
          )
            callback(node, initializer.arguments[0], "react-returned-callback");
          else if (factory === "useOptimistic")
            callback(node, initializer.arguments[1], "react-optimistic-reducer");
          else if (factory === "useTransition")
            callback(node, node.arguments[0], "react-transition-callback");
          else if (factory === "useState")
            callback(node, node.arguments[0], "react-state-updater", false);
        });
        if (count)
          c.fragment.diagnostics.push({
            code: "REACT_FRAMEWORK_CALLS",
            file: c.source(file).path,
            message: `${count} calls have explicit React import or immutable hook-return provenance; callback evidence is retained separately.`,
          });
      }
    },
    /**
     * Suppress generic gaps only for calls whose React origin was established during preparation.
     */
    call(node) {
      navigation.call(node);
      const injected = hocs.resolve(node.expression, props.members);
      if (injected && props.connect(node, node.expression, "react-hoc-prop", injected)) return true;
      if (
        contexts.read(node.expression) &&
        props.connect(node, node.expression, "react-context-value")
      )
        return true;
      if (recognized.has(node) || refs.call(node) || props.call(node)) return true;
      const declaration = c.declaration(node.expression);
      if (!declaration || !ts.isMethodSignature(declaration) || !ts.isIdentifier(declaration.name))
        return false;
      const provider = c.declarationProvider(declaration)?.name;
      const synthetic =
        eventMethods.has(declaration.name.text) &&
        ts.isInterfaceDeclaration(declaration.parent) &&
        declaration.parent.name.text === "BaseSyntheticEvent" &&
        provider === "@types/react";
      let container: ts.Node | undefined = declaration.parent;
      while (
        container &&
        !ts.isTypeAliasDeclaration(container) &&
        !ts.isInterfaceDeclaration(container)
      )
        container = container.parent;
      const aria =
        provider === "@react-types/shared" &&
        ["continuePropagation", "stopPropagation"].includes(declaration.name.text) &&
        !!container &&
        ((ts.isTypeAliasDeclaration(container) && container.name.text === "BaseEvent") ||
          (ts.isInterfaceDeclaration(container) && container.name.text === "PressEvent"));
      if (!synthetic && !aria) return false;
      const module = synthetic ? "react" : "@react-types/shared";
      const exported = `${synthetic ? "SyntheticEvent" : (container as ts.TypeAliasDeclaration | ts.InterfaceDeclaration).name.text}.${declaration.name.text}`;
      const boundary = c.addNode("external", `${module}::${exported}`, node, {
        id: `library:${c.source(node).projectId}:${module}:${exported}`,
        runtime: "library",
        layer: "library",
        properties: {
          sourceRole: "reference",
          libraryModule: module,
          libraryExport: exported,
          implementationCaptured: false,
        },
      });
      c.addEdge(c.owner(node), boundary, node, "library", "resolved", "react-event-method");
      return true;
    },
  };
}

/**
 * Analyze React semantics independently of JSX syntax and routing frameworks.
 */
export const reactAdapter = {
  ...createTypeScriptAdapter(
    [reactRules],
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
  ),
  id: "react",
};
