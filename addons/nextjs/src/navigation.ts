import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import {
  destinations,
  locationPaths,
  segments,
  unknownPath,
  type Screen,
} from "@flower-code-analysis/react/navigation";

/**
 * Modules whose `useRouter` returns a router that pushes and replaces the current location.
 * See https://nextjs.org/docs/app/api-reference/functions/use-router and
 * https://nextjs.org/docs/pages/api-reference/functions/use-router.
 */
const routerModules = ["next/navigation", "next/router"];

/**
 * Router methods that open another location.
 */
const routerMethods = ["push", "replace"];

/**
 * Functions that end rendering by redirecting to another location.
 * See https://nextjs.org/docs/app/api-reference/functions/redirect.
 */
const redirects = ["redirect", "permanentRedirect"];

/**
 * A route pattern of a page screen in the segment form route matching reads, where `{name}`
 * becomes `:name` and catch-all segments keep their `+` or `*`.
 */
function patternSegments(path: string): string[] {
  return segments(path).map((part) => part.replace(/^\{(\w+)([+*]?)\}$/, ":$1$2"));
}

/**
 * Connect `Link` elements, router pushes and replacements, and redirects to the page screens
 * their locations match.
 */
export function nextNavigation(c: TypeScriptContext) {
  const { api, attribute, paths, suppliers } = locationPaths(c);
  const screens: Screen[] = [];
  let read = false;

  /**
   * Whether a value is the router a `useRouter` hook or the `next/router` singleton provides.
   */
  function router(receiver: ts.Expression): boolean {
    if (api(receiver, ["next/router"], ["default"])) return true;
    return !!c
      .values(receiver)
      ?.some(
        (value) =>
          !value.absent &&
          ts.isCallExpression(value.node) &&
          api(value.node.expression, routerModules, ["useRouter"]),
      );
  }

  /**
   * Whether a location is the current page's path, so navigating to it opens no other screen.
   */
  function current(location: ts.Expression): boolean {
    const values = c.values(location)?.filter((value) => !value.absent);
    return (
      !!values?.length &&
      values.every(
        (value) =>
          ts.isCallExpression(value.node) &&
          api(value.node.expression, ["next/navigation"], ["usePathname"]),
      )
    );
  }

  /**
   * Record a navigation whose destination screen is not established.
   */
  function unresolved(site: ts.Node, location: ts.Node, reason: string) {
    c.fragment.unresolved.push({
      from: c.owner(site).id,
      ...c.location(location),
      expression: location.getText().slice(0, 180),
      reason,
    });
  }

  /**
   * Link a navigation to the most specific page screens its location matches. A location read
   * from a component's prop navigates from each element rendering the component, to the location
   * that element supplies. A path that no page renders is a page load the server answers, such as
   * a route handler; one that leaves for another site is not a gap in the analysis.
   */
  function navigate(
    site: ts.Node,
    location: ts.Expression | undefined,
    seen: ReadonlySet<ts.Node> = new Set(),
  ) {
    if (!location || seen.has(location) || current(location)) return;
    const found = paths(location);
    const callers = found ? undefined : suppliers(location);
    if (callers) {
      const visited = new Set([...seen, location]);
      for (const { site: caller, values } of callers)
        if (values) for (const value of values) navigate(caller, value, visited);
        else unresolved(caller, caller, "dynamic-navigation");
      return;
    }
    // A location made only of unknown parts could name any screen.
    if (!found || found.some(({ text }) => unknownPath(text)))
      return unresolved(site, location, "dynamic-navigation");
    for (const { text } of found) {
      const targets = destinations(screens, text, c.source(site).projectId);
      if (targets.length) {
        // Opening a screen hands execution over to it; the navigating code does not depend on it.
        for (const screen of targets)
          c.addEdge(
            c.owner(site),
            screen.node,
            site,
            "navigation",
            "inferred",
            "nextjs-navigation",
          ).relation = "handoff";
        continue;
      }
      if (/^[a-z][a-z\d+.-]*:/i.test(text) || text.startsWith("//")) continue;
      if (!text.startsWith("/")) {
        unresolved(site, location, "navigation-not-found");
        continue;
      }
      c.fragment.requests.push({
        from: c.owner(site).id,
        protocol: "http",
        method: "GET",
        address: text,
        relation: "handoff",
        serviceId: c.source(site).serviceId,
        evidence: "nextjs-navigation",
        ...c.location(site),
      });
    }
  }

  /**
   * Read rendered `Link` elements once source flow is available.
   */
  function settle() {
    if (read) return;
    read = true;
    for (const file of c.files)
      walk(file, (node) => {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          !ts.isJsxNamespacedName(node.tagName) &&
          api(node.tagName, ["next/link"], ["default"])
        )
          navigate(node, attribute(node, "href"));
      });
  }

  return {
    /**
     * Register a page screen under its route path.
     */
    screen(node: GraphNode, path: string, site: ts.Node) {
      screens.push({ node, segments: patternSegments(path), projectId: c.source(site).projectId });
    },

    /**
     * Router pushes and replacements, and redirects, reach the screens their locations match.
     */
    call(node: ts.CallExpression) {
      settle();
      const callee = node.expression;
      if (
        (ts.isPropertyAccessExpression(callee) &&
          routerMethods.includes(callee.name.text) &&
          router(callee.expression)) ||
        api(callee, ["next/navigation"], redirects)
      )
        navigate(node, node.arguments[0]);
    },
  };
}
