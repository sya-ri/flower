import ts from "typescript";
import { nodeId, type GraphNode } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { joinPath, factoryReturns, connectHandlers } from "@flower-code-analysis/typescript/rules";
import { addHttpInput } from "@flower-code-analysis/fetch/request";

/**
 * Extract Hono routes, middleware, and typed RPC calls without contributing language syntax to the core.
 */
export function honoRules(c: TypeScriptContext): TypeScriptRule {
  /**
   * Hono's identity helper exposes the supplied middleware body without executing its factory.
   */
  const unwrapHandler = (handler: ts.Expression): readonly ts.Expression[] | undefined => {
    if (!ts.isCallExpression(handler)) return;
    const imported = c.imported(handler.expression);
    if (imported?.module === "hono/factory" && imported.name === "createMiddleware")
      return handler.arguments.slice(0, 1);
  };
  const instances = new Map<
    ts.Node,
    {
      /**
       * Factory-call identity separates independently constructed apps.
       */
      key: string;

      /**
       * Mounting the returned app contributes its own prefix through ancestry.
       */
      prefix: string;
    }
  >();
  const inherited = new Map<string, string>();
  const scopedRoutes = new Map<
    string,
    {
      /**
       * Addressable route contributed during preparation.
       */
      node: GraphNode;

      /**
       * Mount ancestors distinguish separately constructed clients sharing an HTTP path.
       */
      roots: Set<string>;
    }
  >();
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

    /**
     * Error callbacks receive their context after the error argument.
     */
    contextIndex: number;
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
      const existing = instances.get(node);
      if (existing) return existing;
      const returned = factoryReturns(c.declaration(node.expression)).map((expression) =>
        router(expression, visited),
      );
      if (returned.length && returned.every((item) => item && item.key === returned[0]?.key)) {
        const base = returned[0]!;
        const result = { key: identity(node), prefix: "" };
        instances.set(node, result);
        routers.set(result.key, result);
        inherited.set(result.key, base.key);
        mounts.push({ parent: result.key, child: base.key, path: "" });
        return result;
      }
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
   * Follow source-declared Hono types without guessing a destination from a client variable name.
   */
  const typeRouters = (node: ts.Node, seen = new Set<ts.Node>()): string[] | undefined => {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    if (ts.isParenthesizedTypeNode(node)) return typeRouters(node.type, visited);
    if (ts.isTypeQueryNode(node)) {
      const value = router(node.exprName);
      if (value) return [value.key];
      const returned = factoryReturns(c.declaration(node.exprName)).map((expression) =>
        router(expression),
      );
      if (returned.length && returned.every(Boolean))
        return [...new Set(returned.map((item) => item!.key))];
    }
    if (ts.isTypeReferenceNode(node)) {
      const imported = c.imported(node.typeName);
      if (
        (node.typeName.getText() === "ReturnType" ||
          (imported?.module === "hono/client" && imported.name === "ApplyGlobalResponse")) &&
        node.typeArguments?.[0]
      )
        return typeRouters(node.typeArguments[0], visited);
      const declaration = c.declaration(node.typeName);
      if (declaration && ts.isTypeAliasDeclaration(declaration))
        return typeRouters(declaration.type, visited);
    }
    if (ts.isUnionTypeNode(node)) {
      const roots = node.types.map((type) => typeRouters(type, visited));
      if (roots.every((items) => items !== undefined))
        return [...new Set(roots.flatMap((items) => items!))];
    }
  };

  const contexts = new Set<ts.Declaration>();
  const nextCallbacks = new Set<ts.Declaration>();
  const contextMethods = new Set([
    "json",
    "text",
    "html",
    "body",
    "redirect",
    "notFound",
    "status",
    "header",
    "get",
    "set",
    "newResponse",
  ]);
  const requestMethods = new Set([
    "param",
    "query",
    "queries",
    "header",
    "parseBody",
    "valid",
    "json",
    "text",
    "arrayBuffer",
    "blob",
    "formData",
  ]);

  /**
   * Framework registrations establish context identity without relying on a parameter's spelling.
   */
  const rememberContext = (handler: ts.Node, index = 0, seen = new Set<ts.Node>()): void => {
    if (seen.has(handler)) return;
    const visited = new Set([...seen, handler]);
    if (ts.isArrayLiteralExpression(handler)) {
      for (const item of handler.elements) rememberContext(item, index, visited);
      return;
    }
    if (ts.isCallExpression(handler)) {
      const imported = c.imported(handler.expression);
      if (imported?.module === "hono/factory" && imported.name === "createMiddleware") {
        if (handler.arguments[0]) rememberContext(handler.arguments[0], index, visited);
      } else
        for (const returned of factoryReturns(c.declaration(handler.expression)))
          rememberContext(returned, index, visited);
      return;
    }
    const declaration = c.declaration(handler);
    const implementation =
      declaration && ts.isVariableDeclaration(declaration)
        ? declaration.initializer
        : (declaration ?? handler);
    if (
      implementation &&
      (ts.isFunctionDeclaration(implementation) ||
        ts.isFunctionExpression(implementation) ||
        ts.isArrowFunction(implementation) ||
        ts.isMethodDeclaration(implementation))
    ) {
      if (implementation.parameters[index]) contexts.add(implementation.parameters[index]);
      if (index === 0 && implementation.parameters[1])
        nextCallbacks.add(implementation.parameters[1]);
    } else if (implementation && implementation !== handler)
      rememberContext(implementation, index, visited);
  };

  /**
   * Exact declaration identity keeps ordinary objects with json/get methods outside Hono rules.
   */
  const isContext = (node: ts.Node, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(node)) return false;
    const declaration = c.declaration(node);
    if (declaration && contexts.has(declaration)) return true;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
      return isContext(declaration.initializer, new Set([...seen, node]));
    if (
      declaration &&
      ts.isParameter(declaration) &&
      declaration.type &&
      ts.isTypeReferenceNode(declaration.type)
    ) {
      const imported = c.imported(declaration.type.typeName);
      return imported?.module === "hono" && imported.name === "Context";
    }
    return false;
  };

  /**
   * Consume portable transport facts without depending on a platform-specific analyzer.
   */
  function transport(node: ts.CallExpression): GraphNode | undefined {
    let options: ts.Node | undefined = node.arguments[1];
    while (options && (ts.isParenthesizedExpression(options) || ts.isAsExpression(options)))
      options = options.expression;
    if (!options || !ts.isObjectLiteralExpression(options)) return;
    let fetch: ts.Node | undefined;
    for (const property of options.properties) {
      if (ts.isSpreadAssignment(property)) {
        fetch = undefined;
        continue;
      }
      const name =
        ts.isIdentifier(property.name) ||
        ts.isStringLiteralLike(property.name) ||
        ts.isNumericLiteral(property.name)
          ? property.name.text
          : ts.isComputedPropertyName(property.name) &&
              ts.isStringLiteralLike(property.name.expression)
            ? property.name.expression.text
            : undefined;
      if (name === undefined) fetch = undefined;
      else if (name === "fetch")
        fetch = ts.isPropertyAssignment(property)
          ? property.initializer
          : ts.isShorthandPropertyAssignment(property)
            ? property.name
            : undefined;
    }
    const seen = new Set<ts.Node>();
    while (fetch && !seen.has(fetch)) {
      seen.add(fetch);
      if (
        ts.isParenthesizedExpression(fetch) ||
        ts.isAsExpression(fetch) ||
        ts.isNonNullExpression(fetch)
      ) {
        fetch = fetch.expression;
        continue;
      }
      const declaration = c.declaration(fetch);
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer
      ) {
        fetch = declaration.initializer;
        continue;
      }
      const location = c.location(fetch);
      return [...(c.workspace.previous?.nodes ?? []), ...c.fragment.nodes].find(
        (candidate) =>
          candidate.properties?.sourceRole === "transport" &&
          candidate.properties.transportProtocol === "http" &&
          candidate.file === location.file &&
          candidate.line === location.line &&
          candidate.column === location.column,
      );
    }
  }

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

        /**
         * URL generation requires a known client base, independently of route type evidence.
         */
        baseKnown: boolean;

        /**
         * Source-declared app instances admitted by this client's exported route type.
         */
        roots?: string[];

        /**
         * Portable transport provenance; null retains conflicting factory return targets.
         */
        transport?: GraphNode | null;
      }
    | undefined => {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return rpcClient(node.expression, visited);
    if (ts.isCallExpression(node)) {
      const imported = c.imported(node.expression);
      if (imported?.module === "hono/client" && imported.name === "hc")
        return {
          base: c.value(node.arguments[0]) ?? "",
          baseKnown: c.value(node.arguments[0]) !== undefined,
          roots: node.typeArguments?.[0] ? typeRouters(node.typeArguments[0]) : undefined,
          transport: transport(node),
        };
      const returned = factoryReturns(c.declaration(node.expression)).map((expression) =>
        rpcClient(expression, visited),
      );
      if (returned.length && returned.every((item) => item && item.base === returned[0]?.base))
        return {
          base: returned[0]!.base,
          baseKnown: returned.every((item) => item!.baseKnown),
          roots: returned.every((item) => item!.roots !== undefined)
            ? [...new Set(returned.flatMap((item) => item!.roots!))]
            : undefined,
          transport: returned.every(
            (item) =>
              JSON.stringify(item!.transport?.properties) ===
                JSON.stringify(returned[0]!.transport?.properties) &&
              (item!.transport === null) === (returned[0]!.transport === null),
          )
            ? returned[0]!.transport
            : null,
        };
    }
    const decl = c.declaration(node);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
      return rpcClient(decl.initializer, visited);
  };
  /**
   * Endpoint aliases retain their accumulated RPC path instead of becoming independent clients.
   */
  function endpoint(
    node: ts.Node,
    seen = new Set<ts.Node>(),
  ):
    | {
        /**
         * Captured client configuration and route scope shared by endpoint aliases.
         */
        client: NonNullable<ReturnType<typeof rpcClient>>;
        /**
         * Ordered literal path segments accumulated before the RPC method.
         */
        segments: string[];
      }
    | undefined {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      !(declaration.parent.flags & ts.NodeFlags.Const)
    )
      return;
    const client = rpcClient(node);
    if (client) return { client, segments: [] };
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = endpoint(node.expression, visited);
      const key = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : (c.value(node.argumentExpression) ?? ":param");
      return base && { client: base.client, segments: [...base.segments, key] };
    }
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
      return endpoint(declaration.initializer, visited);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return endpoint(node.expression, visited);
  }

  /**
   * A client path helper generates a URL without dispatching an HTTP request.
   */
  function pathValue(node: ts.Node): string | undefined {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "$path"
    )
      return;
    const route = endpoint(node.expression.expression);
    if (route?.client.baseKnown)
      return `${route.client.base.replace(/\/$/, "")}${joinPath(...route.segments)}`;
  }
  /**
   * Public response protocols require selected Hono declarations or an awaited captured RPC call.
   */
  function responseType(type: ts.Type | undefined, seen = new Set<ts.Type>()): boolean {
    if (!type || seen.has(type)) return false;
    seen.add(type);
    if (type.isUnion()) return type.types.every((item) => responseType(item, new Set(seen)));
    if (type.isIntersection()) return type.types.some((item) => responseType(item, new Set(seen)));
    if (type.flags & ts.TypeFlags.TypeParameter) return responseType(type.getConstraint(), seen);
    return (
      type.symbol?.name === "ClientResponse" &&
      !!type.symbol.declarations?.some(
        (declaration) => c.declarationProvider(declaration)?.name === "hono",
      )
    );
  }

  /**
   * Follow response values through captured aliases and wrappers without classifying arbitrary json methods.
   */
  function response(node: ts.Node, seen = new Set<ts.Node>(), awaited = false): boolean {
    if (seen.has(node)) return false;
    const visited = new Set([...seen, node]);
    if (responseType(c.type(node))) return true;
    if (ts.isAwaitExpression(node)) return response(node.expression, visited, true);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return response(node.expression, visited, awaited);
    const binding = c.binding(node);
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const &&
      binding.initializer
    )
      return response(binding.initializer, visited, awaited);
    if (
      awaited &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^\$(get|post|put|patch|delete|head|options)$/.test(node.expression.name.text)
    ) {
      let root: ts.Node = node.expression.expression;
      while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))
        root = root.expression;
      if (rpcClient(root)) return true;
    }
    const values = c.values(node);
    return (
      !!values?.length &&
      values.every((value) => value.node !== node && response(value.node, visited, awaited))
    );
  }

  /**
   * Explicit runtime edges also replace generic gaps when Hono runs in a separate executable.
   */
  function runtimeValue(node: ts.Node, name: string) {
    return c.addNode("external", `hono::${name}`, node, {
      id: `library:${c.source(node).projectId}:hono:${name}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: "hono",
        libraryExport: name,
        implementationCaptured: false,
      },
    });
  }

  /**
   * Calling a runtime value records execution separately from obtaining the value itself.
   */
  function boundary(node: ts.CallExpression, name: string, evidence: string): true {
    const target = runtimeValue(node, name);
    c.addEdge(c.owner(node), target, node, "library", "resolved", evidence);
    return true;
  }

  return {
    id: "hono",
    value: pathValue,
    /**
     * Registered middleware's Next value survives source wrappers and callback forwarding.
     */
    resolveValue(node, path) {
      if (path.length) return;
      const declaration = c.binding(node);
      if (declaration && nextCallbacks.has(declaration) && !c.callSites(declaration.parent).length)
        return [{ node, target: runtimeValue(node, "Next") }];
    },
    /**
     * Register static routes and inherited handlers before extracting calls.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          router(node);
          const imported = c.imported(node.expression);
          if (
            imported?.module === "hono/client" &&
            imported.name === "hc" &&
            node.arguments[0] &&
            node.arguments[1]
          ) {
            const base = c.value(node.arguments[0]);
            if (base !== undefined)
              for (const value of c.values(node.arguments[1], ["fetch"]) ?? []) {
                if (value.absent || !ts.isFunctionLike(value.node) || !value.node.parameters[0])
                  continue;
                addHttpInput(c, value.node.parameters[0].name, {
                  address: `${base.replace(/\/$/, "")}/{param}`,
                  inputKind: "url",
                  module: "hono/client",
                  exported: "hc fetch",
                });
              }
          }
          if (
            imported?.module === "hono/client" &&
            imported.name === "hc" &&
            node.typeArguments?.[0]
          )
            typeRouters(node.typeArguments[0]);
        });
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
              contextIndex: 0,
            });
          } else if (method === "onError" || method === "notFound") {
            middleware.push({
              router: app.key,
              path: "*",
              node,
              handlers: node.arguments,
              contextIndex: method === "onError" ? 1 : 0,
            });
          }
        });

      for (const route of routes) for (const handler of route.handlers) rememberContext(handler);
      for (const item of middleware)
        for (const handler of item.handlers) rememberContext(handler, item.contextIndex);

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
            executionContexts: [
              {
                name: "server",
                confidence: "resolved",
                evidence: "hono-route-handler",
                ...c.location(route.node),
              },
            ],
            layer: "service",
            endpoint: { protocol: "http", method: route.method, path },
            // Hono answers HEAD requests with a GET route.
            ...(route.method === "GET" ? { properties: { httpHeadServed: true } } : {}),
          });
          connectHandlers(c, entry, route.handlers, "http-route-handler", new Set(), unwrapHandler);
          const keys = ancestors(route.router);
          const scoped = scopedRoutes.get(entry.id) ?? { node: entry, roots: new Set<string>() };
          for (const key of keys) scoped.roots.add(key);
          scopedRoutes.set(entry.id, scoped);
          const pending = [...keys];
          while (pending.length) {
            const base = inherited.get(pending.pop()!);
            if (base && !keys.has(base)) {
              keys.add(base);
              pending.push(base);
            }
          }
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
            if (matches)
              connectHandlers(
                c,
                entry,
                item.handlers,
                "http-middleware-registration",
                new Set(),
                unwrapHandler,
              );
          }
        }
    },
    /**
     * Recognize calls owned by this framework and retain their boundary evidence.
     */
    call(node) {
      const expression = node.expression;
      const helper = c.imported(expression);
      if (helper?.module === "hono/factory" && helper.name === "createMiddleware")
        return boundary(node, "createMiddleware", "hono-helper");

      const method = ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
      if (method === "$path" && ts.isPropertyAccessExpression(expression)) {
        const address = pathValue(node);
        if (address !== undefined) {
          const location = c.location(node);
          const value = c.addNode("external", "hono/client::$path", node, {
            id: `hono-address:${location.file}:${location.line}:${location.column}`,
            runtime: "library",
            layer: "library",
            properties: {
              sourceRole: "reference",
              display: "detail",
              libraryModule: "hono/client",
              libraryExport: "$path",
              implementationCaptured: false,
              valueType: "string",
              stringValue: address,
            },
          });
          c.addEdge(c.owner(node), value, node, "reference", "resolved", "hono-rpc-address");
          return true;
        }
      }
      const callbackDeclaration = c.declaration(expression);
      if (
        callbackDeclaration &&
        ts.isMethodSignature(callbackDeclaration) &&
        ts.isInterfaceDeclaration(callbackDeclaration.parent) &&
        callbackDeclaration.parent.name.text === "ExecutionContext" &&
        c.declarationProvider(callbackDeclaration)?.name === "hono" &&
        ["waitUntil", "passThroughOnException"].includes(method)
      )
        return boundary(node, `ExecutionContext.${method}`, "hono-execution-context");
      if (callbackDeclaration && nextCallbacks.has(callbackDeclaration))
        return boundary(node, "Next", "hono-next");

      if (ts.isPropertyAccessExpression(expression)) {
        const receiver = expression.expression;
        if (contextMethods.has(method) && isContext(receiver))
          return boundary(node, `Context.${method}`, "hono-context");
        if (
          requestMethods.has(method) &&
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === "req" &&
          isContext(receiver.expression)
        )
          return boundary(node, `HonoRequest.${method}`, "hono-request");
        if (
          ["json", "text", "arrayBuffer", "blob", "bytes", "formData", "clone"].includes(method) &&
          response(receiver)
        )
          return boundary(node, `ClientResponse.${method}`, "hono-response");
        if (
          ts.isPropertyAccessExpression(receiver) &&
          response(receiver.expression) &&
          ((receiver.name.text === "headers" &&
            ["get", "has", "forEach", "entries", "keys", "values"].includes(method)) ||
            (receiver.name.text === "body" &&
              ["cancel", "getReader", "pipeTo", "pipeThrough"].includes(method)))
        )
          return boundary(node, `ClientResponse.${receiver.name.text}.${method}`, "hono-response");
      }

      if (ts.isPropertyAccessExpression(expression)) {
        const application = router(expression.expression);
        if (application) {
          if (method === "fetch")
            for (const route of scopedRoutes.values())
              if (route.roots.has(application.key))
                c.addEdge(
                  c.owner(node),
                  route.node,
                  node,
                  "dispatch",
                  "inferred",
                  "hono-router-dispatch",
                );
          return boundary(node, `Hono.${method}`, "hono-application");
        }
      }

      if (
        /^\$(get|post|put|patch|delete|head|options)$/.test(method) &&
        ts.isPropertyAccessExpression(expression)
      ) {
        const route = endpoint(expression.expression);
        if (route) {
          const { client, segments } = route;
          const service = client.transport?.properties?.targetServiceId;
          const blocked =
            client.transport === null ||
            (!!client.transport &&
              (client.transport.serviceId !== c.source(node).serviceId ||
                typeof service !== "string" ||
                !c.workspace.services.some((item) => item.id === service)));
          c.fragment.requests.push({
            from: c.owner(node).id,
            protocol: "http",
            method: method.slice(1).toUpperCase(),
            address: `${client.base.replace(/\/$/, "")}${joinPath(...segments)}`,
            serviceId: c.source(node).serviceId,
            ...(typeof service === "string" ? { targetServiceId: service } : {}),
            ...(blocked
              ? { candidateTargetIds: [] }
              : client.roots
                ? {
                    candidateTargetIds: [...scopedRoutes.values()]
                      .filter((route) => client.roots!.some((key) => route.roots.has(key)))
                      .map((route) => route.node.id),
                  }
                : {}),
            evidence: client.roots ? "hono-rpc-type" : "hono-rpc",
            ...c.location(node),
          });
          return true;
        }
      }
    },
  };
}
