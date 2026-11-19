import ts from "typescript";
import { nodeId } from "flower-code-analysis";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { connectHandlers } from "@flower-code-analysis/typescript/rules";

/**
 * HTTP methods a route handler module can export.
 * See https://nextjs.org/docs/app/api-reference/file-conventions/route.
 */
const methods = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"]);

/**
 * Route segment config exports and other names that are not handlers are ignored.
 */
const routeFile = /^route\.[cm]?[jt]sx?$/;

/**
 * Convert an App Router directory path to an HTTP route path, or skip non-routable folders.
 * Route groups and parallel-route slots do not appear in URLs; private folders are not routes.
 */
export function appRoutePath(segments: readonly string[]): string | undefined {
  const path: string[] = [];
  for (const segment of segments) {
    if (segment.startsWith("_")) return undefined;
    if (/^\(.*\)$/.test(segment) || segment.startsWith("@")) continue;
    const optional = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(segment);
    if (optional) {
      path.push(`{${optional[1]}*}`);
      continue;
    }
    const catchAll = /^\[\.\.\.([^\]]+)\]$/.exec(segment);
    if (catchAll) {
      path.push(`{${catchAll[1]}+}`);
      continue;
    }
    const dynamic = /^\[([^\]]+)\]$/.exec(segment);
    path.push(dynamic ? `{${dynamic[1]}}` : segment);
  }
  return `/${path.join("/")}`;
}

/**
 * Next.js App Router route handlers become HTTP endpoints connected to their implementations.
 */
export function nextRules(c: TypeScriptContext): TypeScriptRule {
  /**
   * The route path of a route handler module relative to its project's `app` directory.
   */
  const routePath = (file: ts.SourceFile): string | undefined => {
    const input = c.source(file);
    const project = c.workspace.projects.find((item) => item.id === input.projectId);
    const root = project && project.root !== "." ? `${project.root}/` : "";
    if (!input.path.startsWith(root)) return undefined;
    const segments = input.path.slice(root.length).split("/");
    if (!routeFile.test(segments.at(-1) ?? "")) return undefined;
    const app = segments[0] === "app" ? 1 : segments[0] === "src" && segments[1] === "app" ? 2 : 0;
    return app ? appRoutePath(segments.slice(app, -1)) : undefined;
  };

  /**
   * Exported handler names and the expressions or declarations implementing them.
   */
  const handlers = (file: ts.SourceFile): [string, ts.Node, ts.Expression][] => {
    const found: [string, ts.Node, ts.Expression][] = [];
    for (const statement of file.statements) {
      const exported = ts.canHaveModifiers(statement)
        ? ts
            .getModifiers(statement)
            ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
        : false;
      if (ts.isFunctionDeclaration(statement) && exported && statement.name)
        found.push([statement.name.text, statement, statement.name]);
      else if (ts.isVariableStatement(statement) && exported) {
        for (const declaration of statement.declarationList.declarations)
          if (ts.isIdentifier(declaration.name) && declaration.initializer)
            found.push([declaration.name.text, declaration, declaration.initializer]);
      } else if (
        ts.isExportDeclaration(statement) &&
        !statement.moduleSpecifier &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      )
        for (const element of statement.exportClause.elements)
          found.push([element.name.text, element, element.propertyName ?? element.name]);
    }
    return found.filter(([name]) => methods.has(name));
  };

  return {
    id: "nextjs",

    /**
     * Register route handlers before ordinary call traversal resolves requests to them.
     */
    prepare() {
      for (const file of c.files) {
        const path = routePath(file);
        if (!path) continue;
        for (const [method, node, handler] of handlers(file)) {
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
                evidence: "nextjs-route-handler",
                ...location,
              },
            ],
            endpoint: { protocol: "http", method, path },
          });
          connectHandlers(c, entry, [handler], "nextjs-route-handler");
        }
      }
    },
  };
}
