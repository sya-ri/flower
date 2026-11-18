import ts from "typescript";
import { METHODS } from "node:http";
import { nodeId } from "flower-code-analysis";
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
  const escapedConstants = new Set<ts.Declaration>();
  const runtimeParameters = new Map<ts.Declaration, keyof typeof runtimeMethods | "NextFunction">();
  const nextHandlers = new Map<ts.Declaration, Set<ReturnType<TypeScriptContext["owner"]>>>();

  /**
   * Retain the registered signature and the source implementation for each local handler.
   */
  function handlerSignature(
    input: ts.Expression,
    seen = new Set<ts.Node>(),
  ): ts.SignatureDeclaration | undefined {
    if (seen.has(input)) return;
    seen.add(input);
    const declaration = c.declaration(input) ?? input;
    if (
      ts.isArrowFunction(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isFunctionDeclaration(declaration) ||
      ts.isMethodDeclaration(declaration)
    )
      return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer)
      return handlerSignature(declaration.initializer, seen);
    if (ts.isCallExpression(input)) {
      const returned = completeFactoryReturns(c.declaration(input.expression));
      if (returned?.length === 1) return handlerSignature(returned[0], seen);
    }
  }

  /**
   * A normal next() can continue to the next non-error handler in this registration chain.
   */
  function rememberChain(handlers: readonly ts.Expression[]) {
    const chain = handlers
      .flatMap((entry) => leaves(entry))
      .map((handler) => {
        const signature = handler && handlerSignature(handler);
        const shortened = signature?.parameters.findIndex(
          (parameter) => parameter.initializer || parameter.dotDotDotToken,
        );
        const arity =
          shortened !== undefined && shortened >= 0 ? shortened : signature?.parameters.length;
        return { signature, error: arity === 4, target: signature && c.target(signature) };
      });
    for (const [index, { signature, error }] of chain.entries()) {
      if (!signature) continue;
      const offset = error ? 1 : 0;
      const [request, response, next] = signature.parameters.slice(offset);
      if (request) runtimeParameters.set(request, "Request");
      if (response) runtimeParameters.set(response, "Response");
      if (!next) continue;
      runtimeParameters.set(next, "NextFunction");
      if (offset) continue;
      const following = chain.slice(index + 1).find((item) => !item.error)?.target;
      if (following && following.id !== chain[index].target?.id) {
        const targets = nextHandlers.get(next) ?? new Set();
        targets.add(following);
        nextHandlers.set(next, targets);
      }
    }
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
        const returned = completeFactoryReturns(c.declaration(node.expression))?.map((value) =>
          router(value, seen),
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
   * Expand known array elements and leave a marker for each dynamic alternative.
   */
  function paths(input: ts.Expression): (string | undefined)[] {
    return leaves(input).map((element) => {
      const value = element && (c.value(unwrap(element)) ?? exportedLiteral(element));
      return value?.includes("{param}") ? undefined : value;
    });
  }

  /**
   * A default-exported object leaf can supply a mount path when only scalar reads are captured.
   */
  function exportedLiteral(node: ts.Expression): string | undefined {
    if (!ts.isPropertyAccessExpression(node) || c.writes(node).length) return;
    let root = node.expression;
    while (ts.isPropertyAccessExpression(root)) root = root.expression;
    const owner = c.binding(root);
    const declaration = c.declaration(node);
    if (
      !owner ||
      !ts.isExportAssignment(owner) ||
      !ts.isObjectLiteralExpression(owner.expression) ||
      escapedConstants.has(owner) ||
      !declaration ||
      !ts.isPropertyAssignment(declaration) ||
      !ts.isStringLiteralLike(declaration.initializer)
    )
      return;
    return declaration.initializer.text;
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
          if (
            ts.isIdentifier(node) &&
            (ts.isPropertyAccessExpression(node.parent)
              ? node.parent.expression === node
              : ts.isExpression(node) &&
                !ts.isImportClause(node.parent) &&
                !ts.isImportSpecifier(node.parent) &&
                !ts.isNamespaceImport(node.parent))
          ) {
            const binding = c.binding(node);
            if (
              binding &&
              ts.isExportAssignment(binding) &&
              ts.isObjectLiteralExpression(binding.expression)
            ) {
              let access: ts.Node = node;
              while (
                ts.isPropertyAccessExpression(access.parent) &&
                access.parent.expression === access
              )
                access = access.parent;
              const type = c.type(access);
              if (
                !type ||
                !(
                  type.flags &
                  (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)
                )
              )
                escapedConstants.add(binding);
            }
          }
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
        for (const { base, prefixKnown, parents } of ancestry(app.key)) {
          const scope = [...parents, { router: app.key, base, node, index: 0 }];
          for (const route of alternatives) {
            if (route === undefined) continue;
            const path = joinPath(base, route);
            const label = `${method} ${path}`;
            const location = c.location(node);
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
              ...(prefixKnown ? {} : { properties: { prefixKnown: false } }),
            });
            connectHandlers(c, entry, handlers, "http-route-handler");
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
                  connectHandlers(c, entry, [item.handler], "http-middleware-registration");
                  preceding.push(item.handler);
                }
              }
            rememberChain([...preceding, ...handlers]);
          }
        }
      }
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
      const binding = c.binding(receiver);
      const role = binding && runtimeParameters.get(binding);
      if (!role) return;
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
      if (role === "NextFunction" && !node.arguments.length)
        for (const target of nextHandlers.get(binding!) ?? [])
          c.addEdge(owner, target, node, "call", "inferred", "express-next-registration-order");
      return true;
    },
  };
}
