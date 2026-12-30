import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";

/**
 * A React Router route element, whose path names a screen.
 */
export type RouteSite = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

/**
 * A screen registered by one route path.
 */
export interface Screen {
  /**
   * Screen node in the graph.
   */
  node: GraphNode;
  /**
   * Route pattern segments the screen's path is matched against.
   */
  segments: string[];
  /**
   * Project that registers the route.
   */
  projectId: string;
}

/**
 * A static path with the source node it is read from.
 */
export interface PathValue {
  /**
   * Path text whose unknown parts are `{param}` placeholders.
   */
  text: string;
  /**
   * Source expression supplying the path.
   */
  node: ts.Node;
}

/**
 * A JSX element rendering a component, with the values it supplies for one of its props.
 */
export interface Supplier {
  /**
   * The element rendering the component.
   */
  site: RouteSite;
  /**
   * The values the element supplies; empty when it leaves the prop unset, undefined when unknown.
   */
  values: ts.Expression[] | undefined;
}

/**
 * Route table entries and the member their path is read from.
 */
interface RouteTable {
  /**
   * Entry objects of the table.
   */
  objects: ts.ObjectLiteralExpression[];
  /**
   * Member holding each entry's path.
   */
  key: string;
}

/**
 * A value a wrapper or route injects into a component's props.
 */
interface InjectedValue {
  /**
   * Graph node the injected value refers to.
   */
  target: GraphNode;
}

/**
 * Modules exporting React Router's components and hooks.
 */
const routers = ["react-router", "react-router-dom"];

/**
 * Elements that navigate to the location in their `to` prop when rendered or followed.
 */
const navigationElements = ["Link", "NavLink", "Redirect", "Navigate"];

/**
 * Factories of the history object a router is given.
 */
const historyFactories = ["createBrowserHistory", "createHashHistory", "createMemoryHistory"];

/**
 * Router elements that mount their routes below a `basename`.
 */
const basenameRouters = ["BrowserRouter", "HashRouter"];

/**
 * Pathname segments; the query and fragment do not select a route.
 */
export function segments(path: string): string[] {
  return path
    .replace(/[?#].*$/, "")
    .split("/")
    .filter(Boolean);
}

/**
 * Whether a path is made only of unknown parts, so it could name any screen. The root path names
 * the root screen.
 */
export function unknownPath(path: string): boolean {
  return !/^\/(?:[?#]|$)/.test(path) && segments(path).every((part) => part === "{param}");
}

/**
 * Whether a route pattern ends in a wildcard that accepts any remaining path.
 */
function catchAll(route: readonly string[]): boolean {
  const last = route.at(-1);
  return !!last && (last.endsWith("*") || last === "(.*)" || /^:\w+(\(.*\))?\+$/.test(last));
}

/**
 * Escape a literal for a regular expression.
 */
function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * How specifically a route pattern matches a path, or undefined when it does not match. A literal
 * segment the path shares counts most, then a parameter the path fills. Unknown path segments
 * match route parameters and the literals they can take, but an unknown value more likely fills a
 * parameter than spells a literal, so it counts only for a parameter.
 */
function score(route: readonly string[], path: readonly string[]): number | undefined {
  const [head, ...rest] = route;
  if (head === undefined) return path.length ? undefined : 0;
  const parameter = /^:\w+(\(.*\))?([?*+])?$/.exec(head);
  if (head === "*" || head === "(.*)" || parameter?.[2] === "*") return 0;
  // A literal followed by a wildcard, such as `/app*`, matches any rest starting with the literal.
  if (!parameter && head.endsWith("*"))
    return path[0]?.startsWith(head.slice(0, -1)) || path[0]?.includes("{param}") ? 0 : undefined;
  if (parameter?.[2] === "+") return path.length ? 0 : undefined;
  const [segment, ...remaining] = path;
  if (parameter) {
    const pattern = parameter[1] && new RegExp(`^${parameter[1]}$`);
    const filled =
      segment !== undefined && (!pattern || segment.includes("{param}") || pattern.test(segment))
        ? score(rest, remaining)
        : undefined;
    const scores = [
      filled === undefined ? undefined : filled + 1,
      parameter[2] === "?" ? score(rest, path) : undefined,
    ].filter((value) => value !== undefined);
    return scores.length ? Math.max(...scores) : undefined;
  }
  if (segment === undefined) return;
  if (segment === head) {
    const value = score(rest, remaining);
    return value === undefined ? undefined : value + 2;
  }
  return segment.includes("{param}") &&
    new RegExp(`^${escaped(segment).replaceAll("\\{param\\}", ".*")}$`).test(head)
    ? score(rest, remaining)
    : undefined;
}

/**
 * The screens a navigation path matches most specifically, preferring screens of the navigating
 * project. `below` gives the part of the path a screen's router matches, or undefined when the
 * screen's router does not mount it.
 */
export function destinations(
  screens: readonly Screen[],
  text: string,
  projectId: string,
  below: (screen: Screen, path: readonly string[]) => readonly string[] | undefined = (_, path) =>
    path,
): Screen[] {
  if (!/^(\/|\{param\})/.test(text)) return [];
  const path = segments(text);
  const matches = screens
    .map((screen) => {
      const matched = below(screen, path);
      return { screen, score: matched && score(screen.segments, matched) };
    })
    .filter((match) => match.score !== undefined);
  // A catch-all route only renders paths that no specific route names, which are usually screens
  // of another application, so it is not taken as the destination.
  const candidates = matches.filter((match) => !catchAll(match.screen.segments));
  const best = Math.max(...candidates.map((match) => match.score!));
  const ranked = candidates.filter((match) => match.score === best);
  const own = ranked.filter((match) => match.screen.projectId === projectId);
  return (own.length ? own : ranked).map((match) => match.screen);
}

/**
 * Readers of the static paths that navigation locations name, shared by router rules.
 */
export function locationPaths(c: TypeScriptContext) {
  /**
   * Whether a reference names one of a module's exports, directly or through a namespace import.
   */
  function api(node: ts.Expression, modules: readonly string[], names: readonly string[]): boolean {
    const direct = c.imported(node);
    if (direct && modules.includes(direct.module) && names.includes(direct.name)) return true;
    if (!ts.isPropertyAccessExpression(node) || !names.includes(node.name.text)) return false;
    const owner = c.imported(node.expression);
    return !!owner && modules.includes(owner.module) && ["*", "default"].includes(owner.name);
  }

  /**
   * A JSX attribute's value unless a later spread can replace it.
   */
  function attribute(site: RouteSite, name: string): ts.Expression | undefined {
    for (const attr of [...site.attributes.properties].reverse()) {
      if (ts.isJsxSpreadAttribute(attr)) return;
      if (attr.name.getText() !== name) continue;
      if (attr.initializer && ts.isStringLiteral(attr.initializer)) return attr.initializer;
      return attr.initializer && ts.isJsxExpression(attr.initializer)
        ? attr.initializer.expression
        : undefined;
    }
  }

  /**
   * An object literal's property value by static name.
   */
  function property(node: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
    for (const member of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(member)) return;
      if (!member.name || member.name.getText().replace(/^["']|["']$/g, "") !== name) continue;
      if (ts.isPropertyAssignment(member)) return member.initializer;
      if (ts.isShorthandPropertyAssignment(member)) return member.name;
      return;
    }
  }

  /**
   * A static string, reading enum members and constants through their literal types; unknown
   * template parts become placeholders. `bound` reads a helper's parameters as one call's
   * arguments.
   */
  function text(node: ts.Node, bound?: ReadonlyMap<ts.Node, ts.Expression>): string | undefined {
    const type = c.type(node);
    if (type?.isStringLiteral()) return type.value;
    const parameter = bound && ts.isIdentifier(node) ? c.binding(node) : undefined;
    const argument = parameter && bound!.get(parameter);
    if (argument) return text(argument);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return text(node.expression, bound);
    // The page's own origin keeps a location on the same site, so only its path is read.
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "origin" &&
      documentLocation(node.expression)
    )
      return "";
    if (ts.isTemplateExpression(node))
      return (
        node.head.text +
        node.templateSpans
          .map((span) => `${text(span.expression, bound) ?? "{param}"}${span.literal.text}`)
          .join("")
      );
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = text(node.left, bound),
        right = text(node.right, bound);
      return left === undefined && right === undefined
        ? undefined
        : `${left ?? "{param}"}${right ?? "{param}"}`;
    }
    if (ts.isCallExpression(node) && node.arguments[0]) {
      // generatePath fills a route pattern's parameters, which stay unknown here.
      if (api(node.expression, routers, ["generatePath"])) {
        const pattern = text(node.arguments[0]);
        return pattern?.replace(/:\w+(\([^)]*\))?[?*+]?/g, "{param}");
      }
      // Replacing a literal part of a path, such as a parameter placeholder, keeps the rest.
      const search = node.arguments[0];
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "replace" &&
        ts.isStringLiteralLike(search) &&
        node.arguments[1]
      ) {
        const receiver = text(node.expression.expression);
        return receiver?.includes(search.text)
          ? receiver.replace(search.text, text(node.arguments[1]) ?? "{param}")
          : undefined;
      }
    }
    return c.value(node);
  }

  /**
   * Paths a source helper returns for one call when every return reads a static path from its
   * arguments, such as a helper that appends a query to the path it receives.
   */
  function helperPaths(node: ts.Expression): PathValue[] | undefined {
    if (!ts.isCallExpression(node) || node.arguments.some(ts.isSpreadElement)) return;
    const declaration = c.declaration(node.expression);
    const returns = completeFactoryReturns(declaration);
    const helper =
      declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
    if (!returns || !helper || !ts.isFunctionLike(helper)) return;
    const bound = new Map<ts.Node, ts.Expression>();
    for (const [index, parameter] of helper.parameters.entries()) {
      const argument = node.arguments[index];
      if (argument) bound.set(parameter, argument);
    }
    /**
     * A conditional return takes either branch.
     */
    const branches = (value: ts.Expression): ts.Expression[] =>
      ts.isParenthesizedExpression(value)
        ? branches(value.expression)
        : ts.isConditionalExpression(value)
          ? [...branches(value.whenTrue), ...branches(value.whenFalse)]
          : [value];
    const found: PathValue[] = [];
    for (const value of returns.flatMap(branches)) {
      const path = text(value, bound);
      if (path === undefined || path.startsWith("{param}")) return;
      if (!found.some((item) => item.text === path)) found.push({ text: path, node });
    }
    return found.length ? found : undefined;
  }

  /**
   * Static paths an expression can take; a location object contributes its pathname.
   */
  function paths(node: ts.Expression): PathValue[] | undefined {
    const direct = text(node);
    if (direct !== undefined) return [{ text: direct, node }];
    // A conditional or a fallback takes either side.
    const sides = ts.isConditionalExpression(node)
      ? [node.whenTrue, node.whenFalse]
      : ts.isBinaryExpression(node) &&
          [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
            node.operatorToken.kind,
          )
        ? [node.left, node.right]
        : undefined;
    if (sides) {
      const found = sides.map(paths);
      return found.every((item) => item !== undefined) ? found.flat() : undefined;
    }
    const returned = helperPaths(node);
    if (returned) return returned;
    const found: PathValue[] = [];
    for (const value of c.values(node) ?? []) {
      if (value.absent) continue;
      const item = value.node;
      const elements = ts.isArrayLiteralExpression(item) ? item.elements : [item];
      for (const element of elements) {
        const pathname = ts.isObjectLiteralExpression(element) && property(element, "pathname");
        const value = text(pathname || element);
        if (value === undefined) return;
        found.push({ text: value, node: element });
      }
    }
    return found.length ? found : undefined;
  }

  let elements: RouteSite[] | undefined;

  /**
   * The component a function implements, as its declaration or the variable holding it, also when
   * a wrapper such as `memo` or `forwardRef` receives it.
   */
  function componentDeclaration(fn: ts.SignatureDeclaration): ts.Declaration | undefined {
    if (ts.isFunctionDeclaration(fn)) return fn;
    let node: ts.Node = fn;
    while (
      ts.isCallExpression(node.parent) ||
      ts.isParenthesizedExpression(node.parent) ||
      ts.isAsExpression(node.parent) ||
      ts.isSatisfiesExpression(node.parent)
    )
      node = node.parent;
    return ts.isVariableDeclaration(node.parent) && node.parent.initializer === node
      ? node.parent
      : undefined;
  }

  /**
   * The value a JSX element supplies for one prop: its attribute, or the member of a spread
   * object. An empty list means the element leaves the prop unset; undefined, that the value is
   * unknown.
   */
  function supplied(site: RouteSite, name: string): ts.Expression[] | undefined {
    for (const attr of [...site.attributes.properties].reverse()) {
      if (ts.isJsxSpreadAttribute(attr)) {
        const values = c.values(attr.expression, [name]);
        if (!values?.length || values.some((value) => value.node === attr.expression)) return;
        return values
          .filter((value) => !value.absent)
          .map((value) => value.node)
          .filter((value) => ts.isExpression(value));
      }
      if (attr.name.getText() !== name) continue;
      if (attr.initializer && ts.isStringLiteral(attr.initializer)) return [attr.initializer];
      const expression =
        attr.initializer && ts.isJsxExpression(attr.initializer)
          ? attr.initializer.expression
          : undefined;
      return expression ? [expression] : undefined;
    }
    return [];
  }

  /**
   * The JSX elements rendering the component whose prop a location reads, with the values each
   * supplies for it, or undefined when the location reads no prop of a component that analyzed
   * elements render.
   */
  function suppliers(location: ts.Expression): Supplier[] | undefined {
    let name: string | undefined;
    let fn: ts.SignatureDeclaration | undefined;
    const binding = ts.isIdentifier(location) ? c.binding(location) : undefined;
    if (
      binding &&
      ts.isBindingElement(binding) &&
      !binding.dotDotDotToken &&
      ts.isObjectBindingPattern(binding.parent) &&
      ts.isParameter(binding.parent.parent) &&
      binding.parent.parent.parent.parameters[0] === binding.parent.parent
    ) {
      name = (binding.propertyName ?? binding.name).getText();
      fn = binding.parent.parent.parent;
    } else if (ts.isPropertyAccessExpression(location) && ts.isIdentifier(location.expression)) {
      const props = c.binding(location.expression);
      if (props && ts.isParameter(props) && props.parent.parameters[0] === props) {
        name = location.name.text;
        fn = props.parent;
      }
    }
    const component = fn && componentDeclaration(fn);
    if (!name || !component) return;
    elements ??= c.files.flatMap((file) => {
      const found: RouteSite[] = [];
      walk(file, (node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) found.push(node);
      });
      return found;
    });
    const sites = elements.filter(
      (site) => !ts.isJsxNamespacedName(site.tagName) && c.declaration(site.tagName) === component,
    );
    return sites.length ? sites.map((site) => ({ site, values: supplied(site, name) })) : undefined;
  }

  /**
   * The browser's `Location`, as `window.location` or the global `location` provide it.
   */
  function documentLocation(node: ts.Expression): boolean {
    const symbol = c.type(node)?.getSymbol();
    const declared = symbol?.declarations?.[0];
    return (
      symbol?.name === "Location" &&
      !!declared &&
      c.declarationProvider(declared)?.standard === true
    );
  }

  return { api, attribute, property, text, paths, suppliers, documentLocation };
}

/**
 * Connect React Router route paths to screen nodes, and history pushes, replacements, navigate
 * calls, and link elements to the screens their locations match.
 */
export function reactNavigation(
  c: TypeScriptContext,
  routes: ReadonlyMap<RouteSite, readonly GraphNode[]>,
  component: (node: ts.Expression) => GraphNode | undefined,
  injected: (node: ts.Expression) => readonly InjectedValue[] | undefined,
) {
  const { api, attribute, property, text, paths, suppliers, documentLocation } = locationPaths(c);
  let screens: Screen[] | undefined;
  /**
   * Basename segments of the routers each project mounts its routes below.
   */
  const basenames = new Map<string, string[][]>();

  /**
   * Route table entries a route path is read from, such as `route.path`, `{ path } = route`, or a
   * callback parameter `({ path }) => …`.
   */
  function entries(path: ts.Expression): RouteTable | undefined {
    let container: ts.Node | undefined;
    let key: string | undefined;
    if (ts.isPropertyAccessExpression(path)) {
      container = path.expression;
      key = path.name.text;
    } else {
      const binding = c.binding(path);
      if (
        binding &&
        ts.isBindingElement(binding) &&
        !binding.dotDotDotToken &&
        ts.isObjectBindingPattern(binding.parent)
      ) {
        const owner = binding.parent.parent;
        container = ts.isVariableDeclaration(owner)
          ? owner.initializer
          : ts.isParameter(owner)
            ? owner
            : undefined;
        key = (binding.propertyName ?? binding.name).getText();
      }
    }
    if (!container || !key) return;
    const values = c.values(container);
    if (!values?.length) return;
    const objects = values.filter((value) => !value.absent).map((value) => value.node);
    return objects.length && objects.every(ts.isObjectLiteralExpression)
      ? { objects, key }
      : undefined;
  }

  /**
   * Register one screen per route path, connected to the component that route renders.
   */
  function screen(path: PathValue, site: RouteSite, components: readonly GraphNode[]) {
    const node = c.addNode("screen", path.text, path.node, {
      runtime: "browser",
      layer: "client",
      properties: { framework: "react-router", routePath: path.text },
    });
    for (const target of components)
      c.addEdge(node, target, site, "reference", "inferred", "react-router-screen");
    screens!.push({ node, segments: segments(path.text), projectId: c.source(site).projectId });
  }

  /**
   * Screens are indexed once source flow is available, then rendered navigation elements are read.
   */
  function settle(): Screen[] {
    if (screens) return screens;
    screens = [];
    for (const [site, components] of routes) {
      const path = attribute(site, "path");
      if (!path) continue;
      // A route table entry pairs its path with the component listed beside it.
      const table = entries(path);
      if (table) {
        // The component is read from the same entry, under the key the route's component reads.
        const rendered = attribute(site, "component");
        const componentKey = (rendered && entries(rendered)?.key) ?? "component";
        for (const entry of table.objects) {
          const value = property(entry, table.key);
          const listed = property(entry, componentKey);
          const target = listed && component(listed);
          for (const found of (value && paths(value)) ?? [])
            screen(found, site, target ? [target] : []);
        }
        continue;
      }
      for (const found of paths(path) ?? []) screen(found, site, components);
    }
    for (const file of c.files)
      walk(file, (node) => {
        if (
          ts.isCallExpression(node) &&
          api(node.expression, ["history"], historyFactories) &&
          node.arguments[0] &&
          ts.isObjectLiteralExpression(node.arguments[0])
        )
          basename(node, property(node.arguments[0], "basename"));
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          !ts.isJsxNamespacedName(node.tagName) &&
          api(node.tagName, routers, basenameRouters)
        )
          basename(node, attribute(node, "basename"));
      });
    for (const file of c.files)
      walk(file, (node) => {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          !ts.isJsxNamespacedName(node.tagName) &&
          api(node.tagName, routers, navigationElements)
        )
          navigate(node, attribute(node, "to"));
        // Assigning `location.href` or `window.location` loads the page at that address.
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ((ts.isPropertyAccessExpression(node.left) &&
            node.left.name.text === "href" &&
            documentLocation(node.left.expression)) ||
            documentLocation(node.left))
        )
          navigate(node, node.right, true);
      });
    return screens;
  }

  /**
   * Record the basename a router or its history factory mounts the project's routes below.
   */
  function basename(site: ts.Node, value: ts.Expression | undefined) {
    const found = value && text(value);
    if (found === undefined) return;
    const projectId = c.source(site).projectId;
    basenames.set(projectId, [...(basenames.get(projectId) ?? []), segments(found)]);
  }

  /**
   * The part of a document path a screen's router matches, below one of its project's basenames.
   */
  function belowBasename(screen: Screen, path: readonly string[]): readonly string[] | undefined {
    const bases = basenames.get(screen.projectId);
    if (!bases?.length) return path;
    const base = bases.find(
      (base) =>
        base.length <= path.length &&
        base.every(
          (part, index) =>
            part === path[index] || part.includes("{param}") || path[index].includes("{param}"),
        ),
    );
    return base && path.slice(base.length);
  }

  /**
   * Values whose provenance is a router's history object.
   */
  function history(receiver: ts.Expression): boolean {
    const type = c.type(receiver);
    const symbol = type?.aliasSymbol ?? type?.getSymbol();
    if (symbol?.name === "Array") return false;
    const declared = symbol?.declarations?.[0];
    if (
      symbol?.name === "History" &&
      declared &&
      ["history", "@types/history"].includes(c.declarationProvider(declared)?.name ?? "")
    )
      return true;
    return !!c
      .values(receiver)
      ?.some(
        (value) =>
          !value.absent &&
          ((value.target?.properties?.libraryExport === "RouteComponentProps.history" &&
            routers.includes(String(value.target.properties.libraryModule))) ||
            (ts.isCallExpression(value.node) &&
              (api(value.node.expression, routers, ["useHistory"]) ||
                api(value.node.expression, ["history"], historyFactories)))),
      );
  }

  /**
   * A function returned by the router's navigate hook.
   */
  function navigator(callee: ts.Expression): boolean {
    const binding = ts.isIdentifier(callee) ? c.binding(callee) : undefined;
    return (
      !!binding &&
      ts.isVariableDeclaration(binding) &&
      !!binding.initializer &&
      ts.isCallExpression(binding.initializer) &&
      api(binding.initializer.expression, routers, ["useNavigate"])
    );
  }

  /**
   * Link a navigation to the most specific screens its location matches, preferring the
   * navigating project's own screens. A location read from a component's prop navigates from each
   * element rendering the component, to the location that element supplies. A document navigation loads a page address, which a
   * screen's router matches below its basename; one that no screen matches is a GET request that
   * reaches the server route it matches, and one that leaves for another page or application is
   * not a gap in the analysis.
   */
  function navigate(
    site: ts.Node,
    location: ts.Expression | undefined,
    document = false,
    seen: ReadonlySet<ts.Node> = new Set(),
  ) {
    const all = settle();
    // A page load may reach a server route even where no router declares screens.
    if (!location || seen.has(location) || (!all.length && !document)) return;
    const found = paths(location);
    /**
     * Record a navigation whose destination screen is not established.
     */
    const unresolved = (reason: string, from = site, at: ts.Node = location) =>
      !document &&
      c.fragment.unresolved.push({
        from: c.owner(from).id,
        ...c.location(at),
        expression: at.getText().slice(0, 180),
        reason,
      });
    // A location read from a component's prop navigates from each element rendering it.
    const callers = found ? undefined : suppliers(location);
    if (callers) {
      const visited = new Set([...seen, location]);
      for (const { site: caller, values } of callers)
        if (values) for (const value of values) navigate(caller, value, document, visited);
        else unresolved("dynamic-navigation", caller, caller);
      return;
    }
    // A location made only of unknown parts could name any screen.
    if (!found || found.some(({ text }) => unknownPath(text)))
      return unresolved("dynamic-navigation");
    for (const { text } of found) {
      const targets = destinations(
        all,
        text,
        c.source(site).projectId,
        document ? belowBasename : undefined,
      );
      if (!targets.length) {
        // A page load the screens do not render may be a GET of a route the server answers, such
        // as a file download; the HTTP resolver links it, and an unmatched one leaves the system.
        if (document && text.startsWith("/"))
          c.fragment.requests.push({
            from: c.owner(site).id,
            protocol: "http",
            method: "GET",
            address: text,
            relation: "handoff",
            serviceId: c.source(site).serviceId,
            evidence: "document-location-navigation",
            ...c.location(site),
          });
        unresolved("navigation-not-found");
        continue;
      }
      // Opening a screen hands execution over to it; the navigating code does not depend on it.
      for (const screen of targets)
        c.addEdge(
          c.owner(site),
          screen.node,
          site,
          "navigation",
          "inferred",
          document ? "document-location-navigation" : "react-router-navigation",
        ).relation = "handoff";
    }
  }

  return {
    /**
     * History pushes and replacements, and calls of a navigate function, reach matching screens.
     */
    call(node: ts.CallExpression) {
      settle();
      const callee = node.expression;
      if (
        (ts.isPropertyAccessExpression(callee) &&
          ["push", "replace"].includes(callee.name.text) &&
          (history(callee.expression) ||
            // A wrapper such as withRouter or a Route injects the history these methods belong to.
            !!injected(callee)?.some(
              ({ target }) =>
                ["history", "@types/history"].includes(String(target.properties?.libraryModule)) &&
                String(target.properties?.libraryExport).startsWith("History."),
            ))) ||
        navigator(callee)
      )
        navigate(node, node.arguments[0]);
      else if (
        ts.isPropertyAccessExpression(callee) &&
        ["assign", "replace"].includes(callee.name.text) &&
        documentLocation(callee.expression)
      )
        navigate(node, node.arguments[0], true);
    },
  };
}
