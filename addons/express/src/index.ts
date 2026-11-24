import ts from "typescript";
import { METHODS } from "node:http";
import { nodeId, type GraphNode, type UnresolvedReference } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import {
  completeFactoryReturns,
  connectHandlers,
  frozenArgument,
  joinPath,
} from "@flower-code-analysis/typescript/rules";

/**
 * Express exposes the same HTTP registration verbs on routers and Route objects.
 */
const verbs = new Set(["all", ...METHODS.map((method) => method.toLowerCase())]);

/**
 * Public methods of the objects supplied to registered Express handlers.
 */
const runtimeMethods = {
  Request: new Set([
    "accepts",
    "acceptsCharsets",
    "acceptsEncodings",
    "acceptsLanguages",
    "get",
    "header",
    "is",
    "range",
  ]),
  Response: new Set([
    "append",
    "attachment",
    "clearCookie",
    "cookie",
    "download",
    "end",
    "format",
    "get",
    "header",
    "json",
    "jsonp",
    "links",
    "location",
    "redirect",
    "render",
    "send",
    "sendFile",
    "sendStatus",
    "set",
    "setHeader",
    "status",
    "type",
    "vary",
    "write",
    "writeHead",
  ]),
};

/**
 * Response methods that return the same Response, so calls can be chained, as in
 * `res.status(404).json(body)`.
 */
const chainedResponseMethods = new Set([
  "append",
  "attachment",
  "clearCookie",
  "cookie",
  "format",
  "header",
  "json",
  "jsonp",
  "links",
  "location",
  "send",
  "sendStatus",
  "set",
  "status",
  "type",
  "vary",
]);

/**
 * A route builder retains its registration path while chaining handler methods.
 */
interface Router {
  /**
   * Source occurrence creating the app or router.
   */
  key: ts.CallExpression;

  /**
   * Route path expression; only Route objects have this member.
   */
  route?: ts.Expression;
}

/**
 * A registration position distinguishes middleware from later routers in the same use call.
 */
interface Registration {
  /**
   * Captured Express call.
   */
  node: ts.CallExpression;

  /**
   * Flattened position within a use call.
   */
  index: number;
}

/**
 * Middleware in one ancestor can apply only before this router is entered.
 */
interface MiddlewareScope extends Registration {
  /**
   * Express instance owning the middleware stack.
   */
  router: Router["key"];

  /**
   * Path accumulated before entering this router.
   */
  base: string;
}

/**
 * Each independently mounted copy of a router has its own prefix and order.
 */
interface MountChain {
  /**
   * Final prefix applied to route entries.
   */
  base: string;

  /**
   * A prefix is usable for route matching only when every mount is known.
   */
  prefixKnown: boolean;

  /**
   * Ancestor registrations through which this route is reached.
   */
  parents: MiddlewareScope[];
}

/**
 * The runtime role of a value Express passes to a registered handler.
 */
interface HandlerInput {
  /** Express object or callback the value is. */
  role: keyof typeof runtimeMethods | "NextFunction";
  /** Registered handler parameters supplying the value. */
  roots: ts.Declaration[];
}

/**
 * Extract Express routes, mounts, and middleware from identified app and router instances.
 */
export function expressRules(c: TypeScriptContext): TypeScriptRule {
  const writes = new Map<ts.Declaration, ts.Node[]>();
  const mounts = new Map<
    Router["key"],
    (Registration & {
      /**
       * Parent owning the mount.
       */
      parent: Router["key"];

      /**
       * Missing paths keep the mount visible without proving an endpoint URL.
       */
      path?: string;
    })[]
  >();
  const middleware: (Registration & {
    /**
     * Receiver on which the middleware was installed.
     */
    router: Router["key"];

    /**
     * Path relative to the receiver's mount base.
     */
    path: string;

    /**
     * Captured callable expression registered for this prefix.
     */
    handler: ts.Expression;
  })[] = [];
  const registrations: ts.CallExpression[] = [];
  const resolvedRouters = new WeakMap<ts.Expression, Router | undefined>();
  const runtimeParameters = new Map<ts.Declaration, keyof typeof runtimeMethods | "NextFunction">();
  const nextHandlers = new Map<ts.Declaration, Set<ReturnType<TypeScriptContext["owner"]>>>();
  const registrationGaps = new Map<string, UnresolvedReference>();

  /**
   * A handler can affect many routes through one source registration. Preserve each route without duplicating the gap.
   */
  function connectRegistration(
    entry: GraphNode,
    handlers: readonly ts.Expression[],
    site: ts.CallExpression,
    evidence: string,
  ) {
    const offset = c.fragment.unresolved.length;
    connectHandlers(c, entry, handlers, evidence);
    for (const gap of c.fragment.unresolved.splice(offset)) {
      const registration = c.location(site);
      const key = JSON.stringify([
        registration.file,
        registration.line,
        registration.column,
        gap.file,
        gap.line,
        gap.column,
        gap.reason,
      ]);
      const previous = registrationGaps.get(key);
      if (!previous) registrationGaps.set(key, { ...gap, affectedRoutes: [entry.id] });
      else if (!previous.affectedRoutes!.includes(entry.id))
        previous.affectedRoutes!.push(entry.id);
    }
  }

  /**
   * Retain the registered signatures and the source implementations for each local handler,
   * including every handler a conditional or a factory may choose.
   */
  function handlerSignatures(
    input: ts.Expression,
    seen = new Set<ts.Node>(),
  ): ts.SignatureDeclaration[] {
    if (seen.has(input)) return [];
    seen.add(input);
    if (ts.isParenthesizedExpression(input)) return handlerSignatures(input.expression, seen);
    if (ts.isConditionalExpression(input))
      return [
        ...handlerSignatures(input.whenTrue, seen),
        ...handlerSignatures(input.whenFalse, seen),
      ];
    const declaration = c.declaration(input) ?? input;
    if (
      ts.isArrowFunction(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isFunctionDeclaration(declaration) ||
      ts.isMethodDeclaration(declaration)
    )
      return [declaration];
    if (
      (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) &&
      declaration.initializer
    )
      return handlerSignatures(declaration.initializer, seen);
    if (ts.isCallExpression(input))
      return (completeFactoryReturns(factoryImplementation(input.expression)) ?? []).flatMap(
        (returned) => handlerSignatures(returned, seen),
      );
    return [];
  }

  /**
   * A handler factory may also be a function stored as an object member, such as a controller method.
   */
  function factoryImplementation(node: ts.Expression): ts.Declaration | undefined {
    const declaration = c.declaration(node);
    return declaration &&
      ts.isPropertyAssignment(declaration) &&
      (ts.isArrowFunction(declaration.initializer) ||
        ts.isFunctionExpression(declaration.initializer))
      ? declaration.initializer
      : declaration;
  }

  /**
   * A helper parameter receives a handler input when every source caller passes that input,
   * including curried helpers such as `refresh(req, res, next)(options)`.
   */
  function forwardedRole(
    binding: ts.Declaration,
    seen = new Set<ts.Node>(),
  ): HandlerInput | undefined {
    const direct = runtimeParameters.get(binding);
    if (direct) return { role: direct, roots: [binding] };
    if (seen.has(binding) || !ts.isParameter(binding) || binding.dotDotDotToken) return;
    seen.add(binding);
    const owner = binding.parent;
    if (!ts.isFunctionLike(owner)) return;
    const index = owner.parameters.indexOf(binding);
    const sites = c.callSites(owner);
    if (!sites.length) return;
    const supplied = sites.map((site) => {
      const argument = site.arguments?.[index];
      const source = argument && ts.isIdentifier(argument) ? c.binding(argument) : undefined;
      return source && forwardedRole(source, seen);
    });
    const [first] = supplied;
    if (!first || !supplied.every((item) => item?.role === first.role)) return;
    return { role: first.role, roots: supplied.flatMap((item) => item!.roots) };
  }

  /**
   * The handler input a receiver holds, including a Response returned by a chained method call.
   */
  function receiverRole(receiver: ts.Expression): HandlerInput | undefined {
    if (ts.isParenthesizedExpression(receiver)) return receiverRole(receiver.expression);
    if (
      ts.isCallExpression(receiver) &&
      ts.isPropertyAccessExpression(receiver.expression) &&
      chainedResponseMethods.has(receiver.expression.name.text)
    ) {
      const chained = receiverRole(receiver.expression.expression);
      return chained?.role === "Response" ? chained : undefined;
    }
    const binding = c.binding(receiver);
    return binding && forwardedRole(binding);
  }

  /**
   * A normal next() can continue to the next non-error handler in this registration chain.
   */
  function rememberChain(handlers: readonly ts.Expression[]) {
    // Each position holds the handlers it may run; a conditional registers either of two.
    const chain = handlers
      .flatMap((entry) => sequence(entry))
      .map((handler) =>
        (handler ? handlerSignatures(handler) : []).map((signature) => {
          const shortened = signature.parameters.findIndex(
            (parameter) => parameter.initializer || parameter.dotDotDotToken,
          );
          const arity = shortened >= 0 ? shortened : signature.parameters.length;
          return { signature, error: arity === 4, target: c.target(signature) };
        }),
      );
    for (const [index, alternatives] of chain.entries())
      for (const { signature, error, target } of alternatives) {
        const offset = error ? 1 : 0;
        const [request, response, next] = signature.parameters.slice(offset);
        if (request) runtimeParameters.set(request, "Request");
        if (response) runtimeParameters.set(response, "Response");
        if (!next) continue;
        runtimeParameters.set(next, "NextFunction");
        if (offset) continue;
        const following = chain
          .slice(index + 1)
          .find((items) => items.some((item) => !item.error))
          ?.filter((item) => !item.error && item.target && item.target.id !== target?.id);
        if (!following?.length) continue;
        const targets = nextHandlers.get(next) ?? new Set();
        for (const item of following) targets.add(item.target!);
        nextHandlers.set(next, targets);
      }
  }

  /**
   * A static location whose unknown template parts become placeholders.
   */
  function locationText(node: ts.Expression): string | undefined {
    const value = c.value(node);
    if (value !== undefined) return value;
    if (ts.isTemplateExpression(node))
      return (
        node.head.text +
        node.templateSpans
          .map((span) => `${c.value(span.expression) ?? "{param}"}${span.literal.text}`)
          .join("")
      );
  }

  /**
   * `res.redirect([status,] location)` sends the client on to a GET request of the location,
   * which hands the client over to the route it matches rather than depending on it.
   */
  function redirect(node: ts.CallExpression) {
    const location = node.arguments.at(-1);
    const address = location && locationText(location);
    // "back" names the referring page, which is not known statically.
    if (!address || address === "back" || !/^(\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(address)) return;
    c.fragment.requests.push({
      from: c.owner(node).id,
      protocol: "http",
      method: "GET",
      address,
      relation: "handoff",
      serviceId: c.source(node).serviceId,
      evidence: "express-response-redirect",
      ...c.location(node),
    });
  }

  /**
   * A handler calling `next("route")` passes the request on to the next route matching it.
   */
  function passesRoute(handlers: readonly ts.Expression[]): boolean {
    return handlers
      .flatMap((entry) => sequence(entry))
      .flatMap((handler) => (handler ? handlerSignatures(handler) : []))
      .some((signature) => {
        const next = signature.parameters[2];
        const body = "body" in signature ? signature.body : undefined;
        if (!body || !next || signature.parameters.length > 3) return false;
        let found = false;
        walk(body, (node) => {
          if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            c.binding(node.expression) === next &&
            node.arguments.length === 1 &&
            ts.isStringLiteralLike(node.arguments[0]) &&
            node.arguments[0].text === "route"
          )
            found = true;
        });
        return found;
      });
  }

  /**
   * Follow immutable aliases, readonly path constants, and type-only wrappers.
   */
  function unwrap(node: ts.Expression, seen = new Set<ts.Node>()): ts.Expression {
    if (seen.has(node)) return node;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return unwrap(node.expression, seen);
    if (ts.isCallExpression(node)) {
      const frozen = frozenArgument(c, node);
      if (frozen) return unwrap(frozen, seen);
    }
    const decl = c.declaration(node);
    if (
      decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.isVariableDeclarationList(decl.parent) &&
      decl.parent.flags & ts.NodeFlags.Const
    )
      return unwrap(decl.initializer, seen);
    if (decl && ts.isPropertyAssignment(decl) && ts.isObjectLiteralExpression(decl.parent)) {
      const object = decl.parent;
      const owner = object.parent;
      if (
        (ts.isCallExpression(owner) && frozenArgument(c, owner) === object) ||
        (ts.isAsExpression(owner) && owner.type.getText() === "const")
      )
        return unwrap(decl.initializer, seen);
    }
    return node;
  }

  /**
   * A class field is stable if its initializer is unmodified, or a single constructor assigns it.
   */
  function fieldValue(field: ts.PropertyDeclaration): ts.Expression | undefined {
    const assignments = writes.get(field) ?? [];
    if (field.initializer) return assignments.length ? undefined : field.initializer;
    const write = assignments[0];
    if (
      assignments.length !== 1 ||
      !ts.isBinaryExpression(write) ||
      write.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
      !ts.isPropertyAccessExpression(write.left) ||
      write.left.expression.kind !== ts.SyntaxKind.ThisKeyword ||
      !ts.isExpressionStatement(write.parent) ||
      !ts.isBlock(write.parent.parent)
    )
      return;
    const constructor = write.parent.parent.parent;
    if (ts.isConstructorDeclaration(constructor) && constructor.parent === field.parent)
      return write.right;
  }

  /**
   * Identify actual Express factories and retain the distinction between routers and route builders.
   */
  function router(input: ts.Expression, seen?: Set<ts.Node>): Router | undefined {
    const node = unwrap(input);
    if (!seen) {
      if (!resolvedRouters.has(node)) resolvedRouters.set(node, router(node, new Set()));
      return resolvedRouters.get(node);
    }
    if (seen.has(node)) return;
    seen.add(node);
    try {
      if (ts.isCallExpression(node)) {
        const reference = c.imported(node.expression);
        if (reference?.module === "express" && ["default", "Router", "*"].includes(reference.name))
          return { key: node };
        if (ts.isPropertyAccessExpression(node.expression)) {
          const access = node.expression;
          const qualifier = c.imported(access.expression);
          if (
            access.name.text === "Router" &&
            qualifier?.module === "express" &&
            ["default", "*"].includes(qualifier.name)
          )
            return { key: node };
          const base = router(access.expression, seen);
          if (base) {
            const method = access.name.text;
            if (!base.route && method === "route" && node.arguments[0])
              return { key: base.key, route: node.arguments[0] };
            if (verbs.has(method) || (!base.route && method === "use")) return base;
          }
        }
        const returned = completeFactoryReturns(factoryImplementation(node.expression))?.map(
          (value) => router(value, seen),
        );
        if (
          returned?.[0] &&
          returned.every(
            (value) => value?.key === returned[0]?.key && value?.route === returned[0]?.route,
          )
        )
          return returned[0];
      }
      const field = c.declaration(node);
      const value = field && ts.isPropertyDeclaration(field) && fieldValue(field);
      if (value) return router(value, seen);
    } finally {
      seen.delete(node);
    }
  }

  /**
   * Follow literal arrays and spreads while preserving opaque or cyclic elements.
   */
  function leaves(input: ts.Expression, seen = new Set<ts.Node>()): (ts.Expression | undefined)[] {
    const spread = ts.isSpreadElement(input);
    const node = unwrap(spread ? input.expression : input);
    if (seen.has(node) || ts.isOmittedExpression(node)) return [undefined];
    if (!ts.isArrayLiteralExpression(node)) return [spread ? undefined : input];
    seen.add(node);
    const elements = node.elements.flatMap((element) => leaves(element, seen));
    seen.delete(node);
    return elements;
  }

  /**
   * Handlers in the order they run, including the elements of an array a factory returns as its
   * only value.
   */
  function sequence(
    input: ts.Expression,
    seen = new Set<ts.Node>(),
  ): (ts.Expression | undefined)[] {
    const spread = ts.isSpreadElement(input);
    const node = unwrap(spread ? input.expression : input);
    if (seen.has(node) || ts.isOmittedExpression(node)) return [undefined];
    const returned = ts.isCallExpression(node)
      ? completeFactoryReturns(factoryImplementation(node.expression))
      : undefined;
    const array = returned?.length === 1 ? unwrap(returned[0]) : node;
    if (!ts.isArrayLiteralExpression(array)) return [spread ? undefined : input];
    seen.add(node);
    const elements = array.elements.flatMap((element) => sequence(element, seen));
    seen.delete(node);
    return elements;
  }

  /**
   * Expand known array elements and leave a marker for each dynamic alternative.
   */
  function paths(input: ts.Expression): (string | undefined)[] {
    return leaves(input).map((element) => {
      const value = element && c.value(unwrap(element));
      return value?.includes("{param}") ? undefined : value;
    });
  }

  /**
   * Connect every identified child router, retaining ordinary middleware in registration order.
   */
  function use(app: Router, node: ts.CallExpression) {
    const [first] = node.arguments;
    if (!first) return;
    const leaf = leaves(first)[0];
    const pathless =
      node.arguments.length === 1 ||
      (!!leaf && !!(router(leaf) || c.target(leaf) || c.type(leaf)?.getCallSignatures().length));
    const prefixes = pathless ? ["/"] : paths(first);
    const handlers = node.arguments.slice(pathless ? 0 : 1);
    const entries = handlers.flatMap((handler) => leaves(handler));
    for (const [index, handler] of entries.entries()) {
      if (!handler) continue;
      const child = router(handler);
      if (child && !child.route) {
        const parents = mounts.get(child.key) ?? [];
        for (const path of new Set(prefixes)) parents.push({ parent: app.key, path, node, index });
        mounts.set(child.key, parents);
      } else {
        rememberChain([handler]);
        for (const path of new Set(prefixes)) {
          if (path !== undefined) middleware.push({ router: app.key, path, handler, node, index });
        }
      }
    }
    if (prefixes.includes(undefined))
      c.fragment.diagnostics.push({
        code: "DYNAMIC_ROUTER_MOUNT",
        message: "Could not resolve all use() paths",
        ...c.location(node),
      });
    if (entries.includes(undefined))
      c.fragment.diagnostics.push({
        code: "DYNAMIC_MIDDLEWARE",
        message: "Could not expand all use() arguments",
        ...c.location(node),
      });
  }

  /**
   * Each mount chain carries its own prefixes and Express registration order.
   */
  function ancestry(key: Router["key"], visited = new Set<Router["key"]>()): MountChain[] {
    if (visited.has(key)) {
      c.fragment.diagnostics.push({
        code: "ROUTER_CYCLE",
        message: "Cyclic router mount",
        ...c.location(key),
      });
      return [];
    }
    const parents = mounts.get(key) ?? [];
    if (!parents.length) return [{ base: "", prefixKnown: true, parents: [] }];
    const next = new Set(visited).add(key);
    return parents.flatMap((mount) => {
      const { path } = mount;
      return ancestry(mount.parent, next).map((chain) => ({
        base: joinPath(chain.base, path ?? "/{dynamic}"),
        prefixKnown: chain.prefixKnown && path !== undefined,
        parents: [...chain.parents, { ...mount, router: mount.parent, base: chain.base }],
      }));
    });
  }

  return {
    id: "express",
    /**
     * Index all creators and mounts before registering the final endpoints and handlers.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          const written =
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
              ? node.left
              : ts.isDeleteExpression(node)
                ? node.expression
                : (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
                    (node.operator === ts.SyntaxKind.PlusPlusToken ||
                      node.operator === ts.SyntaxKind.MinusMinusToken)
                  ? node.operand
                  : undefined;
          if (
            written &&
            (ts.isPropertyAccessExpression(written) || ts.isElementAccessExpression(written))
          ) {
            const field = c.declaration(written);
            if (field && ts.isPropertyDeclaration(field)) {
              const assignments = writes.get(field) ?? [];
              assignments.push(node);
              writes.set(field, assignments);
            }
          }
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            (node.expression.name.text === "use" || verbs.has(node.expression.name.text))
          )
            registrations.push(node);
        });
      const routes = [];
      for (const node of registrations) {
        if (!ts.isPropertyAccessExpression(node.expression)) continue;
        const method = node.expression.name.text;
        const app = router(node.expression.expression);
        if (!app) continue;
        if (method === "use") {
          if (!app.route) use(app, node);
          continue;
        }
        const input = app.route ?? node.arguments[0];
        const handlers = app.route ? node.arguments : node.arguments.slice(1);
        if (!input || !handlers.length) continue;
        const alternatives = new Set(paths(input));
        if (alternatives.delete(undefined))
          c.fragment.diagnostics.push({
            code: "DYNAMIC_ROUTE",
            message: "Could not resolve all route paths",
            ...c.location(node),
          });
        routes.push({ app, method: method.toUpperCase(), alternatives, handlers, node });
      }
      for (const { app, method, alternatives, handlers, node } of routes) {
        rememberChain(handlers);
        const passes = passesRoute(handlers);
        for (const { base, prefixKnown, parents } of ancestry(app.key)) {
          const scope = [...parents, { router: app.key, base, node, index: 0 }];
          for (const route of alternatives) {
            if (route === undefined) continue;
            const path = joinPath(base, route);
            const label = `${method} ${path}`;
            const location = c.location(node);
            const properties = {
              ...(prefixKnown ? {} : { prefixKnown: false }),
              ...(passes ? { httpRoutePassing: true } : {}),
              // Express answers HEAD requests with a GET route.
              ...(method === "GET" ? { httpHeadServed: true } : {}),
            };
            const entry = c.addNode("api", label, node, {
              id: nodeId("api", location.file, location.line, label),
              runtime: "server",
              layer: "service",
              executionContexts: [
                {
                  name: "server",
                  confidence: "resolved",
                  evidence: "express-route-handler",
                  ...location,
                },
              ],
              endpoint: { protocol: "http", method, path },
              ...(Object.keys(properties).length ? { properties } : {}),
            });
            connectRegistration(entry, handlers, node, "http-route-handler");
            const preceding: ts.Expression[] = [];
            for (const level of scope)
              for (const item of middleware) {
                if (item.router !== level.router) continue;
                if (item.node === level.node && item.index >= level.index) continue;
                if (
                  item.node.getSourceFile() === level.node.getSourceFile() &&
                  item.node.getStart() > level.node.getStart()
                )
                  continue;
                const prefix = joinPath(level.base, item.path);
                if (prefix === "/" || prefix === path || path.startsWith(`${prefix}/`)) {
                  connectRegistration(
                    entry,
                    [item.handler],
                    item.node,
                    "http-middleware-registration",
                  );
                  preceding.push(item.handler);
                }
              }
            rememberChain([...preceding, ...handlers]);
          }
        }
      }
      c.fragment.unresolved.push(...registrationGaps.values());
    },

    /**
     * Express registration calls are already accounted for by route extraction.
     */
    call(node) {
      const access = node.expression;
      if (
        ts.isPropertyAccessExpression(access) &&
        (verbs.has(access.name.text) || ["use", "route"].includes(access.name.text)) &&
        router(access.expression)
      )
        return true;
      const receiver = ts.isPropertyAccessExpression(access) ? access.expression : access;
      const supplied = receiverRole(receiver);
      if (!supplied) return;
      const { role, roots } = supplied;
      const method = ts.isPropertyAccessExpression(access) ? access.name.text : undefined;
      if (
        role === "NextFunction"
          ? method !== undefined
          : !method || !runtimeMethods[role].has(method)
      )
        return;
      const owner = c.owner(node);
      const exported = method ? `${role}.${method}` : role;
      const boundary = c.addNode("external", `express::${exported}`, node, {
        id: `library:${owner.projectId}:express:${exported}`,
        runtime: "library",
        layer: "library",
        properties: {
          sourceRole: "reference",
          libraryModule: "express",
          libraryExport: exported,
          implementationCaptured: false,
        },
      });
      c.addEdge(owner, boundary, node, "library", "inferred", "express-registered-handler-input");
      if (role === "Response" && method === "redirect") redirect(node);
      // next() passes the request on to whichever handler follows in the chain that ran this one.
      // Each route already depends on every handler of its own chain, so a middleware shared by
      // many routes hands off to their handlers instead of depending on all of them.
      if (role === "NextFunction" && !node.arguments.length)
        for (const target of new Set(roots.flatMap((root) => [...(nextHandlers.get(root) ?? [])])))
          c.addEdge(
            owner,
            target,
            node,
            "call",
            "inferred",
            "express-next-registration-order",
          ).relation = "handoff";
      return true;
    },
  };
}
