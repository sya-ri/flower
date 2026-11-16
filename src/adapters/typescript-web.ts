import ts from "typescript";
import { nodeId, type GraphNode } from "../model.ts";
import {
  walk,
  expressionLabel,
  type TypeScriptContext,
  type TypeScriptRule,
} from "./typescript.ts";

/**
 * Join framework base paths without changing URL origins.
 */
function joinPath(...parts: string[]): string {
  return `/${parts
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/")}`;
}

/**
 * Factory returns exclude nested callbacks, which belong to different functions.
 */
function factoryReturns(declaration: ts.Declaration | undefined): ts.Expression[] {
  const candidate =
    declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (
    !candidate ||
    !(
      ts.isFunctionDeclaration(candidate) ||
      ts.isFunctionExpression(candidate) ||
      ts.isArrowFunction(candidate)
    ) ||
    !candidate.body
  )
    return [];
  if (!ts.isBlock(candidate.body)) return [candidate.body];
  const returned: ts.Expression[] = [];

  /**
   * Collect factory returns without entering implementations owned by nested functions.
   */
  const visit = (node: ts.Node) => {
    if (node !== candidate.body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isReturnStatement(node) && node.expression) returned.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(candidate.body);
  return returned;
}

/**
 * Web framework rules are optional composition above the general TypeScript adapter.
 */
export function webRules(c: TypeScriptContext): TypeScriptRule {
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
  const tables = new Map<string, GraphNode>();
  const tableNames: {
    /**
     * Schema variable name used by relational queries that expose a property name.
     */
    variable: string;

    /**
     * Storage graph node associated with the schema variable.
     */
    node: GraphNode;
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
    if (
      (ts.isNewExpression(node) && c.imported(node.expression)?.module === "hono") ||
      (ts.isCallExpression(node) && c.imported(node.expression)?.module === "express")
    ) {
      const result = { key: identity(node), prefix: "" };
      routers.set(result.key, result);
      return result;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const access = node.expression;
      if (access.name.text === "Router" && c.imported(access.expression)?.module === "express") {
        const result = { key: identity(node), prefix: "" };
        routers.set(result.key, result);
        return result;
      }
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
   * Link registrations to handler symbols and retain evidence for unknown handlers.
   */
  const connectHandlers = (
    entry: GraphNode,
    handlers: readonly ts.Expression[],
    evidence: string,
  ) => {
    for (const handler of handlers) {
      if (ts.isArrayLiteralExpression(handler)) {
        connectHandlers(entry, handler.elements, evidence);
        continue;
      }
      const target = c.target(handler);
      if (target) {
        if (entry.kind === "api") {
          target.layer = "service";
          target.runtime = "server";
        }
        c.addEdge(entry, target, handler, "call", "resolved", evidence);
      } else
        c.fragment.unresolved.push({
          from: entry.id,
          ...c.location(handler),
          expression: expressionLabel(handler).slice(0, 180),
          reason: "unresolved-route-handler",
        });
    }
  };

  /**
   * Find a storage definition through the compiler-resolved schema declaration.
   */
  const table = (node: ts.Node): GraphNode | undefined => {
    const decl = c.declaration(node);
    return decl ? tables.get(identity(decl)) : undefined;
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
    id: "web",

    /**
     * Collect routes, mounts, screens, and schema definitions before linking ordinary calls.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (
            ts.isVariableDeclaration(node) &&
            node.initializer &&
            ts.isCallExpression(node.initializer)
          ) {
            const call = node.initializer;
            const imported = c.imported(call.expression);
            if (
              imported?.module.startsWith("drizzle-orm/") &&
              ["sqliteTable", "pgTable", "mysqlTable"].includes(imported.name)
            ) {
              const name = c.value(call.arguments[0]);
              if (name) {
                const resource = c.addNode("store", name, node, {
                  runtime: "database",
                  layer: "data",
                  properties: { storage: "table", extractor: "drizzle-schema" },
                });
                tables.set(identity(node), resource);
                tableNames.push({ variable: node.name.getText(), node: resource });
              }
            }
          }
          if (!ts.isCallExpression(node)) return;
          if (ts.isCallExpression(node.expression)) {
            const factory = c.imported(node.expression.expression);
            if (
              factory?.module.startsWith("@tanstack/") &&
              ["createFileRoute", "createLazyFileRoute"].includes(factory.name)
            ) {
              const path = c.value(node.expression.arguments[0]);
              if (path !== undefined) {
                const options = node.arguments[0];
                const server =
                  options && ts.isObjectLiteralExpression(options)
                    ? options.properties.find(
                        (property) =>
                          ts.isPropertyAssignment(property) && property.name.getText() === "server",
                      )
                    : undefined;
                if (
                  server &&
                  ts.isPropertyAssignment(server) &&
                  ts.isObjectLiteralExpression(server.initializer)
                ) {
                  const handlers = server.initializer.properties.find(
                    (property) =>
                      ts.isPropertyAssignment(property) && property.name.getText() === "handlers",
                  );
                  if (
                    handlers &&
                    ts.isPropertyAssignment(handlers) &&
                    ts.isObjectLiteralExpression(handlers.initializer)
                  ) {
                    for (const handler of handlers.initializer.properties)
                      if (
                        (ts.isPropertyAssignment(handler) || ts.isMethodDeclaration(handler)) &&
                        /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(
                          handler.name.getText().replace(/["']/g, ""),
                        )
                      ) {
                        const method = handler.name.getText().replace(/["']/g, "");
                        const address = joinPath(
                          ...path
                            .split("/")
                            .filter((segment) => !/^_|^\(/.test(segment))
                            .map((segment) => segment.replace(/_$/, "").replace(/^\$$/, "*")),
                        );
                        const api = c.addNode("api", `${method} ${address}`, handler, {
                          runtime: "server",
                          layer: "service",
                          endpoint: { protocol: "http", method, path: address },
                        });
                        if (ts.isPropertyAssignment(handler))
                          connectHandlers(api, [handler.initializer], "tanstack-server-handler");
                        else {
                          const target = c.target(handler);
                          if (target) {
                            target.runtime = "server";
                            target.layer = "service";
                            c.addEdge(
                              api,
                              target,
                              handler,
                              "call",
                              "resolved",
                              "tanstack-server-handler",
                            );
                          }
                        }
                      }
                  } else
                    c.fragment.diagnostics.push({
                      code: "DYNAMIC_SERVER_HANDLERS",
                      message: "Could not statically read TanStack server handlers",
                      ...c.location(server),
                    });
                }
                const screenOptions =
                  options && ts.isObjectLiteralExpression(options)
                    ? options.properties.filter(
                        (property) =>
                          "name" in property &&
                          property.name &&
                          [
                            "component",
                            "loader",
                            "beforeLoad",
                            "errorComponent",
                            "pendingComponent",
                          ].includes(property.name.getText().replace(/["']/g, "")),
                      )
                    : [];
                if (server && !screenOptions.length) return;
                const screen = c.addNode("screen", path, node, {
                  runtime: "browser-ssr",
                  layer: "client",
                  properties: { framework: "tanstack-router" },
                });
                for (const property of screenOptions) {
                  if (
                    ts.isPropertyAssignment(property) &&
                    [
                      "component",
                      "loader",
                      "beforeLoad",
                      "errorComponent",
                      "pendingComponent",
                    ].includes(property.name.getText().replace(/["']/g, ""))
                  )
                    connectHandlers(screen, [property.initializer], "tanstack-route-option");
                  else if (
                    ts.isMethodDeclaration(property) &&
                    ["loader", "beforeLoad"].includes(property.name.getText())
                  ) {
                    const target = c.target(property);
                    if (target)
                      c.addEdge(
                        screen,
                        target,
                        property,
                        "call",
                        "resolved",
                        "tanstack-route-option",
                      );
                  }
                }
              }
            }
          }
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
          connectHandlers(entry, route.handlers, "http-route-handler");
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
            if (matches) connectHandlers(entry, item.handlers, "http-middleware-registration");
          }
        }
    },

    /**
     * Extract supported network and storage boundaries with their original call-site evidence.
     */
    call(node) {
      const expression = node.expression;
      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      const imported = c.imported(expression);
      if (
        ts.isCallExpression(expression) &&
        c.imported(expression.expression)?.module.startsWith("@tanstack/")
      )
        return true;
      if (imported?.module === "hono/client" || imported?.module.startsWith("@tanstack/"))
        return true;
      if (ts.isPropertyAccessExpression(expression) && router(expression.expression)) return true;
      const fetchDeclaration = ts.isIdentifier(expression) ? c.declaration(expression) : undefined;
      const shadowedFetch =
        fetchDeclaration &&
        c.files.some((file) => file.fileName === fetchDeclaration.getSourceFile().fileName);
      if (
        (ts.isIdentifier(expression) && expression.text === "fetch" && !shadowedFetch) ||
        (method === "fetch" &&
          ts.isPropertyAccessExpression(expression) &&
          /\benv\./.test(expression.expression.getText()))
      ) {
        let address = c.value(node.arguments[0]);
        if (
          !address &&
          node.arguments[0] &&
          ts.isNewExpression(node.arguments[0]) &&
          node.arguments[0].expression.getText() === "URL"
        ) {
          const path = c.value(node.arguments[0].arguments?.[0]),
            base = c.value(node.arguments[0].arguments?.[1]);
          if (path && base) {
            try {
              address = new URL(path, base).toString();
            } catch {
              /* Preserve unresolved request below. */
            }
          }
        }
        const options = node.arguments[1];
        const methodOption =
          options && ts.isObjectLiteralExpression(options)
            ? options.properties.find(
                (property) =>
                  ts.isPropertyAssignment(property) && property.name.getText() === "method",
              )
            : undefined;
        const verb =
          methodOption && ts.isPropertyAssignment(methodOption)
            ? c.value(methodOption.initializer)
            : "GET";
        const binding =
          ts.isPropertyAccessExpression(expression) &&
          ts.isPropertyAccessExpression(expression.expression)
            ? expression.expression.name.text
            : undefined;
        const targets = c.workspace.services.filter(
          (service) => binding && service.bindings.includes(binding),
        );
        c.fragment.requests.push({
          from: c.owner(node).id,
          protocol: "http",
          method: verb ?? "UNKNOWN",
          address: address ?? "{dynamic}",
          serviceId: c.source(node).serviceId,
          ...(targets.length === 1 ? { targetServiceId: targets[0].id } : {}),
          evidence: binding ? "service-binding-fetch" : "fetch",
          ...c.location(node),
        });
        return true;
      }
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
      if (
        [
          "from",
          "innerJoin",
          "leftJoin",
          "rightJoin",
          "fullJoin",
          "insert",
          "update",
          "delete",
        ].includes(method) &&
        node.arguments[0]
      ) {
        const resource = table(node.arguments[0]);
        if (resource) {
          c.addEdge(
            c.owner(node),
            resource,
            node,
            ["insert", "update", "delete"].includes(method) ? "write" : "read",
            "resolved",
            "drizzle-table-reference",
          );
          return true;
        }
      }
      if (
        ["findMany", "findFirst"].includes(method) &&
        ts.isPropertyAccessExpression(expression) &&
        ts.isPropertyAccessExpression(expression.expression)
      ) {
        const member = expression.expression;
        if (
          ts.isPropertyAccessExpression(member.expression) &&
          member.expression.name.text === "query"
        ) {
          const resources = tableNames.filter(
            (item) =>
              item.variable === member.name.text &&
              item.node.projectId === c.source(node).projectId,
          );
          if (resources.length === 1) {
            c.addEdge(
              c.owner(node),
              resources[0].node,
              node,
              "read",
              "inferred",
              "drizzle-relational-table-name",
            );
            return true;
          }
        }
      }
      if (["prepare", "query", "execute", "raw"].includes(method)) {
        const sql = c.value(node.arguments[0]);
        if (sql && /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql)) {
          const write = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
          for (const match of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+["`[]?([\w.]+)/gi)) {
            const name = match[1];
            const candidates = tableNames.filter(
              (item) =>
                item.node.label === name && item.node.projectId === c.source(node).projectId,
            );
            const resource =
              candidates.length === 1
                ? candidates[0].node
                : c.addNode("store", name, node, {
                    id: `store:sql:${c.source(node).serviceId}:${name}`,
                    runtime: "database",
                    layer: "data",
                    properties: { storage: "table", sourceRole: "reference" },
                  });
            c.addEdge(
              c.owner(node),
              resource,
              node,
              write ? "write" : "read",
              "inferred",
              "sql-literal-table",
            );
          }
          return true;
        }
      }
    },
  };
}
