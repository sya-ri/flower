import ts from "typescript";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import { classComponentTarget, classPropsOwner, type ReactTarget } from "./props.ts";

/**
 * A captured higher-order component registration supplies only the props it owns.
 */
interface Injection {
  /**
   * Verified wrapper kind.
   */
  kind: "connect" | "withRouter";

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
 * A registration occurrence retains the concrete exported wrapper for JSX lookup.
 */
interface Registration extends WrappedComponent {
  /** Outermost application of the wrapper. */
  node: ts.CallExpression;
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
  const uses = new Map<
    NonNullable<ReactTarget["origin"]>,
    (ts.JsxOpeningElement | ts.JsxSelfClosingElement)[]
  >();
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
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const wrapper = injection(node.expression, node);
      const compose =
        ts.isCallExpression(node.expression) && api(node.expression.expression, "redux", "compose")
          ? node.expression.arguments.map((argument) => injection(argument, node))
          : undefined;
      const chain = wrapper
        ? [wrapper]
        : compose?.length && compose.every((item) => item)
          ? (compose as Injection[])
          : undefined;
      const wrapped = chain && describe(node.arguments[0], seen);
      if (wrapped) {
        wrappers.add(node);
        return { component: wrapped.component, chain: [...chain, ...wrapped.chain] };
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const loaded = lazyLoaded(node, seen);
      if (loaded) return loaded;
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
  }

  /**
   * A source loader wrapper renders a literal dynamic import's default export with every prop it
   * receives, as React.lazy does; other wrapper shapes remain opaque.
   */
  function lazyLoaded(call: ts.CallExpression, seen: Set<ts.Node>): WrappedComponent | undefined {
    const loader = mapper(call.arguments[0]);
    const returned = loader && completeFactoryReturns(loader);
    if (returned?.length !== 1) return;
    const exported = importedDefault(returned[0]);
    const factory = mapper(call.expression);
    if (!exported || !factory) return;
    const components = completeFactoryReturns(factory);
    if (!components?.length || !components.every((component) => forwardsProps(component))) return;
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
    const props =
      ts.isArrowFunction(component) || ts.isFunctionExpression(component)
        ? component.parameters[0]
        : undefined;
    if (!ts.isClassLike(component) && !props) return false;
    let found = false;
    walk(component, (node) => {
      if (found || !ts.isJsxSpreadAttribute(node)) return;
      found = props
        ? c.binding(node.expression) === props
        : !!classPropsOwner(node.expression) && classPropsOwner(node.expression) === component;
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
    if (
      binding &&
      ts.isBindingElement(binding) &&
      !binding.dotDotDotToken &&
      ts.isObjectBindingPattern(binding.parent)
    ) {
      const container = binding.parent.parent;
      const key = binding.propertyName ?? binding.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return;
      if (
        ts.isParameter(container) &&
        ts.isFunctionLike(container.parent) &&
        container.parent.parameters[0] === container
      )
        return { component: container.parent, path: [key.text, ...path] };
      // const { onSave } = this.props, or the same pattern over a function component's props.
      if (
        ts.isVariableDeclaration(container) &&
        container.initializer &&
        ts.isVariableDeclarationList(container.parent) &&
        container.parent.flags & ts.NodeFlags.Const
      ) {
        const source = propAccess(container.initializer);
        if (source)
          return { component: source.component, path: [...source.path, key.text, ...path] };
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
      const wrapped = describe(component);
      if (!wrapped) return;
      const earlier = inputs.get(wrapped.component) ?? [];
      const wrapper = wrapped.chain[0]?.origin;
      const candidates =
        wrapper && !uses.get(wrapper)?.length
          ? earlier.filter((chain) => chain[0].origin !== wrapper)
          : earlier;
      inputs.set(wrapped.component, [
        ...candidates,
        [{ kind: "withRouter", origin: site }, ...wrapped.chain],
      ]);
      const target = classComponentTarget(c, wrapped.component) ?? c.target(wrapped.component);
      if (target)
        c.addEdge(c.owner(site), target, site, "reference", "inferred", "react-router-component");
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
   * Components chosen from captured values, such as a route table, are accepted only when all are known.
   */
  function renderedComponents(tag: ts.Expression): WrappedComponent[] {
    const direct = describe(tag);
    if (direct) return [direct];
    const listed = tableComponents(tag);
    if (listed) return listed;
    const values = c.values(tag);
    const described = values?.map((value) =>
      value.absent ? undefined : describe(value.node as ts.Expression),
    );
    return described?.length && described.every((value) => value)
      ? (described as WrappedComponent[])
      : [];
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
    const container = binding.parent.parent;
    const key = binding.propertyName ?? binding.name;
    if (
      !ts.isVariableDeclaration(container) ||
      !container.initializer ||
      (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key))
    )
      return;
    const entries = c.values(container.initializer);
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
    return members?.length && members.every((member) => member)
      ? (members as WrappedComponent[])
      : undefined;
  }

  /**
   * Only methods actually supplied by the router are callable boundaries.
   */
  function history(node: ts.Node, path: readonly string[]) {
    if (path[0] === "history" && path.length === 2 && historyMethods.has(path[1]))
      return boundary(node, "@types/history", `History.${path[1]}`);
  }

  return {
    /**
     * Index captured registrations and avoid treating a nested wrapper as a second independent mount.
     */
    prepare() {
      const registrations: Registration[] = [];
      const jsx: (ts.JsxOpeningElement | ts.JsxSelfClosingElement)[] = [];
      for (const file of c.files)
        walk(file, (node) => {
          if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) jsx.push(node);
          if (!ts.isCallExpression(node) || node.arguments.length !== 1) return;
          const wrapper = describe(node);
          if (wrapper?.chain.length) registrations.push({ node, ...wrapper });
        });
      const nested = new Set(
        registrations.flatMap(({ node, chain }) =>
          chain.filter((item) => item.origin !== node).map((item) => item.origin),
        ),
      );
      for (const { node, component, chain } of registrations) {
        if (nested.has(node) && ts.isCallExpression(node.parent) && wrappers.has(node.parent))
          continue;
        const candidates = inputs.get(component) ?? [];
        candidates.push(chain);
        inputs.set(component, candidates);
        for (const wrapper of chain) {
          if (wrapper.kind === "withRouter") routerInputs(wrapper.origin);
          const parameter = wrapper.mapping && mapper(wrapper.mapping)?.parameters[0];
          if (parameter) dispatch.add(parameter);
        }
      }
      for (const site of jsx) {
        if (ts.isJsxNamespacedName(site.tagName)) continue;
        const wrapped = describe(site.tagName);
        const wrapper = wrapped?.chain[0]?.origin;
        if (!wrapper) continue;
        const callers = uses.get(wrapper) ?? [];
        callers.push(site);
        uses.set(wrapper, callers);
        const component = wrapped.component;
        const target = classComponentTarget(c, component) ?? c.target(component);
        if (target)
          c.addEdge(c.owner(site), target, site, "reference", "inferred", "react-hoc-component");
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
          if (target)
            c.addEdge(
              c.owner(site),
              target,
              site,
              "reference",
              "inferred",
              "react-router-component",
            );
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
        const callers = uses.get(chain[0].origin);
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
          if (!wrapper.mapping || wrapper.mapping.kind === ts.SyntaxKind.NullKeyword) continue;
          const factory = mapper(wrapper.mapping);
          const objects = factory ? completeFactoryReturns(factory) : [wrapper.mapping];
          if (!objects?.length) return;
          const mapped = objects.map((value) => members(value, path));
          if (mapped.every((value) => value === null)) continue;
          if (!mapped.every((value) => value?.length)) return;
          for (const value of mapped.flatMap((item) => item!))
            values.push(...(callers ?? [wrapper.origin]).map((origin) => ({ ...value, origin })));
          found = true;
          break;
        }
        if (!found) {
          const [member] = path;
          const optional = ts.isCallExpression(node.parent) && !!node.parent.questionDotToken;
          const defaults =
            ts.isClassLike(property.component) &&
            property.component.members.some(
              (member) =>
                member.name && ts.isIdentifier(member.name) && member.name.text === "defaultProps",
            );
          if (
            !optional ||
            defaults ||
            tail.length ||
            path.length !== 1 ||
            !callers?.length ||
            chain.some(
              (wrapper) => wrapper.state && wrapper.state.kind !== ts.SyntaxKind.NullKeyword,
            ) ||
            callers.some((caller) =>
              caller.attributes.properties.some(
                (attribute) =>
                  ts.isJsxSpreadAttribute(attribute) || attribute.name.getText() === member,
              ),
            )
          )
            return;
          const location = c.location(node);
          const target = c.addNode("function", `${member} omitted`, node, {
            id: `react-hoc-absent:${location.file}:${location.line}:${location.column}`,
            properties: {
              display: "detail",
              sourceRole: "reference",
              valueAbsent: true,
              valueUndefined: true,
              implementationCaptured: false,
            },
          });
          values.push(...callers.map((origin) => ({ target, origin })));
        }
      }
      return values;
    },
  };
}
