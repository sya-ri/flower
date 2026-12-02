import type { DartCall, DartContext, DartRule } from "@flower-code-analysis/dart";

/**
 * Route configuration classes of auto_route whose `page` argument names a generated route.
 */
const routeClass =
  /^new:package:auto_route\/.*#(?:Auto|Custom|Adaptive|Material|Cupertino)Route\.new$/;

/**
 * Whether one recorded call's span lies inside another's in the same file.
 */
function within(inner: DartCall, outer: DartCall): boolean {
  if (inner === outer || inner.file !== outer.file) return false;
  /**
   * Line and column where a call starts.
   */
  const start = (call: DartCall) => [call.line ?? 0, call.column ?? 0];
  /**
   * Line and column where a call ends.
   */
  const end = (call: DartCall) => [call.endLine ?? call.line ?? 0, call.endColumn ?? 0];
  const [innerLine, innerColumn] = start(inner);
  const [outerLine, outerColumn] = start(outer);
  const [innerEndLine, innerEndColumn] = end(inner);
  const [outerEndLine, outerEndColumn] = end(outer);
  return (
    (innerLine > outerLine || (innerLine === outerLine && innerColumn >= outerColumn)) &&
    (innerEndLine < outerEndLine ||
      (innerEndLine === outerEndLine && innerEndColumn <= outerEndColumn))
  );
}

/**
 * auto_route route configurations become screens labeled with their full paths. A child route
 * written inside its parent's `children` extends the parent's path, and `:name` parameters become
 * `{name}`. Each screen renders the page its generated route's `page` builds.
 */
export function autoRouteRules(context: DartContext): DartRule {
  return {
    id: "auto-route",

    /**
     * Add a screen for every configured route once every declaration has its node.
     */
    finish() {
      const initializers = new Map<string, string>();
      for (const declaration of context.declarations.values())
        if (declaration.kind === "initializer" && declaration.property)
          initializers.set(declaration.property, declaration.id);
      const routes = context.calls.filter(
        (call) =>
          call.kind === "constructor" &&
          routeClass.test(call.target) &&
          context.captured(call.file),
      );
      /**
       * The path a route's own `path` argument gives, or undefined when it has none.
       */
      const own = (route: DartCall) => {
        const value = route.arguments?.find((argument) => argument.name === "path")?.value;
        return typeof value === "string" ? value : undefined;
      };
      /**
       * The full path of a route through the routes enclosing it.
       */
      const path = (route: DartCall): string | undefined => {
        const segment = own(route);
        if (segment?.startsWith("/")) return segment;
        const parents = routes.filter((other) => within(route, other));
        // The nearest parent is the one inside every other.
        const parent = parents.find((other) =>
          parents.every((item) => item === other || within(other, item)),
        );
        const prefix = parent ? path(parent) : undefined;
        if (prefix === undefined) return segment;
        return segment ? `${prefix.replace(/\/$/, "")}/${segment}` : prefix;
      };
      for (const route of routes) {
        const page = route.arguments?.find((argument) => argument.name === "page")?.references?.[0];
        const initializer = page && initializers.get(page);
        const target = initializer && context.node(initializer);
        if (!page || !target) continue;
        const full = path(route);
        const label =
          full?.replace(/:(\w+)/g, "{$1}") ?? page.slice(page.lastIndexOf("#") + 1).split(".")[0]!;
        const at = context.location(route);
        const screen = context.addNode("screen", label, at, {
          layer: "client",
          properties: { framework: "auto_route" },
        });
        context.addEdge(screen, target, at, "call", "resolved", "auto-route-page");
      }
    },
  };
}
