import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import { assignedValues, completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import {
  bindingSource,
  classComponentTarget,
  classDefault,
  classPropsOwner,
  instanceOwner,
  type ReactTarget,
} from "./props.ts";

/**
 * A captured higher-order component registration supplies only the props it owns.
 */
interface Injection {
  /**
   * Verified wrapper kind; attributes are explicit props a source wrapper sets on the forwarded
   * element after spreading its own props.
   */
  kind: "connect" | "withRouter" | "attributes";

  /**
   * The element does not spread its wrapper's props, so a prop it does not set is not supplied by
   * any outer wrapper or caller.
   */
  closed?: boolean;

  /**
   * Registration retained as the caller that supplied the prop.
   */
  origin: NonNullable<ReactTarget["origin"]>;

  /**
   * Function or object form of Redux's second connect argument.
   */
  mapping?: ts.Expression;

  /**
   * A state mapper may inject additional props even when dispatch omits them.
   */
  state?: ts.Expression;
}

/**
 * Captured component and the wrappers supplying its runtime props.
 */
interface WrappedComponent {
  /** Component declaration shared by its registrations. */
  component: ts.Node;
  /** Wrapper chain from the outermost wrapper to the component. */
  chain: Injection[];
}

/**
 * A source higher-order component that renders one input with every prop it receives.
 */
interface Forwarding {
  /** Index of the forwarded component input. */
  parameter: number;
  /** Wrappers the factory applies around the forwarded component, outermost first. */
  chain: Injection[];
}

/**
 * A registration occurrence retains the concrete exported wrapper for JSX lookup.
 */
interface Registration extends WrappedComponent {
  /** Outermost application of the wrapper. */
  node: ts.CallExpression;
  /** Expressions followed while describing the application, including inner applications. */
  traversed: Set<ts.Node>;
}

/**
 * A prop access belongs to one captured component and identifies its member path.
 */
interface PropAccess {
  /** Component declaration whose props are read. */
  component: ts.Node;
  /** Member path beneath the props object. */
  path: string[];
}

/**
 * History v4 methods provided by React Router v5's withRouter wrapper.
 */
const historyMethods = new Set([
  "push",
  "replace",
  "go",
  "goBack",
  "goForward",
  "listen",
  "block",
  "createHref",
]);

/**
 * Recover Redux and router inputs from registered wrappers, not from prop names or annotations.
 */
export function reactHocs(c: TypeScriptContext) {
  const inputs = new Map<ts.Node, Injection[][]>();
  const dispatch = new Set<ts.Declaration>();
  const wrappers = new Set<ts.CallExpression>();
  const forwardings = new Map<ts.SignatureDeclaration, Forwarding | undefined>();
  const uses = new Map<
    NonNullable<ReactTarget["origin"]>,
    Map<ts.Node, (ts.JsxOpeningElement | ts.JsxSelfClosingElement)[]>
  >();

  /**
   * JSX sites rendering a component through a wrapper; a wrapper inside a shared higher-order
   * component is applied to many components, so the component selects its own sites.
   */
  function callersOf(origin: NonNullable<ReactTarget["origin"]>, component: ts.Node) {
    return uses.get(origin)?.get(component) ?? [];
  }
  const routeParameters = new Map<
    ts.SignatureDeclaration,
    ts.JsxOpeningElement | ts.JsxSelfClosingElement
  >();

  /**
   * Check the owner of a named or namespace imported registration.
   */
  function api(node: ts.Expression, module: string, name: string): boolean {
    const direct = c.imported(node);
    if (direct?.module === module && direct.name === name) return true;
    if (!ts.isPropertyAccessExpression(node) || node.name.text !== name) return false;
    const owner = c.imported(node.expression);
    return owner?.module === module && (owner.name === "*" || owner.name === "default");
  }

  /**
   * Describe one wrapper used directly or as an argument to Redux compose.
   */
  function injection(
    node: ts.Expression,
    origin: ts.CallExpression,
    seen = new Set<ts.Node>(),
  ): Injection | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (api(node, "react-router", "withRouter") || api(node, "react-router-dom", "withRouter"))
      return { kind: "withRouter", origin };
    if (ts.isCallExpression(node) && api(node.expression, "react-redux", "connect"))
      return { kind: "connect", origin, mapping: node.arguments[1], state: node.arguments[0] };
    // A connector stored in a const, as ConnectedProps typing requires, wraps the same way.
    const declaration = ts.isIdentifier(node) ? c.declaration(node) : undefined;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
    )
      return injection(declaration.initializer, origin, seen);
  }

  /**
   * Follow immutable component aliases and compose supported wrapper registrations.
   */
  function describe(node: ts.Expression, seen = new Set<ts.Node>()): WrappedComponent | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return describe(node.expression, seen);
    const choices = alternatives(node);
    if (choices) {
      // Every choice applies the inner wrappers they share, such as a connect around the
      // component; the outer ones that differ stay registered at their own call sites.
      const described = choices.map((choice) => describe(choice, new Set(seen)));
      const [first] = described;
      if (!first || !described.every((item) => item?.component === first.component)) return;
      return {
        component: first.component,
        chain: sharedChain(described.map((item) => item!.chain)),
      };
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const wrapper = injection(node.expression, node);
      // Redux compose applies connectors and source higher-order components that forward their
      // first input alike, from the outermost to the innermost.
      const compose =
        ts.isCallExpression(node.expression) &&
        api(node.expression.expression, "redux", "compose") &&
        !node.expression.arguments.some(ts.isSpreadElement)
          ? node.expression.arguments.map((argument) => {
              const injected = injection(argument, node);
              if (injected) return [injected];
              const forwarded = forwarding(argument, new Set(seen));
              return forwarded?.parameter === 0 ? forwarded.chain : undefined;
            })
          : undefined;
      const chain = wrapper
        ? [wrapper]
        : compose?.length && compose.every((item) => item)
          ? compose.flatMap((item) => item!)
          : undefined;
      const wrapped = chain && describe(node.arguments[0], seen);
      if (wrapped) {
        wrappers.add(node);
        return { component: wrapped.component, chain: [...chain, ...wrapped.chain] };
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length) {
      const loaded = lazyLoaded(node, seen);
      if (loaded) return loaded;
    }
    // memo and forwardRef render their component with the props they receive.
    if (
      ts.isCallExpression(node) &&
      node.arguments[0] &&
      (api(node.expression, "react", "memo") || api(node.expression, "react", "forwardRef"))
    )
      return describe(node.arguments[0], seen);
    if (ts.isCallExpression(node) && node.arguments.length) {
      const forwarded = forwarding(node.expression);
      const argument = forwarded && node.arguments[forwarded.parameter];
      const inner = argument && describe(argument, seen);
      if (inner) {
        if (forwarded.chain.length) wrappers.add(node);
        return { component: inner.component, chain: [...forwarded.chain, ...inner.chain] };
      }
    }
    const owner = c.declaration(node) ?? node;
    if (
      ts.isClassLike(owner) ||
      ts.isFunctionDeclaration(owner) ||
      ts.isArrowFunction(owner) ||
      ts.isFunctionExpression(owner)
    )
      return { component: owner, chain: [] };
    if (
      ts.isVariableDeclaration(owner) &&
      owner.initializer &&
      ts.isVariableDeclarationList(owner.parent) &&
      owner.parent.flags & ts.NodeFlags.Const
    )
      return describe(owner.initializer, seen);
    // `export default wrap(Page)` binds an import to the exported expression itself.
    const exported = ts.isIdentifier(node) ? c.binding(node) : undefined;
    if (exported && ts.isExportAssignment(exported) && !exported.isExportEquals)
      return describe(exported.expression, seen);
  }

  /**
   * The values a conditional expression or a reassigned variable may hold, without the `null` or
   * `undefined` a variable starts with before an assignment chooses one.
   */
  function alternatives(node: ts.Expression): ts.Expression[] | undefined {
    if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
    const declaration = ts.isIdentifier(node) ? c.declaration(node) : undefined;
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      declaration.parent.flags & ts.NodeFlags.Const
    )
      return;
    const assigned = assignedValues(c, declaration)?.filter(
      (value) =>
        value.kind !== ts.SyntaxKind.NullKeyword &&
        !(ts.isIdentifier(value) && value.text === "undefined"),
    );
    return assigned?.length ? assigned : undefined;
  }

  /**
   * A source higher-order component renders one of its inputs with every prop it receives,
   * possibly inside supported wrappers such as connect; other shapes remain opaque.
   */
  function forwarding(node: ts.Expression, seen = new Set<ts.Node>()): Forwarding | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) node = node.expression;
    if (ts.isCallExpression(node)) return composition(node, seen);
    // `wide ? compose(a, b) : compose(b)` forwards when every choice forwards the same input.
    if (ts.isConditionalExpression(node)) {
      const choices = [node.whenTrue, node.whenFalse].map((choice) =>
        forwarding(choice, new Set(seen)),
      );
      const [first] = choices;
      return first && choices.every((item) => item?.parameter === first.parameter)
        ? first
        : undefined;
    }
    let declaration: ts.Node | undefined = c.declaration(node) ?? node;
    if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
    ) {
      if (ts.isCallExpression(declaration.initializer))
        return composition(declaration.initializer, seen);
      if (ts.isConditionalExpression(declaration.initializer))
        return forwarding(declaration.initializer, seen);
      declaration = declaration.initializer;
    }
    if (
      !ts.isFunctionDeclaration(declaration) &&
      !ts.isArrowFunction(declaration) &&
      !ts.isFunctionExpression(declaration)
    )
      return;
    const factory = declaration;
    if (forwardings.has(factory)) return forwardings.get(factory);
    // A factory reached again while its own returns are analyzed does not forward through itself.
    forwardings.set(factory, undefined);
    const returned = completeFactoryReturns(factory);
    const results = returned?.map((value) => forwardedReturn(value, factory, seen));
    const [first] = results ?? [];
    const result =
      first && results!.every((item) => item?.parameter === first.parameter) ? first : undefined;
    forwardings.set(factory, result);
    return result;
  }

  /**
   * One return of a higher-order component forwards an input directly, through wrappers, or by
   * passing it to another forwarding component factory.
   */
  function forwardedReturn(
    value: ts.Expression,
    factory: ts.SignatureDeclaration,
    seen: Set<ts.Node>,
  ): Forwarding | undefined {
    /**
     * Index of the factory parameter a node refers to, or -1.
     */
    const input = (node: ts.Node) => {
      const binding = c.binding(node);
      return binding && ts.isParameter(binding) && binding.parent === factory
        ? factory.parameters.indexOf(binding)
        : -1;
    };
    if (ts.isCallExpression(value)) {
      const nested = forwarding(value.expression, new Set(seen));
      const argument = nested && value.arguments[nested.parameter];
      const parameter = argument ? input(argument) : -1;
      if (nested && parameter >= 0) return { parameter, chain: nested.chain };
    }
    const wrapped = describe(value);
    const rendered = wrapped && renderedInput(wrapped.component, input);
    return (
      rendered && { parameter: rendered.parameter, chain: [...wrapped.chain, ...rendered.chain] }
    );
  }

  /**
   * The factory input that a component renders while spreading all of its own props, with the
   * router values its element supplies explicitly from React Router hooks.
   */
  function renderedInput(
    component: ts.Node,
    input: (node: ts.Node) => number,
  ): Forwarding | undefined {
    const props = componentProps(component);
    if (!ts.isClassLike(component) && !props) return;
    let rendered: Forwarding | undefined;
    // An input rendered without the component's props, such as `<Page />` or an alias of the
    // input inside other wrappers, still renders that input with only the props it sets.
    let closed: Forwarding | undefined;
    walk(component, (node) => {
      if (
        !rendered &&
        !closed &&
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        !node.attributes.properties.some(
          (attribute) =>
            ts.isJsxSpreadAttribute(attribute) && spreadsProps(attribute, component, props),
        )
      ) {
        const tag = renderedTag(node.tagName, input);
        if (tag)
          closed = {
            parameter: tag.parameter,
            chain: [{ kind: "attributes", origin: node, closed: true }, ...tag.chain],
          };
      }
      if (rendered || !ts.isJsxSpreadAttribute(node) || !spreadsProps(node, component, props))
        return;
      const element = node.parent.parent;
      if (!ts.isJsxSelfClosingElement(element) && !ts.isJsxOpeningElement(element)) return;
      const parameter = input(element.tagName);
      if (parameter < 0) return;
      const properties = element.attributes.properties;
      const later = properties.slice(properties.indexOf(node) + 1);
      const history = later.find(
        (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === "history",
      );
      const supplied =
        history &&
        ts.isJsxAttribute(history) &&
        history.initializer &&
        ts.isJsxExpression(history.initializer) &&
        history.initializer.expression &&
        routerHook(history.initializer.expression, "useHistory");
      const explicit = later.some(ts.isJsxAttribute);
      rendered = {
        parameter,
        chain: [
          ...(explicit ? [{ kind: "attributes" as const, origin: element }] : []),
          ...(supplied ? [{ kind: "withRouter" as const, origin: element }] : []),
        ],
      };
    });
    return rendered ?? closed;
  }

  /**
   * The factory input a JSX tag renders: the input itself, a const holding it, a wrapper applied to
   * it, or a conditional whose choices all render it.
   */
  function renderedTag(
    tag: ts.Node,
    input: (node: ts.Node) => number,
    seen = new Set<ts.Node>(),
  ): Forwarding | undefined {
    if (seen.has(tag)) return;
    seen.add(tag);
    while (ts.isParenthesizedExpression(tag) || ts.isAsExpression(tag)) tag = tag.expression;
    const parameter = input(tag);
    if (parameter >= 0) return { parameter, chain: [] };
    if (ts.isConditionalExpression(tag)) {
      const choices = [tag.whenTrue, tag.whenFalse].map((choice) =>
        renderedTag(choice, input, seen),
      );
      const [first] = choices;
      if (!first || !choices.every((item) => item?.parameter === first.parameter)) return;
      return { parameter: first.parameter, chain: sharedChain(choices.map((item) => item!.chain)) };
    }
    if (ts.isCallExpression(tag) && tag.arguments.length) {
      const injected = tag.arguments.length === 1 ? injection(tag.expression, tag) : undefined;
      const forwarded = injected ? undefined : forwarding(tag.expression);
      const argument = tag.arguments[injected ? 0 : (forwarded?.parameter ?? -1)];
      const inner = argument && renderedTag(argument, input, seen);
      if (inner && (injected || forwarded))
        return {
          parameter: inner.parameter,
          chain: [...(injected ? [injected] : forwarded!.chain), ...inner.chain],
        };
      return;
    }
    const declaration = ts.isIdentifier(tag) ? c.declaration(tag) : undefined;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
    )
      return renderedTag(declaration.initializer, input, seen);
  }

  /**
   * The inner wrappers every chain ends with, which apply whichever choice runs.
   */
  function sharedChain(chains: readonly Injection[][]): Injection[] {
    const [first] = chains;
    let shared = first.length;
    for (const chain of chains)
      for (let index = 1; index <= shared; index++) {
        const [mine, theirs] = [chain.at(-index), first.at(-index)];
        if (!mine || mine.origin !== theirs!.origin || mine.kind !== theirs!.kind) {
          shared = index - 1;
          break;
        }
      }
    return first.slice(first.length - shared);
  }

  /**
   * The props parameter of a function component; class components read `this.props`.
   */
  function componentProps(component: ts.Node): ts.ParameterDeclaration | undefined {
    return ts.isArrowFunction(component) ||
      ts.isFunctionExpression(component) ||
      ts.isFunctionDeclaration(component)
      ? component.parameters[0]
      : undefined;
  }

  /**
   * A spread of the component's whole props object, including one behind a type assertion.
   */
  function spreadsProps(
    node: ts.JsxSpreadAttribute,
    component: ts.Node,
    props: ts.ParameterDeclaration | undefined,
  ): boolean {
    let expression = node.expression;
    while (
      ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isNonNullExpression(expression)
    )
      expression = expression.expression;
    return props
      ? c.binding(expression) === props
      : !!classPropsOwner(expression) && classPropsOwner(expression) === component;
  }

  /**
   * A value returned by a React Router hook, called directly or stored in a const.
   */
  function routerHook(node: ts.Expression, name: string): boolean {
    const declaration = ts.isIdentifier(node) ? c.declaration(node) : undefined;
    const value =
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
        ? declaration.initializer
        : node;
    return (
      !!value &&
      ts.isCallExpression(value) &&
      (api(value.expression, "react-router", name) ||
        api(value.expression, "react-router-dom", name))
    );
  }

  /**
   * compose(f, g)(C) and pipe(g, f)(C) forward when every composed factory forwards its first input;
   * compose() with no factory returns its input unchanged.
   */
  function composition(call: ts.CallExpression, seen: Set<ts.Node>): Forwarding | undefined {
    const order = api(call.expression, "redux", "compose") ? "compose" : composer(call.expression);
    if (!order || call.arguments.some(ts.isSpreadElement)) return;
    const parts = call.arguments.map((argument) => forwarding(argument, new Set(seen)));
    if (!parts.every((part) => part?.parameter === 0)) return;
    const outermostFirst = order === "compose" ? parts : [...parts].reverse();
    return { parameter: 0, chain: outermostFirst.flatMap((part) => part!.chain) };
  }

  /**
   * Recognize a source function composer by its reduction shape, not by its name.
   */
  function composer(node: ts.Expression): "compose" | "pipe" | undefined {
    const outer = mapper(node);
    const [functions] = outer?.parameters ?? [];
    if (!outer || !functions?.dotDotDotToken || outer.parameters.length !== 1) return;
    const [inner] = completeFactoryReturns(outer) ?? [];
    if (!inner || (!ts.isArrowFunction(inner) && !ts.isFunctionExpression(inner))) return;
    const [initial] = inner.parameters;
    const [reduction] = completeFactoryReturns(inner) ?? [];
    if (
      !initial ||
      !reduction ||
      !ts.isCallExpression(reduction) ||
      !ts.isPropertyAccessExpression(reduction.expression) ||
      c.binding(reduction.arguments[1] ?? reduction) !== initial
    )
      return;
    const method = reduction.expression.name.text;
    const step = reduction.arguments[0];
    if (
      !step ||
      (!ts.isArrowFunction(step) && !ts.isFunctionExpression(step)) ||
      step.parameters.length !== 2
    )
      return;
    const [accumulator, applied] = step.parameters;
    const [body] = completeFactoryReturns(step) ?? [];
    if (
      !body ||
      !ts.isCallExpression(body) ||
      c.binding(body.expression) !== applied ||
      body.arguments.length !== 1 ||
      c.binding(body.arguments[0]) !== accumulator
    )
      return;
    let receiver: ts.Expression = reduction.expression.expression;
    let reversed = method === "reduceRight";
    if (method !== "reduce" && method !== "reduceRight") return;
    // [...fns].reverse() applies the functions from the right, as compose does.
    if (
      ts.isCallExpression(receiver) &&
      ts.isPropertyAccessExpression(receiver.expression) &&
      receiver.expression.name.text === "reverse"
    ) {
      reversed = !reversed;
      receiver = receiver.expression.expression;
      if (
        ts.isArrayLiteralExpression(receiver) &&
        receiver.elements.length === 1 &&
        ts.isSpreadElement(receiver.elements[0])
      )
        receiver = receiver.elements[0].expression;
    }
    if (c.binding(receiver) !== functions) return;
    return reversed ? "compose" : "pipe";
  }

  /**
   * A source loader wrapper renders a literal dynamic import's default export with every prop it
   * receives, as React.lazy and @loadable/component do; other wrapper shapes remain opaque.
   */
  function lazyLoaded(call: ts.CallExpression, seen: Set<ts.Node>): WrappedComponent | undefined {
    const loader = mapper(call.arguments[0]);
    const returned = loader && completeFactoryReturns(loader);
    if (returned?.length !== 1) return;
    const exported = importedDefault(returned[0]);
    if (!exported) return;
    if (
      !api(call.expression, "react", "lazy") &&
      !api(call.expression, "@loadable/component", "default")
    ) {
      const factory = mapper(call.expression);
      const components = factory && completeFactoryReturns(factory);
      if (!components?.length || !components.every((component) => forwardsProps(component))) return;
    }
    return describe(exported, seen);
  }

  /**
   * Default export selected by `import("./x")` or `import("./x").then((module) => module.default)`.
   */
  function importedDefault(node: ts.Expression): ts.Expression | undefined {
    while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
    if (!ts.isCallExpression(node)) return;
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword)
      return c.moduleExportValue(node, "default");
    if (
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "then" ||
      !ts.isCallExpression(node.expression.expression) ||
      node.expression.expression.expression.kind !== ts.SyntaxKind.ImportKeyword
    )
      return;
    const mapped = mapper(node.arguments[0]);
    const [module] = mapped?.parameters ?? [];
    const [value] = (mapped && completeFactoryReturns(mapped)) ?? [];
    return module &&
      value &&
      ts.isPropertyAccessExpression(value) &&
      value.name.text === "default" &&
      ts.isIdentifier(value.expression) &&
      c.binding(value.expression) === module
      ? c.moduleExportValue(node.expression.expression, "default")
      : undefined;
  }

  /**
   * A component forwards its props when it renders an element spreading all of them.
   */
  function forwardsProps(component: ts.Node): boolean {
    const props = componentProps(component);
    if (!ts.isClassLike(component) && !props) return false;
    let found = false;
    walk(component, (node) => {
      if (!found && ts.isJsxSpreadAttribute(node)) found = spreadsProps(node, component, props);
    });
    return found;
  }

  /**
   * Read a mapDispatch function's signature or leave object and opaque forms distinct.
   */
  function mapper(node: ts.Expression): ts.SignatureDeclaration | undefined {
    let declaration: ts.Node = c.declaration(node) ?? node;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer)
      declaration = declaration.initializer;
    if (
      ts.isFunctionDeclaration(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isArrowFunction(declaration)
    )
      return declaration;
  }

  /**
   * A JSX site sets neither the prop nor a spread that could carry it.
   */
  function omits(site: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string): boolean {
    return site.attributes.properties.every(
      (attribute) => !ts.isJsxSpreadAttribute(attribute) && attribute.name.getText() !== name,
    );
  }

  /**
   * A class's defaultProps or a destructuring default can supply a prop its callers omit.
   */
  function defaulted(component: ts.Node, name: string): boolean {
    if (ts.isClassLike(component)) return classDefault(component, name);
    const [props] = ts.isFunctionLike(component) ? component.parameters : [];
    return (
      !!props &&
      (!!props.initializer ||
        (ts.isObjectBindingPattern(props.name) &&
          props.name.elements.some(
            (element) =>
              !!element.initializer && (element.propertyName ?? element.name).getText() === name,
          )))
    );
  }

  /**
   * A connect state mapper supplies the prop, or may: only a source mapper whose every returned
   * object leaves the member out is known not to.
   */
  function mappedState(
    wrapper: Injection,
    name: string,
    members: (node: ts.Node, path: readonly string[]) => ReactTarget[] | null | undefined,
  ): boolean {
    if (!wrapper.state || wrapper.state.kind === ts.SyntaxKind.NullKeyword) return false;
    const factory = stateMapper(wrapper.state);
    const objects = factory && completeFactoryReturns(factory);
    return !objects?.length || objects.some((value) => members(value, [name]) !== null);
  }

  /**
   * A mapState function, including a memoized selector whose last argument computes its result.
   */
  function stateMapper(node: ts.Expression): ts.SignatureDeclaration | undefined {
    const direct = mapper(node);
    if (direct) return direct;
    let value: ts.Node = c.declaration(node) ?? node;
    if (ts.isVariableDeclaration(value) && value.initializer) value = value.initializer;
    if (ts.isExportAssignment(value)) value = value.expression;
    if (
      !ts.isCallExpression(value) ||
      !(
        api(value.expression, "reselect", "createSelector") ||
        api(value.expression, "@reduxjs/toolkit", "createSelector")
      )
    )
      return;
    const result = value.arguments.at(-1);
    return result && mapper(result);
  }

  /**
   * A mapDispatch function, including one returned by a source factory call such as `map(action)`.
   */
  function dispatchMapper(node: ts.Expression): ts.SignatureDeclaration | undefined {
    const direct = mapper(node);
    if (direct || !ts.isCallExpression(node)) return direct;
    const factory = mapper(node.expression);
    const returned = factory && completeFactoryReturns(factory);
    return returned?.length === 1 ? mapper(returned[0]) : undefined;
  }

  /**
   * Components each React Router route renders, directly or through a render function.
   */
  const routes = new Map<ts.JsxOpeningElement | ts.JsxSelfClosingElement, GraphNode[]>();

  /**
   * Keep library signatures as runtime boundaries with the same evidence model as other React values.
   */
  function boundary(node: ts.Node, module: string, exported: string) {
    return c.addNode("external", `${module}::${exported}`, node, {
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
  }

  /**
   * Return the owning component and prop path for class or function component reads.
   */
  function propAccess(node: ts.Node): PropAccess | undefined {
    const path: string[] = [];
    let root = node;
    while (ts.isPropertyAccessExpression(root)) {
      const owner = classPropsOwner(root);
      if (owner) return { component: owner, path };
      path.unshift(root.name.text);
      root = root.expression;
    }
    const binding = c.binding(root);
    if (
      binding &&
      ts.isParameter(binding) &&
      ts.isFunctionLike(binding.parent) &&
      binding.parent.parameters[0] === binding
    )
      return { component: binding.parent, path };
    const source = binding && ts.isBindingElement(binding) && bindingSource(binding);
    if (source) {
      const { container, path: keys } = source;
      if (
        ts.isParameter(container) &&
        ts.isFunctionLike(container.parent) &&
        container.parent.parameters[0] === container
      )
        return { component: container.parent, path: [...keys, ...path] };
      // const { onSave } = this.props, or the same pattern over a function component's props.
      if (
        ts.isVariableDeclaration(container) &&
        container.initializer &&
        ts.isVariableDeclarationList(container.parent) &&
        container.parent.flags & ts.NodeFlags.Const
      ) {
        const owner =
          container.initializer.kind === ts.SyntaxKind.ThisKeyword &&
          keys[0] === "props" &&
          instanceOwner(container.initializer);
        if (owner) return { component: owner, path: [...keys.slice(1), ...path] };
        const inner = propAccess(container.initializer);
        if (inner) return { component: inner.component, path: [...inner.path, ...keys, ...path] };
      }
    }
  }

  /**
   * Retain registration ownership of all three React Router v5 render props.
   */
  function routerInputs(node: NonNullable<ReactTarget["origin"]>) {
    for (const name of ["history", "location", "match"])
      c.addEdge(
        c.owner(node),
        boundary(node, "react-router", `RouteComponentProps.${name}`),
        node,
        "reference",
        "inferred",
        "react-router-injected-prop",
      );
  }

  /**
   * Find a supplied JSX property unless a later opaque spread can replace it.
   */
  function attribute(
    site: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
    name: string,
  ): ts.Expression | undefined {
    for (const attr of [...site.attributes.properties].reverse()) {
      if (ts.isJsxSpreadAttribute(attr)) return;
      if (attr.name.getText() !== name) continue;
      return attr.initializer && ts.isJsxExpression(attr.initializer)
        ? attr.initializer.expression
        : undefined;
    }
  }

  /**
   * Link component registrations and render-function children using the router's supplied values.
   */
  function registerRoute(site: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
    const component = attribute(site, "component");
    if (component) {
      // A route table read in a callback renders each entry's component.
      const rendered = renderedComponents(component);
      if (!rendered.length) return;
      for (const wrapped of rendered) {
        const earlier = inputs.get(wrapped.component) ?? [];
        const wrapper = wrapped.chain[0]?.origin;
        const candidates =
          wrapper && !callersOf(wrapper, wrapped.component).length
            ? earlier.filter((chain) => chain[0].origin !== wrapper)
            : earlier;
        inputs.set(wrapped.component, [
          ...candidates,
          [{ kind: "withRouter", origin: site }, ...wrapped.chain],
        ]);
        const target = classComponentTarget(c, wrapped.component) ?? c.target(wrapped.component);
        if (target) {
          c.addEdge(c.owner(site), target, site, "reference", "inferred", "react-router-component");
          routes.set(site, [...(routes.get(site) ?? []), target]);
        }
      }
      routerInputs(site);
      return;
    }
    const callback = attribute(site, "render") ?? attribute(site, "children");
    const children =
      ts.isJsxOpeningElement(site) && ts.isJsxElement(site.parent) ? site.parent.children : [];
    const child = children.find(ts.isJsxExpression);
    const expression =
      callback ?? (child && ts.isJsxExpression(child) ? child.expression : undefined);
    const handler = expression && mapper(expression);
    if (!handler?.parameters[0]) return;
    routeParameters.set(handler, site);
    const target = c.target(handler);
    if (target)
      c.addEdge(c.owner(site), target, site, "callback", "inferred", "react-router-render");
    routerInputs(site);
  }

  /**
   * A route render function that spreads its props into an element forwards the router's values.
   */
  function forwardedRoute(site: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
    for (const attribute of site.attributes.properties) {
      if (!ts.isJsxSpreadAttribute(attribute)) continue;
      const binding = c.binding(attribute.expression);
      if (!binding || !ts.isParameter(binding) || !ts.isFunctionLike(binding.parent)) continue;
      const route = routeParameters.get(binding.parent);
      if (route && binding.parent.parameters[0] === binding) return route;
    }
  }

  /**
   * Components chosen from captured values, such as a route table; each known one receives the props.
   */
  function renderedComponents(tag: ts.Expression): WrappedComponent[] {
    const direct = describe(tag);
    if (direct) return [direct];
    const listed = tableComponents(tag);
    if (listed) return listed;
    return (c.values(tag) ?? [])
      .map((value) => (value.absent ? undefined : describe(value.node as ts.Expression)))
      .filter((value) => value !== undefined);
  }

  /**
   * `const { component: Page } = entry` reads one member of each captured table entry. Describing the
   * member expression keeps a wrapper call, such as a lazy loader, instead of its shared return value.
   */
  function tableComponents(tag: ts.Expression): WrappedComponent[] | undefined {
    const binding = c.binding(tag);
    if (
      !binding ||
      !ts.isBindingElement(binding) ||
      binding.dotDotDotToken ||
      !ts.isObjectBindingPattern(binding.parent)
    )
      return;
    const owner = binding.parent.parent;
    const key = binding.propertyName ?? binding.name;
    // A callback parameter such as `({ component }) => …` receives each entry it is called with.
    const container = ts.isVariableDeclaration(owner)
      ? owner.initializer
      : ts.isParameter(owner)
        ? owner
        : undefined;
    if (!container || (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key))) return;
    const entries = c.values(container);
    const members = entries?.map((entry) => {
      if (entry.absent || !ts.isObjectLiteralExpression(entry.node)) return;
      const member = entry.node.properties.find(
        (property) =>
          (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
          property.name.text === key.text,
      );
      if (!member || entry.node.properties.some(ts.isSpreadAssignment)) return;
      if (ts.isPropertyAssignment(member)) return describe(member.initializer);
      if (ts.isShorthandPropertyAssignment(member)) return describe(member.name);
    });
    // Each listed component receives the forwarded props, so unknown entries only stay unregistered.
    const known = members?.filter((member) => member !== undefined);
    return known?.length ? known : undefined;
  }

  /**
   * Only methods actually supplied by the router are callable boundaries.
   */
  function history(node: ts.Node, path: readonly string[]) {
    if (path[0] === "history" && path.length === 2 && historyMethods.has(path[1]))
      return boundary(node, "@types/history", `History.${path[1]}`);
  }

  return {
    routes,
    /**
     * The component a route table lists, through the wrappers that describe it.
     */
    component(node: ts.Expression) {
      const wrapped = describe(node);
      return wrapped && (classComponentTarget(c, wrapped.component) ?? c.target(wrapped.component));
    },
    /**
     * Index captured registrations and avoid treating a nested wrapper as a second independent mount.
     */
    prepare() {
      const registrations: Registration[] = [];
      const jsx: (ts.JsxOpeningElement | ts.JsxSelfClosingElement)[] = [];
      for (const file of c.files)
        walk(file, (node) => {
          if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) jsx.push(node);
          if (!ts.isCallExpression(node)) return;
          // react-redux passes its dispatch to every mapDispatch, whatever component it wraps.
          const mapping = api(node.expression, "react-redux", "connect") && node.arguments[1];
          const parameter = mapping && dispatchMapper(mapping)?.parameters[0];
          if (parameter) dispatch.add(parameter);
          if (node.arguments.length !== 1) return;
          const traversed = new Set<ts.Node>();
          const wrapper = describe(node, traversed);
          if (wrapper?.chain.length) registrations.push({ node, ...wrapper, traversed });
        });
      const nested = new Set(
        registrations.flatMap(({ node, chain }) =>
          chain.filter((item) => item.origin !== node).map((item) => item.origin),
        ),
      );
      const registered = new Map(registrations.map((item) => [item.node as ts.Node, item]));
      const inner = new Set(
        registrations.flatMap(({ node, component, traversed }) =>
          [...traversed].filter(
            (item) => item !== node && registered.get(item)?.component === component,
          ),
        ),
      );
      for (const site of jsx) {
        if (ts.isJsxNamespacedName(site.tagName)) continue;
        const wrapped = describe(site.tagName);
        const wrapper = wrapped?.chain[0]?.origin;
        if (!wrapper) continue;
        const component = wrapped.component;
        const sites = uses.get(wrapper) ?? new Map();
        sites.set(component, [...(sites.get(component) ?? []), site]);
        uses.set(wrapper, sites);
        const target = classComponentTarget(c, component) ?? c.target(component);
        if (target)
          c.addEdge(c.owner(site), target, site, "reference", "inferred", "react-hoc-component");
      }
      for (const { node, component, chain } of registrations) {
        if (nested.has(node) && ts.isCallExpression(node.parent) && wrappers.has(node.parent))
          continue;
        // An application wrapped again, directly or through a const, mounts through the outer
        // registration unless JSX renders it on its own.
        if (inner.has(node) && !callersOf(chain[0].origin, component).length) continue;
        const candidates = inputs.get(component) ?? [];
        candidates.push(chain);
        inputs.set(component, candidates);
        for (const wrapper of chain)
          if (wrapper.kind === "withRouter") routerInputs(wrapper.origin);
      }
      for (const site of jsx)
        if (
          !ts.isJsxNamespacedName(site.tagName) &&
          (api(site.tagName, "react-router", "Route") ||
            api(site.tagName, "react-router-dom", "Route"))
        )
          registerRoute(site);
      for (const site of jsx) {
        if (ts.isJsxNamespacedName(site.tagName)) continue;
        const route = forwardedRoute(site);
        if (!route) continue;
        for (const wrapped of renderedComponents(site.tagName)) {
          inputs.set(wrapped.component, [
            ...(inputs.get(wrapped.component) ?? []),
            [{ kind: "withRouter", origin: route }, ...wrapped.chain],
          ]);
          const target = classComponentTarget(c, wrapped.component) ?? c.target(wrapped.component);
          if (target) {
            c.addEdge(
              c.owner(site),
              target,
              site,
              "reference",
              "inferred",
              "react-router-component",
            );
            routes.set(route, [...(routes.get(route) ?? []), target]);
          }
        }
      }
    },

    /**
     * The source value solver carries a registered Redux dispatcher through application helpers.
     */
    dispatchValue(node: ts.Node) {
      const binding = c.binding(node);
      return binding && dispatch.has(binding) ? boundary(node, "redux", "Dispatch") : undefined;
    },

    /**
     * Resolve injected values only when all captured wrappers provide evidence.
     */
    resolve(
      node: ts.Node,
      members: (node: ts.Node, path: readonly string[]) => ReactTarget[] | null | undefined,
      tail: readonly string[] = [],
    ): ReactTarget[] | undefined {
      const dispatcher = !tail.length && this.dispatchValue(node);
      if (dispatcher) return [{ target: dispatcher }];
      const property = propAccess(node);
      if (!property) return;
      const path = [...property.path, ...tail];
      if (!path.length) return;
      const rendered =
        ts.isFunctionLike(property.component) && routeParameters.get(property.component);
      if (rendered) {
        const target = history(node, path);
        return target ? [{ target, origin: rendered }] : undefined;
      }
      const chains = inputs.get(property.component);
      if (!chains?.length) return;
      const values: ReactTarget[] = [];
      for (const chain of chains) {
        const sites = callersOf(chain[0].origin, property.component);
        const callers = sites.length ? sites : undefined;
        let found = false;
        for (const wrapper of [...chain].reverse()) {
          if (wrapper.kind === "withRouter") {
            const target = history(node, path);
            if (target) {
              values.push(...(callers ?? [wrapper.origin]).map((origin) => ({ target, origin })));
              found = true;
              break;
            }
            continue;
          }
          if (wrapper.kind === "attributes") {
            if (
              !ts.isJsxOpeningElement(wrapper.origin) &&
              !ts.isJsxSelfClosingElement(wrapper.origin)
            )
              continue;
            const [key, ...rest] = path;
            const value = attribute(wrapper.origin, key);
            if (!value && wrapper.closed) return;
            if (!value) continue;
            const supplied = members(value, rest);
            if (!supplied?.length) return;
            values.push(
              ...supplied.map((item) => ({ ...item, origin: item.origin ?? wrapper.origin })),
            );
            found = true;
            break;
          }
          if (wrapper.mapping && wrapper.mapping.kind !== ts.SyntaxKind.NullKeyword) {
            const factory = dispatchMapper(wrapper.mapping);
            const objects = factory ? completeFactoryReturns(factory) : [wrapper.mapping];
            if (!objects?.length) return;
            const mapped = objects.map((value) => members(value, path));
            if (!mapped.every((value) => value === null)) {
              if (!mapped.every((value) => value?.length)) return;
              for (const value of mapped.flatMap((item) => item!))
                values.push(
                  ...(callers ?? [wrapper.origin]).map((origin) => ({ ...value, origin })),
                );
              found = true;
              break;
            }
          }
          // Dispatch props override state props, which a source state mapper returns.
          const state = wrapper.state && stateMapper(wrapper.state);
          const mapped =
            state && completeFactoryReturns(state)?.map((value) => members(value, path));
          if (mapped?.length && mapped.every((value) => value?.length)) {
            for (const value of mapped.flatMap((item) => item!))
              values.push(...(callers ?? [wrapper.origin]).map((origin) => ({ ...value, origin })));
            found = true;
            break;
          }
        }
        // Props the outermost wrapper's JSX callers pass through it to the component. A caller
        // that leaves the prop out supplies no value, unless a default or a state mapper could.
        if (!found && callers) {
          const [key, ...rest] = path;
          const omittable =
            !rest.length &&
            !defaulted(property.component, key) &&
            chain.every((wrapper) => !mappedState(wrapper, key, members));
          const supplied = callers.map((caller) => {
            const value = attribute(caller, key);
            if (value) return members(value, rest);
            return omittable && omits(caller, key) ? null : undefined;
          });
          if (supplied.every((value) => value === null || value?.length)) {
            const location = c.location(node);
            for (const [index, caller] of callers.entries())
              values.push(
                ...(supplied[index]?.map((value) => ({
                  ...value,
                  origin: value.origin ?? caller,
                })) ?? [
                  {
                    target: c.addNode("function", `${key} omitted`, node, {
                      id: `react-hoc-absent:${location.file}:${location.line}:${location.column}`,
                      properties: {
                        display: "detail",
                        sourceRole: "reference",
                        valueAbsent: true,
                        valueUndefined: true,
                        implementationCaptured: false,
                      },
                    }),
                    origin: caller,
                  },
                ]),
              );
            found = true;
          }
        }
        if (!found) return;
      }
      return values;
    },
  };
}
