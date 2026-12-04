import type { GraphNode } from "flower-code-analysis";
import type { DartCall, DartContext, DartRule } from "@flower-code-analysis/dart";

/**
 * Route configuration classes of auto_route whose `page` argument names a generated route.
 */
const routeClass =
  /^new:package:auto_route\/.*#(?:Auto|Custom|Adaptive|Material|Cupertino)Route\.new$/;

/**
 * Router methods that open the location given as a path string.
 */
const pathNavigation =
  /^package:auto_route\/.*#(?:\w+)\.(?:navigatePath|pushPath|replacePath|popAndPushPath|navigateNamed|pushNamed|replaceNamed)$/;

/**
 * A configured screen and the route pattern segments a path is matched against.
 */
interface Screen {
  /**
   * Screen node in the graph.
   */
  node: GraphNode;
  /**
   * Segments of the full route path, where `{name}` matches any one segment.
   */
  segments: string[];
}

/**
 * Pathname segments; the query and fragment do not select a route.
 */
function segments(path: string): string[] {
  return path
    .replace(/[?#].*$/, "")
    .split("/")
    .filter(Boolean);
}

/**
 * The screens whose route path matches a static path with the most literal segments.
 */
function matching(screens: readonly Screen[], path: string): Screen[] {
  const parts = segments(path);
  const scored = screens
    .filter(
      (screen) =>
        screen.segments.length === parts.length &&
        screen.segments.every((part, index) => part.startsWith("{") || part === parts[index]),
    )
    .map((screen) => ({
      screen,
      score: screen.segments.filter((part) => !part.startsWith("{")).length,
    }));
  const best = Math.max(...scored.map((item) => item.score));
  return scored.filter((item) => item.score === best).map((item) => item.screen);
}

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
 * `{name}`. Each screen renders the page its generated route's `page` builds. Building a generated
 * route, as code does to push or replace it, and opening a static path navigate to the screens
 * they name; a route opens its `initial` child with it.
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
       * The route whose `children` a route is written in.
       */
      const parentOf = (route: DartCall): DartCall | undefined => {
        const parents = routes.filter((other) => within(route, other));
        // The nearest parent is the one inside every other.
        return parents.find((other) =>
          parents.every((item) => item === other || within(other, item)),
        );
      };
      /**
       * The full path of a route through the routes enclosing it.
       */
      const path = (route: DartCall): string | undefined => {
        const segment = own(route);
        if (segment?.startsWith("/")) return segment;
        const parent = parentOf(route);
        const prefix = parent ? path(parent) : undefined;
        if (prefix === undefined) return segment;
        return segment ? `${prefix.replace(/\/$/, "")}/${segment}` : prefix;
      };
      // Screens by the generated route class whose `page` they render.
      const byRoute = new Map<string, Screen[]>();
      const screens: Screen[] = [];
      const opened = new Map<DartCall, GraphNode>();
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
        opened.set(route, screen);
        const entry = { node: screen, segments: segments(label) };
        if (full !== undefined) screens.push(entry);
        const owner = context.declarations.get(initializer)?.owner;
        if (owner) byRoute.set(owner, [...(byRoute.get(owner) ?? []), entry]);
      }
      // Opening a route opens its initial child with it.
      for (const [route, screen] of opened) {
        const initial = route.arguments?.find((argument) => argument.name === "initial");
        const parent = initial?.value === true && parentOf(route);
        const from = parent && opened.get(parent);
        if (from)
          context.addEdge(
            from,
            screen,
            context.location(route),
            "navigation",
            "resolved",
            "auto-route-initial",
            { relation: "handoff" },
          );
      }
      for (const call of context.calls) {
        if (!context.captured(call.file)) continue;
        const targets =
          call.kind === "constructor" && call.owner
            ? byRoute.get(call.owner)
            : pathNavigation.test(call.target)
              ? named(call)
              : undefined;
        const from = targets?.length && context.owner(call.from);
        if (!from) continue;
        // Opening a screen hands execution over to it; the navigating code does not depend on it.
        for (const screen of new Set(targets.map((item) => item.node)))
          context.addEdge(
            from,
            screen,
            context.location(call),
            "navigation",
            "inferred",
            "auto-route-navigation",
            { relation: "handoff" },
          );
      }

      /**
       * The screens a path navigation's static path names.
       */
      function named(call: DartCall): Screen[] | undefined {
        const value = call.arguments?.[0]?.value;
        return typeof value === "string" && value.startsWith("/")
          ? matching(screens, value)
          : undefined;
      }
    },
  };
}
