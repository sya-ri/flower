import type {
  EvidenceCall,
  EvidenceDeclaration,
  KotlinContext,
  KotlinRule,
} from "@flower-code-analysis/kotlin";
import type { GraphNode } from "flower-code-analysis";

export { ktorClientRules } from "./client.ts";

/**
 * Routing functions of the Ktor server, by qualified name.
 */
const routing = "io.ktor.server.routing";

/**
 * Verb builders and the HTTP method each registers.
 */
const verbs = new Map(
  ["get", "post", "put", "delete", "patch", "head", "options"].map((verb) => [
    `${routing}.${verb}`,
    verb.toUpperCase(),
  ]),
);

/**
 * Join route path segments with single slashes.
 */
function join(...parts: string[]): string {
  const path = parts
    .flatMap((part) => part.split("/"))
    .filter(Boolean)
    .join("/");
  return `/${path}`;
}

/**
 * Ktor writes tailcards as `{name...}` and optional parameters as `{name?}`.
 */
function normalize(path: string): string {
  return path
    .replace(/\{([^}]*)\.\.\.\}/g, (_, name) => `{${name || "rest"}*}`)
    .replace(/\{([^}?]+)\?\}/g, "{$1}");
}

/**
 * Turn Ktor routing DSL calls into API nodes. Paths accumulate through nested `route` lambdas and
 * through calls to functions that register routes, so `route("/a") { items() }` prefixes the
 * routes that `fun Route.items()` registers. Routes outside every `routing { }` keep
 * `prefixKnown: false`.
 */
export function ktorRules(c: KotlinContext): KotlinRule {
  /**
   * Path segments and `routing` roots between a call and the named declaration containing it.
   */
  function lexical(call: EvidenceCall): {
    /**
     * Segments of the enclosing `route` calls, outermost first.
     */
    segments: string[];
    /**
     * Whether a `routing { }` lambda encloses the call.
     */
    rooted: boolean;
    /**
     * Named declaration that contains the call.
     */
    declaration: string;
    /**
     * Route-scoped plugins installed around the call.
     */
    plugins: Set<GraphNode>;
  } {
    const segments: string[] = [];
    const plugins = new Set<GraphNode>();
    let rooted = false;
    let current = c.declarations.get(call.from);
    for (const plugin of installedIn(call.from)) plugins.add(plugin);
    while (current?.kind === "lambda") {
      const parent = c.receivingCall(current);
      if (!parent) break;
      if (parent.name === `${routing}.route`) segments.unshift(pathOf(parent) ?? "{dynamic}");
      if (parent.name === `${routing}.routing`) rooted = true;
      // A function that receives the routes as a lambda, such as an authentication wrapper,
      // installs its plugins around them.
      if (c.declarations.has(parent.target))
        for (const plugin of pluginsOf(parent.target)) plugins.add(plugin);
      if (!current.parent) break;
      current = c.declarations.get(current.parent);
      if (current) for (const plugin of installedIn(current.id)) plugins.add(plugin);
    }
    return { segments, rooted, declaration: current?.id ?? call.from, plugins };
  }

  /**
   * Route-scoped `install` calls made directly by a declaration.
   */
  const installs = new Map<string, EvidenceCall[]>();
  const applicationInstalls: EvidenceCall[] = [];
  for (const call of c.calls) {
    if (!c.captured(call.file) || !call.name.endsWith(".install")) continue;
    if (call.name === `${routing}.Route.install` || call.name === `${routing}.install`)
      installs.set(call.from, [...(installs.get(call.from) ?? []), call]);
    else if (call.name === "io.ktor.server.application.install") applicationInstalls.push(call);
  }
  const children = new Map<string, string[]>();
  for (const declaration of c.declarations.values())
    if (declaration.parent)
      children.set(declaration.parent, [
        ...(children.get(declaration.parent) ?? []),
        declaration.id,
      ]);
  const callsFrom = new Map<string, EvidenceCall[]>();
  for (const call of c.calls)
    if (c.captured(call.file) && call.kind === "call" && c.declarations.has(call.target))
      callsFrom.set(call.from, [...(callsFrom.get(call.from) ?? []), call]);

  // Application modules: functions on `Application` that no captured source calls, such as the
  // `module` a server configuration names. Each module reaches the declarations it calls and the
  // lambdas inside them, so routes and plugins can be attributed to the applications that run them.
  const applicationReceiver = "io.ktor.server.application.Application";
  const called = new Set([...callsFrom.values()].flat().map((call) => call.target));
  const reachedBy = new Map<string, Set<string>>();
  const modules: EvidenceDeclaration[] = [];
  for (const module of c.declarations.values()) {
    if (
      module.receiver !== applicationReceiver ||
      called.has(module.id) ||
      !c.captured(module.file)
    )
      continue;
    modules.push(module);
    const pending = [module.id];
    const seen = new Set(pending);
    while (pending.length) {
      const current = pending.pop()!;
      reachedBy.set(current, new Set([...(reachedBy.get(current) ?? []), module.id]));
      for (const next of [
        ...(children.get(current) ?? []),
        ...(callsFrom.get(current) ?? []).map((item) => item.target),
      ])
        if (!seen.has(next)) {
          seen.add(next);
          pending.push(next);
        }
    }
  }

  /**
   * Application modules that run a declaration; empty when no module reaches it.
   */
  function applicationsOf(declaration: string): Set<string> {
    return reachedBy.get(declaration) ?? new Set();
  }

  /**
   * Whether an application plugin applies to a route: both run in one application, or either one
   * cannot be attributed to an application.
   */
  function sharesApplication(route: Set<string>, plugin: Set<string>): boolean {
    if (!route.size || !plugin.size) return true;
    return [...route].some((module) => plugin.has(module));
  }

  /**
   * Nodes of the plugins installed by `install` calls made directly from one declaration.
   */
  function installedIn(declaration: string): GraphNode[] {
    return (installs.get(declaration) ?? []).flatMap((call) => {
      const node = pluginNode(call);
      return node ? [node] : [];
    });
  }

  /**
   * The node that runs a plugin's behavior: its property initializer or its configuration lambda.
   */
  function pluginNode(call: EvidenceCall): GraphNode | undefined {
    const argument = call.arguments?.find((item) => item.name === "plugin");
    for (const reference of argument?.references ?? []) {
      const initializer = [...c.declarations.values()].find(
        (item) => item.kind === "initializer" && item.property === reference,
      );
      const node = initializer && c.node(initializer.id);
      if (node) return node;
    }
    const configure = c.lambdas(call).find((lambda) => lambda.parameter === "configure");
    return configure && c.node(configure.id);
  }

  const memo = new Map<string, Set<GraphNode>>();
  /**
   * Plugins a function installs anywhere in its body or through the functions it calls.
   */
  function pluginsOf(declaration: string, seen = new Set<string>()): Set<GraphNode> {
    const cached = memo.get(declaration);
    if (cached) return cached;
    const result = new Set<GraphNode>();
    if (seen.has(declaration)) return result;
    seen.add(declaration);
    const pending = [declaration];
    while (pending.length) {
      const current = pending.pop()!;
      for (const plugin of installedIn(current)) result.add(plugin);
      for (const call of callsFrom.get(current) ?? [])
        for (const plugin of pluginsOf(call.target, seen)) result.add(plugin);
      pending.push(
        ...(children.get(current) ?? []).filter(
          (child) => c.declarations.get(child)?.kind === "lambda",
        ),
      );
    }
    memo.set(declaration, result);
    return result;
  }

  /**
   * Constant path argument of a routing call.
   */
  function pathOf(call: EvidenceCall): string | undefined {
    const argument = call.arguments?.find((item) => item.name === "path");
    if (!argument) return "";
    return typeof argument.value === "string" ? argument.value : undefined;
  }

  const handlers = new Map<EvidenceCall, EvidenceDeclaration>();
  return {
    id: "ktor",

    /**
     * Give each route handler lambda its own node.
     */
    prepare() {
      for (const call of [...applicationInstalls, ...[...installs.values()].flat()]) {
        const configure = c.lambdas(call).find((lambda) => lambda.parameter === "configure");
        const argument = call.arguments?.find((item) => item.name === "plugin");
        // The value a plugin is read from names it better than its type, such as `ApplicationPlugin`.
        const name =
          (argument?.references?.[0] ?? argument?.type ?? "plugin")
            .replace(/\.Companion$/, "")
            .split(".")
            .at(-1) ?? "plugin";
        if (configure) c.promote(configure, `install ${name}`);
      }
      for (const call of c.calls) {
        if (!verbs.has(call.name) || !c.captured(call.file)) continue;
        const handler = c.lambdas(call).find((lambda) => lambda.parameter === "body");
        if (!handler) continue;
        const enclosing = lexical(call).declaration;
        const owner = c.declarations.get(enclosing);
        c.promote(handler, `${owner ? owner.name : "route"} › ${call.name.split(".").at(-1)}`);
        handlers.set(call, handler);
      }
    },

    /**
     * Routing builders only shape the API; they are not dependencies of the handlers.
     */
    call(call) {
      if (
        call.package === routing &&
        (verbs.has(call.name) ||
          call.name === `${routing}.route` ||
          call.name === `${routing}.routing`)
      )
        return true;
    },

    /**
     * Propagate path prefixes through route-registering functions and register each route.
     */
    finish() {
      // The server loads its application modules by name from its configuration, or an
      // embedded server runs them, so nothing in the sources calls them.
      for (const module of modules) {
        const node = c.node(module.id);
        if (!node) continue;
        const at = c.location(module);
        const entry = c.addNode("entrypoint", `${module.name} (Ktor application module)`, at, {
          runtime: "server",
          properties: { entrypoint: "ktor-application-module" },
        });
        c.addEdge(entry, node, at, "call", "resolved", "ktor-application-module");
      }
      // Installing a plugin runs the configuration lambda given to `install`.
      for (const call of [...applicationInstalls, ...[...installs.values()].flat()]) {
        const configure = c.lambdas(call).find((lambda) => lambda.parameter === "configure");
        const node = configure && c.node(configure.id);
        const owner = c.owner(call.from);
        if (node && owner && owner !== node)
          c.addEdge(owner, node, c.location(call), "call", "resolved", "ktor-plugin-configure");
      }
      /**
       * Prefix and installed plugins that apply to routes registered in one declaration.
       */
      interface Scope {
        /**
         * Accumulated path prefix.
         */
        prefix: string;
        /**
         * Route-scoped plugins installed around the registrations.
         */
        plugins: Set<GraphNode>;
      }
      const scopes = new Map<string, Map<string, Scope>>();
      /**
       * Identity of a scope by its prefix and plugins.
       */
      const key = (scope: Scope) =>
        `${scope.prefix}|${[...scope.plugins]
          .map((node) => node.id)
          .sort()
          .join(",")}`;
      /**
       * Scopes that apply at a call: those of its declaration extended by the lexical path.
       */
      const contexts = (call: EvidenceCall) => {
        const position = lexical(call);
        const bases: Scope[] = position.rooted
          ? [{ prefix: "", plugins: new Set() }]
          : [...(scopes.get(position.declaration)?.values() ?? [])];
        return {
          ...position,
          bases: bases.map((base) => ({
            prefix: join(base.prefix, ...position.segments),
            plugins: new Set([...base.plugins, ...position.plugins]),
          })),
        };
      };
      const sourceCalls = [...callsFrom.values()].flat();
      for (let round = 0, changed = true; changed && round < 64; round++) {
        changed = false;
        for (const call of sourceCalls) {
          const { bases } = contexts(call);
          if (!bases.length) continue;
          const target = scopes.get(call.target) ?? new Map<string, Scope>();
          for (const base of bases)
            if (!target.has(key(base)) && target.size < 256) {
              target.set(key(base), base);
              changed = true;
            }
          scopes.set(call.target, target);
        }
      }
      const global = applicationInstalls.flatMap((call) => {
        const node = pluginNode(call);
        return node ? [{ node, call, applications: applicationsOf(call.from) }] : [];
      });
      for (const [call, handler] of handlers) {
        const method = verbs.get(call.name)!;
        const own = pathOf(call) ?? "{dynamic}";
        const { bases, segments, plugins } = contexts(call);
        const known = bases.length > 0;
        const routes = known ? bases : [{ prefix: join(...segments), plugins }];
        const target = c.node(handler.id);
        if (!target) continue;
        // The handler is a lambda of the declaration that registers the route; giving it a node
        // of its own must not cut it off from that declaration. The routing DSL calls it for each
        // request, so the edge reaches the handler rather than the route, and only requests make
        // a route called.
        const registrar = c.owner(call.from);
        if (registrar && registrar !== target)
          c.addEdge(
            registrar,
            target,
            c.location(call),
            "callback",
            "resolved",
            "ktor-route-registration",
          );
        const byPath = new Map<string, Set<GraphNode>>();
        for (const route of routes) {
          const path = normalize(join(route.prefix, own));
          byPath.set(path, new Set([...(byPath.get(path) ?? []), ...route.plugins]));
        }
        for (const [path, installed] of byPath) {
          const label = `${method} ${path}`;
          const at = c.location(call);
          const entry: GraphNode = c.addNode("api", label, at, {
            id: `api:${at.file}:${at.line}:${label}`,
            runtime: "server",
            endpoint: { protocol: "http", method, path },
            ...(known ? {} : { properties: { prefixKnown: false } }),
          });
          c.addEdge(entry, target, at, "call", "resolved", "ktor-route-handler", {
            executes: true,
          });
          for (const plugin of installed)
            c.addEdge(entry, plugin, at, "middleware", "inferred", "ktor-route-plugin");
          const served = applicationsOf(call.from);
          for (const { node, call: install, applications } of global)
            if (sharesApplication(served, applications))
              c.addEdge(
                entry,
                node,
                c.location(install),
                "middleware",
                "inferred",
                "ktor-application-plugin",
              );
        }
      }
    },
  };
}
