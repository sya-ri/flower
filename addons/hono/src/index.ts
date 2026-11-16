import ts from "typescript";
import { nodeId } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { joinPath, factoryReturns, connectHandlers } from "@flower-code-analysis/typescript/rules";

/**
 * Extract Hono routes, middleware, and typed RPC calls without contributing language syntax to the core.
 */
export function honoRules(c: TypeScriptContext): TypeScriptRule {
  const routers = new Map<
    string,
    {
      /**
       * Source-derived router identity shared by mounts and route registrations.
       */
      key: string;

      /**
       * Static base path applied to this router instance.
       */
      prefix: string;
    }
  >();

  const mounts: {
    /**
     * Parent router identity contributing a mount prefix.
     */
    parent: string;

    /**
     * Child router identity mounted beneath the parent.
     */
    child: string;

    /**
     * Static path contributed by this route or middleware registration.
     */
    path: string;
  }[] = [];

  const routes: {
    /**
     * Router identity used to associate a registration with its mount ancestry.
     */
    router: string;

    /**
     * Operation name or HTTP verb matched together with the destination path.
     */
    method: string;

    /**
     * Static path contributed by this route or middleware registration.
     */
    path: string;

    /**
     * Registration syntax retained for source locations and handler lookup.
     */
    node: ts.CallExpression;

    /**
     * Handler expressions retained for symbol linking and unresolved-call evidence.
     */
    handlers: readonly ts.Expression[];
  }[] = [];

  const middleware: {
    /**
     * Router identity used to associate a registration with its mount ancestry.
     */
    router: string;

    /**
     * Static path contributed by this route or middleware registration.
     */
    path: string;

    /**
     * Registration syntax retained for source locations and handler lookup.
     */
    node: ts.CallExpression;

    /**
     * Handler expressions retained for symbol linking and unresolved-call evidence.
     */
    handlers: readonly ts.Expression[];
  }[] = [];

  /**
   * Identify router and schema declarations by their original source offsets.
   */
  const identity = (node: ts.Node) => `${c.location(node).file}@${node.getStart()}`;

  /**
   * Resolve static routers through aliases, chained builders, base paths, and supported factories.
   */
  const router = (
    node: ts.Node,
    seen = new Set<ts.Node>(),
  ):
    | {
        /**
         * Source-derived router identity shared by mounts and route registrations.
         */
        key: string;

        /**
         * Static base path applied to this router instance.
         */
        prefix: string;
      }
    | undefined => {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isAwaitExpression(node))
      return router(node.expression, visited);
    if (ts.isNewExpression(node) && c.imported(node.expression)?.module === "hono") {
      const result = { key: identity(node), prefix: "" };
      routers.set(result.key, result);
      return result;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const access = node.expression;

      const base = router(access.expression, visited);
      if (base) {
        if (access.name.text === "basePath") {
          const path = c.value(node.arguments[0]);
          if (path === undefined) return;
          const result = { key: identity(node), prefix: joinPath(base.prefix, path) };
          routers.set(result.key, result);
          return result;
        }
        return base;
      }
    }
    if (ts.isCallExpression(node)) {
      const returned = factoryReturns(c.declaration(node.expression)).map((expression) =>
        router(expression, visited),
      );
      if (returned.length && returned.every((item) => item && item.key === returned[0]?.key))
        return returned[0];
    }
    const decl = c.declaration(node);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
      return router(decl.initializer, visited);
  };

  /**
   * Expand router mount ancestry into route prefixes while stopping at cycles.
   */
  const prefixes = (key: string, seen = new Set<string>()): string[] => {
    if (seen.has(key)) {
      c.fragment.diagnostics.push({
        code: "ROUTER_CYCLE",
        message: "Cyclic router mount",
        file: routes.find((route) => route.router === key)?.node.getSourceFile().fileName,
      });
      return [];
    }
    const parents = mounts.filter((mount) => mount.child === key);
    const own = routers.get(key)?.prefix ?? "";
    return parents.length
      ? parents.flatMap((mount) =>
          prefixes(mount.parent, new Set([...seen, key])).map((prefix) =>
            joinPath(prefix, mount.path, own),
          ),
        )
      : [own];
  };

  /**
   * Collect parent router identities used to attach inherited middleware.
   */
  const ancestors = (key: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(key)) return seen;
    seen.add(key);
    for (const mount of mounts.filter((mount) => mount.child === key))
      ancestors(mount.parent, seen);
    return seen;
  };

  /**
   * Resolve supported Hono clients and factories to their static URL prefixes.
   */
  const rpcClient = (
    node: ts.Node,
    seen = new Set<ts.Node>(),
  ):
    | {
        /**
         * Static client URL prefix, or an empty string when only a relative address is known.
         */
        base: string;
      }
    | undefined => {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return rpcClient(node.expression, visited);
    if (ts.isCallExpression(node)) {
      const imported = c.imported(node.expression);
      if (imported?.module === "hono/client" && imported.name === "hc")
        return { base: c.value(node.arguments[0]) ?? "" };
      const returned = factoryReturns(c.declaration(node.expression)).map((expression) =>
        rpcClient(expression, visited),
      );
      if (returned.length && returned.every((item) => item && item.base === returned[0]?.base))
        return returned[0];
    }
    const decl = c.declaration(node);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
      return rpcClient(decl.initializer, visited);
  };
  return {
    id: "hono",
    /**
     * Register static routes and inherited handlers before extracting calls.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;

          if (!ts.isPropertyAccessExpression(node.expression)) return;

          const method = node.expression.name.text.toLowerCase();

          const app = router(node.expression.expression);

          if (!app) return;

          if (method === "route" && node.arguments[1]) {
            const child = router(node.arguments[1]);
            const path = c.value(node.arguments[0]);
            if (child && path !== undefined)
              mounts.push({ parent: app.key, child: child.key, path });
            else
              c.fragment.diagnostics.push({
                code: "DYNAMIC_ROUTER_MOUNT",
                message: "Could not resolve router mount",
                ...c.location(node),
              });
          } else if (
            ["get", "post", "put", "patch", "delete", "head", "options", "all"].includes(method)
          ) {
            const path = c.value(node.arguments[0]);
            if (path !== undefined)
              routes.push({
                router: app.key,
                method: method.toUpperCase(),
                path,
                node,
                handlers: node.arguments.slice(1),
              });
            else
              c.fragment.diagnostics.push({
                code: "DYNAMIC_ROUTE",
                message: "Could not resolve route path",
                ...c.location(node),
              });
          } else if (method === "use") {
            const path = c.value(node.arguments[0]);
            middleware.push({
              router: app.key,
              path: path ?? "*",
              node,
              handlers: node.arguments.slice(path === undefined ? 0 : 1),
            });
          }
        });

      for (const route of routes)
        for (const prefix of prefixes(route.router)) {
          const path = joinPath(prefix, route.path);
          const entry = c.addNode("api", `${route.method} ${path}`, route.node, {
            id: nodeId(
              "api",
              c.location(route.node).file,
              c.location(route.node).line,
              `${route.method} ${path}`,
            ),
            runtime: "server",
            layer: "service",
            endpoint: { protocol: "http", method: route.method, path },
          });
          connectHandlers(c, entry, route.handlers, "http-route-handler");
          const keys = ancestors(route.router);
          for (const item of middleware.filter((item) => keys.has(item.router))) {
            if (
              item.node.getSourceFile() === route.node.getSourceFile() &&
              item.node.getStart() > route.node.getStart()
            )
              continue;
            const matches =
              item.path === "*" ||
              prefixes(item.router).some((prefix) =>
                path.startsWith(joinPath(prefix, item.path.replace(/\*.*$/, ""))),
              );
            if (matches) connectHandlers(c, entry, item.handlers, "http-middleware-registration");
          }
        }
    },
    /**
     * Recognize calls owned by this framework and retain their boundary evidence.
     */
    call(node) {
      const expression = node.expression;

      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";

      if (ts.isPropertyAccessExpression(expression) && router(expression.expression)) return true;

      if (
        /^\$(get|post|put|patch|delete|head|options)$/.test(method) &&
        ts.isPropertyAccessExpression(expression)
      ) {
        const segments: string[] = [];
        let cursor: ts.Expression = expression.expression;
        while (ts.isPropertyAccessExpression(cursor) || ts.isElementAccessExpression(cursor)) {
          segments.unshift(
            ts.isPropertyAccessExpression(cursor)
              ? cursor.name.text
              : (c.value(cursor.argumentExpression) ?? ":param"),
          );
          cursor = cursor.expression;
        }
        const client = rpcClient(cursor);
        if (client) {
          c.fragment.requests.push({
            from: c.owner(node).id,
            protocol: "http",
            method: method.slice(1).toUpperCase(),
            address: `${client.base.replace(/\/$/, "")}${joinPath(...segments)}`,
            serviceId: c.source(node).serviceId,
            evidence: "hono-rpc",
            ...c.location(node),
          });
          return true;
        }
      }
    },
  };
}
