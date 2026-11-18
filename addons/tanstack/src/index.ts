import ts from "typescript";
import { addExecutionContext } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { joinPath, connectHandlers } from "@flower-code-analysis/typescript/rules";
import { routerContexts } from "./context.ts";
import { isomorphicValues } from "./isomorphic.ts";

/**
 * Extract TanStack screens and server handlers from route registrations.
 */
export function tanstackRules(c: TypeScriptContext): TypeScriptRule {
  const contexts = routerContexts(c);
  const isomorphic = isomorphicValues(c);
  return {
    id: "tanstack",
    /**
     * Route contexts and complete environment builders preserve independent source alternatives.
     */
    resolveValue(node, path) {
      if (ts.isCallExpression(node) && path[0] === "fetch" && node.arguments.length === 1) {
        const imported = c.imported(node.expression);
        if (
          imported?.name === "createServerEntry" &&
          ["@tanstack/react-start/server", "@tanstack/react-start/server-entry"].includes(
            imported.module,
          )
        )
          return c.values(node.arguments[0], path);
      }
      return contexts.resolveValue?.(node, path) ?? isomorphic(node, path);
    },
    /**
     * Retain screen options and server handler definitions as independent entry points.
     */
    prepare() {
      contexts.prepare?.();
      for (const target of c.fragment.nodes) {
        if (/\.server\.[cm]?[jt]sx?$/.test(target.file))
          addExecutionContext(target, {
            name: "server",
            confidence: "inferred",
            evidence: "server-module-convention",
            file: target.file,
            line: target.line,
          });
      }
      for (const file of c.files)
        walk(file, (node) => {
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
                          connectHandlers(c, api, [handler.initializer], "tanstack-server-handler");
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
                    connectHandlers(c, screen, [property.initializer], "tanstack-route-option");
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
        });
      for (const edge of c.fragment.edges.filter(
        (edge) =>
          edge.evidence === "tanstack-route-option" || edge.evidence === "tanstack-server-handler",
      )) {
        const target = c.fragment.nodes.find((node) => node.id === edge.to);
        const origin = c.fragment.nodes.find((node) => node.id === edge.from);
        if (!target || !origin) continue;
        for (const name of origin.kind === "screen" ? ["browser", "server"] : ["server"])
          for (const node of [origin, target])
            addExecutionContext(node, {
              name,
              confidence: "resolved",
              evidence: edge.evidence,
              file: edge.file,
              line: edge.line,
              column: edge.column,
            });
      }
    },
    /**
     * Recognize route builder calls after their handlers have been registered.
     */
    call(node) {
      const implementations = isomorphic(node.expression, []);
      if (implementations?.length) {
        const targets = implementations.map((value) =>
          value.absent ? undefined : (value.target ?? c.target(value.node)),
        );
        if (targets.every((target) => target?.runtime !== "library" && target !== undefined)) {
          for (const target of targets) {
            const edge = c.addEdge(
              c.owner(node),
              target!,
              node,
              "call",
              "inferred",
              "tanstack-isomorphic-implementation",
            );
            edge.executes = true;
            edge.executionContexts = target!.executionContexts
              ?.filter((context) => context.evidence === "tanstack-isomorphic-implementation")
              .map((context) => context.name);
          }
          return true;
        }
      }
      if (contexts.call?.(node)) return true;
      const expression = node.expression;

      const imported = c.imported(expression);

      if (
        ts.isCallExpression(expression) &&
        c.imported(expression.expression)?.module.startsWith("@tanstack/")
      )
        return true;

      if (imported?.module.startsWith("@tanstack/")) return true;
    },
  };
}
