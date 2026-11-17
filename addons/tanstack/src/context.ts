import ts from "typescript";
import {
  walk,
  expressionLabel,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";

/**
 * Root-route context follows captured router options and never joins unrelated router trees.
 */
export function routerContexts(
  c: TypeScriptContext,
): Pick<TypeScriptRule, "prepare" | "resolveValue" | "call"> {
  const roots = new Set<ts.CallExpression>();
  const contexts = new Map<ts.CallExpression, ts.Node[]>();
  const callbacks = new Map<ts.SignatureDeclaration, ts.CallExpression>();
  const overridden = new Set<ts.CallExpression>();
  const invalid = new Set<ts.CallExpression>();

  /**
   * A route-owned hook remains an SDK boundary even when its context values are unavailable.
   */
  function read(node: ts.CallExpression): ts.CallExpression | undefined {
    if (
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "useRouteContext"
    )
      return;
    const route = root(node.expression.expression);
    return route && roots.has(route) && !overridden.has(route) ? route : undefined;
  }

  /**
   * Only TanStack root constructors and supported tree-building aliases preserve a root identity.
   */
  function root(node: ts.Node, seen = new Set<ts.Node>()): ts.CallExpression | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return root(node.expression, seen);
    if (ts.isCallExpression(node)) {
      const factory = ts.isCallExpression(node.expression)
        ? node.expression.expression
        : node.expression;
      const imported = c.imported(factory);
      if (
        imported &&
        ["@tanstack/react-router", "@tanstack/router-core"].includes(imported.module) &&
        ["createRootRoute", "createRootRouteWithContext"].includes(imported.name)
      )
        return node;
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ["_addFileChildren", "_addFileTypes", "addChildren"].includes(node.expression.name.text)
      )
        return root(node.expression.expression, seen);
    }
    const binding = c.binding(node);
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      binding.initializer &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const
    )
      return root(binding.initializer, seen);
  }

  /**
   * Route callbacks may read only the context associated with their registered root.
   */
  function input(
    node: ts.Node,
    path: readonly string[],
    runtimeOnly = true,
  ): [ts.CallExpression, readonly string[], ts.SignatureDeclaration] | undefined {
    if (ts.isPropertyAccessExpression(node))
      return input(node.expression, [node.name.text, ...path], runtimeOnly);
    const binding = c.binding(node);
    if (!binding) return;
    if (ts.isParameter(binding) && binding.parent.parameters[0] === binding) {
      const owner = callbacks.get(binding.parent);
      if (owner && path[0] === "context" && (!runtimeOnly || !c.callSites(binding.parent).length))
        return [owner, path.slice(1), binding.parent];
    }
    if (
      !ts.isBindingElement(binding) ||
      binding.dotDotDotToken ||
      !ts.isObjectBindingPattern(binding.parent)
    )
      return;
    const parameter = binding.parent.parent;
    if (
      !ts.isParameter(parameter) ||
      parameter.parent.parameters[0] !== parameter ||
      (runtimeOnly && c.callSites(parameter.parent).length)
    )
      return;
    const owner = callbacks.get(parameter.parent);
    const name = binding.propertyName ?? binding.name;
    if (owner && ts.isIdentifier(name) && name.text === "context")
      return [owner, path, parameter.parent];
  }

  return {
    /**
     * Tree identity must be established before context registrations are attached to callbacks.
     */
    prepare() {
      const routers: ts.CallExpression[] = [];
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          if (root(node) === node) roots.add(node);
          const imported = c.imported(node.expression);
          if (
            imported &&
            ["@tanstack/react-router", "@tanstack/router-core"].includes(imported.module) &&
            imported.name === "createRouter"
          )
            routers.push(node);
        });
      for (const route of roots) {
        const options = route.arguments[0];
        if (
          !options ||
          !ts.isObjectLiteralExpression(options) ||
          options.properties.some(
            (property) =>
              ts.isSpreadAssignment(property) ||
              ("name" in property && property.name?.getText() === "beforeLoad"),
          )
        )
          continue;
        for (const value of c.values(options, ["loader"]) ?? []) {
          const declaration = c.declaration(value.node) ?? value.node;
          if (ts.isFunctionLike(declaration)) callbacks.set(declaration, route);
        }
      }
      for (const router of routers) {
        const options = router.arguments[0];
        if (!options) continue;
        const trees = c.values(options, ["routeTree"]);
        const identities = trees?.map((value) => root(value.node));
        if (!identities?.length || identities.some((value) => !value || !roots.has(value)))
          continue;
        const values = c.values(options, ["context"]);
        if (!values?.length || values.some((value) => value.absent)) {
          for (const route of identities) invalid.add(route!);
          continue;
        }
        for (const route of identities) {
          const previous = contexts.get(route!) ?? [];
          previous.push(...values.map((value) => value.node));
          contexts.set(route!, previous);
        }
      }
      for (const file of c.files)
        walk(file, (node) => {
          if (
            ts.isBinaryExpression(node) &&
            ts.isPropertyAccessExpression(node.left) &&
            node.left.name.text === "useRouteContext"
          ) {
            const route = root(node.left.expression);
            if (route) overridden.add(route);
          }
          if (
            !ts.isCallExpression(node) ||
            !ts.isPropertyAccessExpression(node.expression) ||
            node.expression.name.text !== "update"
          )
            return;
          for (const value of c.values(node.expression.expression) ?? []) {
            if (
              !ts.isCallExpression(value.node) ||
              !routers.includes(value.node) ||
              !value.node.arguments[0]
            )
              continue;
            for (const tree of c.values(value.node.arguments[0], ["routeTree"]) ?? []) {
              const route = root(tree.node);
              if (route) invalid.add(route);
            }
          }
        });
    },
    /**
     * Source values retain their implementation bodies instead of becoming typed SDK callback fields.
     */
    resolveValue(node, path) {
      let route: ts.CallExpression | undefined;
      let members = path;
      const supplied = input(node, path);
      if (supplied) [route, members] = supplied;
      else if (ts.isCallExpression(node)) route = read(node);
      if (!route || !roots.has(route) || invalid.has(route)) return;
      const options = route.arguments[0];
      if (
        !options ||
        !ts.isObjectLiteralExpression(options) ||
        options.properties.some(
          (property) =>
            ts.isSpreadAssignment(property) ||
            ("name" in property && property.name?.getText() === "beforeLoad"),
        )
      )
        return;
      const values = contexts.get(route)?.map((value) => c.values(value, members));
      return values?.length && values.every((value) => value !== undefined)
        ? values.flatMap((value) => value!)
        : undefined;
    },
    /**
     * The registered root establishes the framework hook without inventing its implementation.
     */
    call(node) {
      const supplied = input(node.expression, [], false);
      if (supplied && c.callSites(supplied[2]).length) {
        c.fragment.unresolved.push({
          from: c.owner(node).id,
          ...c.location(node),
          expression: expressionLabel(node.expression),
          reason: "mixed-router-context-input",
        });
      }
      if (!read(node)) return false;
      const target = c.addNode("external", "@tanstack/react-router::Route.useRouteContext", node, {
        id: `tanstack-route-context:${c.source(node).projectId}`,
        runtime: "library",
        layer: "library",
        properties: {
          sourceRole: "reference",
          libraryModule: "@tanstack/react-router",
          libraryExport: "Route.useRouteContext",
          implementationCaptured: false,
        },
      });
      c.addEdge(c.owner(node), target, node, "library", "inferred", "tanstack-route-context");
      return true;
    },
  };
}
