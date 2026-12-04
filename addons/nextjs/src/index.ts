import ts from "typescript";
import { nodeId, type GraphNode } from "flower-code-analysis";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import { connectHandlers } from "@flower-code-analysis/typescript/rules";
import { callbackInputs } from "@flower-code-analysis/typescript/callbacks";
import { sourceReferences } from "@flower-code-analysis/typescript/references";
import { nextNavigation } from "./navigation.ts";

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
 * Error boundary modules whose default export receives the runtime's recovery callbacks.
 * See https://nextjs.org/docs/app/api-reference/file-conventions/error.
 */
const errorFile = /^(?:global-)?error\.[cm]?[jt]sx?$/;

/**
 * Page modules whose default export renders the screen for their route segment.
 * See https://nextjs.org/docs/app/api-reference/file-conventions/page.
 */
const pageFile = /^page\.[cm]?[jt]sx?$/;

/**
 * Modules whose default export wraps every page below their route segment.
 * See https://nextjs.org/docs/app/api-reference/file-conventions/layout and
 * https://nextjs.org/docs/app/api-reference/file-conventions/template.
 */
const wrapperFile = /^(?:layout|template)\.[cm]?[jt]sx?$/;

/**
 * Modules whose default export the framework renders in place of the pages below their route
 * segment while they load, fail, are not found, are forbidden or unauthorized, or have no active
 * parallel route. See https://nextjs.org/docs/app/getting-started/project-structure#routing-files.
 */
const boundaryFile =
  /^(?:loading|error|global-error|not-found|global-not-found|forbidden|unauthorized|default)\.[cm]?[jt]sx?$/;

/**
 * Request interception modules and the export the framework runs before matching routes.
 * See https://nextjs.org/docs/app/api-reference/file-conventions/proxy.
 */
const interceptors = new Map([
  ["proxy", /^proxy\.[cm]?[jt]s$/],
  ["middleware", /^middleware\.[cm]?[jt]s$/],
]);

/**
 * Instrumentation modules and the exports the framework calls: `register` once a server starts,
 * `onRequestError` when the server catches an error, and `onRouterTransitionStart` when client
 * navigation starts. See https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation
 * and https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation-client.
 */
const instrumentation = new Map([
  [/^instrumentation\.[cm]?[jt]s$/, ["register", "onRequestError"]],
  [/^instrumentation-client\.[cm]?[jt]s$/, ["onRouterTransitionStart"]],
]);

/**
 * Directories whose modules the framework loads by file convention.
 * See https://nextjs.org/docs/app/getting-started/project-structure.
 */
const entryDirectories = new Set(["app", "pages"]);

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
 * Next.js App Router route handlers become HTTP endpoints, and pages become screens, each
 * connected to their implementations.
 */
export function nextRules(c: TypeScriptContext): TypeScriptRule {
  const inputs = callbackInputs(c);
  const references = sourceReferences(c);
  const navigation = nextNavigation(c);
  /**
   * Path segments of a module relative to its project root.
   */
  const projectSegments = (file: ts.SourceFile): string[] | undefined => {
    const input = c.source(file);
    const project = c.workspace.projects.find((item) => item.id === input.projectId);
    const root = project && project.root !== "." ? `${project.root}/` : "";
    return input.path.startsWith(root) ? input.path.slice(root.length).split("/") : undefined;
  };

  /**
   * Path segments of a module below its project's `app` directory.
   */
  const appSegments = (file: ts.SourceFile): string[] | undefined => {
    const segments = projectSegments(file);
    if (!segments) return undefined;
    const app = segments[0] === "app" ? 1 : segments[0] === "src" && segments[1] === "app" ? 2 : 0;
    return app ? segments.slice(app) : undefined;
  };

  /**
   * Whether the framework may load a module by convention, so it can run without being imported.
   */
  const entryModule = (file: ts.SourceFile): boolean => {
    const segments = projectSegments(file);
    if (!segments) return true;
    const top = segments[0] === "src" ? segments[1] : segments[0];
    return (
      segments.length === 1 ||
      (segments[0] === "src" && segments.length === 2) ||
      entryDirectories.has(top ?? "")
    );
  };

  /**
   * The route path of a route handler module relative to its project's `app` directory.
   */
  const routePath = (file: ts.SourceFile): string | undefined => {
    const segments = appSegments(file);
    return segments && routeFile.test(segments.at(-1) ?? "")
      ? appRoutePath(segments.slice(0, -1))
      : undefined;
  };

  /**
   * The default-exported component of a module, as a declaration or an exported expression.
   */
  const defaultExport = (
    file: ts.SourceFile,
  ): ts.Expression | ts.FunctionDeclaration | undefined => {
    for (const statement of file.statements) {
      if (ts.isExportAssignment(statement) && !statement.isExportEquals)
        return statement.expression;
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      if (
        ts.isFunctionDeclaration(statement) &&
        modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
        modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)
      )
        return statement;
    }
    return undefined;
  };

  /**
   * Connect an entry to a function a module exports, such as its default-exported component.
   */
  const connectDefaultExport = (
    entry: GraphNode,
    component: ts.Expression | ts.FunctionDeclaration,
    evidence: string,
  ) => {
    if (!ts.isFunctionDeclaration(component)) {
      connectHandlers(c, entry, [component], evidence);
      return;
    }
    const target = c.target(component);
    if (target) c.addEdge(entry, target, component, "call", "resolved", evidence);
  };

  /**
   * Exported names and the expressions or declarations implementing them.
   */
  const exports = (file: ts.SourceFile): [string, ts.Node, ts.Expression][] => {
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
    return found;
  };

  /**
   * Exported route handler names and the expressions or declarations implementing them.
   */
  const handlers = (file: ts.SourceFile): [string, ts.Node, ts.Expression][] =>
    exports(file).filter(([name]) => methods.has(name));

  /**
   * The function a request interception module at the project root or directly under `src` runs.
   */
  const interceptor = (file: ts.SourceFile): ts.Expression | ts.FunctionDeclaration | undefined => {
    const segments = projectSegments(file);
    const name =
      segments && (segments.length === 1 || (segments[0] === "src" && segments.length === 2))
        ? segments.at(-1)!
        : undefined;
    for (const [exported, pattern] of interceptors) {
      if (!name || !pattern.test(name)) continue;
      const found = exports(file).find(([item]) => item === exported);
      if (found) return ts.isFunctionDeclaration(found[1]) ? found[1] : found[2];
      return defaultExport(file);
    }
    return undefined;
  };

  return {
    id: "nextjs",

    /**
     * Register route handlers before ordinary call traversal resolves requests to them.
     */
    prepare() {
      // Layouts, templates, and boundaries by the route segment directory that holds them.
      const wrappers = new Map<string, [ts.Expression | ts.FunctionDeclaration, string][]>();
      for (const file of c.files) {
        const segments = appSegments(file);
        const name = segments?.at(-1) ?? "";
        const evidence = wrapperFile.test(name)
          ? "nextjs-layout"
          : boundaryFile.test(name)
            ? "nextjs-boundary"
            : undefined;
        const component = segments && evidence && defaultExport(file);
        if (!component) continue;
        const directory = segments.slice(0, -1).join("/");
        wrappers.set(directory, [...(wrappers.get(directory) ?? []), [component, evidence]]);
      }
      for (const file of c.files) {
        const segments = projectSegments(file);
        const name =
          segments && (segments.length === 1 || (segments[0] === "src" && segments.length === 2))
            ? segments.at(-1)!
            : undefined;
        for (const [pattern, names] of instrumentation) {
          if (!name || !pattern.test(name)) continue;
          // The framework calls these hooks itself, so nothing in the sources calls them.
          for (const [exported, node, implementation] of exports(file)) {
            if (!names.includes(exported)) continue;
            const entry = c.addNode("entrypoint", `${c.source(file).path} (${exported})`, node, {
              runtime: "server",
              layer: "client",
              properties: { entrypoint: "nextjs-instrumentation" },
            });
            connectDefaultExport(
              entry,
              ts.isFunctionDeclaration(node) ? node : implementation,
              "nextjs-instrumentation",
            );
          }
        }
      }
      for (const file of c.files) {
        const handler = interceptor(file);
        if (!handler) continue;
        // The framework runs it before every matched request, so nothing in the sources calls it.
        const entry = c.addNode(
          "entrypoint",
          `${c.source(file).path} (request interception)`,
          handler,
          {
            runtime: "server",
            layer: "client",
            properties: { entrypoint: "nextjs-request-interception" },
          },
        );
        connectDefaultExport(entry, handler, "nextjs-request-interception");
      }
      for (const file of c.files) {
        const segments = appSegments(file);
        const page = segments && pageFile.test(segments.at(-1) ?? "") && defaultExport(file);
        const path = page && appRoutePath(segments.slice(0, -1));
        if (!page || !path) continue;
        const screen = c.addNode("screen", path, page, {
          runtime: "browser-ssr",
          layer: "client",
          properties: { framework: "nextjs" },
        });
        connectDefaultExport(screen, page, "nextjs-page");
        navigation.screen(screen, path, page);
        // The page renders inside the layout and template of its own segment and of every parent,
        // and the boundaries there render in its place.
        for (let depth = 0; depth < segments.length; depth++)
          for (const [wrapper, evidence] of wrappers.get(segments.slice(0, depth).join("/")) ?? [])
            connectDefaultExport(screen, wrapper, evidence);
      }
      for (const file of c.files) {
        const segments = appSegments(file);
        const boundary = segments && errorFile.test(segments.at(-1) ?? "") && defaultExport(file);
        if (boundary)
          // The convention, not an annotation, establishes the runtime-supplied props.
          inputs.register(boundary, 0, {
            module: "next",
            exported: "error boundary",
            members: ["reset", "retry"],
            providers: [],
          });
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
            // Route handlers answer HEAD with GET when the file exports no HEAD handler.
            ...(method === "GET" ? { properties: { httpHeadServed: true } } : {}),
          });
          connectHandlers(c, entry, [handler], "nextjs-route-handler");
        }
      }
    },

    /**
     * Navigations to page screens, and calls to the recovery callbacks the runtime passes to an
     * error boundary.
     */
    call(node) {
      navigation.call(node);
      return inputs.call(node);
    },

    /**
     * A component renders only from an entry module or a module importing it, so a component in a
     * module that is neither never runs.
     */
    unreached(node) {
      return references.enclosing(node, (component) => {
        const file = component.name.getSourceFile();
        return !entryModule(file) && !references.imported(file) && !references.referenced(component)
          ? `component ${component.name.text} is outside the Next.js entry directories and no analyzed module imports it`
          : undefined;
      });
    },
  };
}
