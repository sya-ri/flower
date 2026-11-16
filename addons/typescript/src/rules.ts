import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { expressionLabel, type TypeScriptContext } from "./index.ts";

/**
 * Join framework base paths without changing URL origins.
 */
export function joinPath(...parts: string[]): string {
  return `/${parts
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/")}`;
}

/**
 * Factory returns exclude nested callbacks, which belong to different functions.
 */
export function factoryReturns(declaration: ts.Declaration | undefined): ts.Expression[] {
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
 * Link registrations to handler symbols and retain evidence for unknown handlers.
 */
export function connectHandlers(
  c: TypeScriptContext,
  entry: GraphNode,
  handlers: readonly ts.Expression[],
  evidence: string,
  seen = new Set<ts.Node>(),
) {
  for (const handler of handlers) {
    if (seen.has(handler)) {
      c.fragment.unresolved.push({
        from: entry.id,
        ...c.location(handler),
        expression: expressionLabel(handler).slice(0, 180),
        reason: "cyclic-handler-factory",
      });
      continue;
    }
    const visited = new Set([...seen, handler]);
    if (ts.isArrayLiteralExpression(handler)) {
      connectHandlers(c, entry, handler.elements, evidence, visited);
      continue;
    }
    const target = c.target(handler);
    if (target) {
      if (entry.kind === "api") {
        target.layer = "service";
        target.runtime = "server";
      } else if (entry.kind === "screen") {
        target.layer = "client";
        target.runtime = entry.runtime;
      }
      c.addEdge(entry, target, handler, "call", "resolved", evidence);
    } else if (ts.isCallExpression(handler) && c.target(handler.expression)) {
      c.addEdge(
        entry,
        c.target(handler.expression)!,
        handler,
        "registration",
        "inferred",
        `${evidence}-factory`,
      );
      connectHandlers(
        c,
        entry,
        factoryReturns(c.declaration(handler.expression)),
        `${evidence}-returned`,
        visited,
      );
    } else
      c.fragment.unresolved.push({
        from: entry.id,
        ...c.location(handler),
        expression: expressionLabel(handler).slice(0, 180),
        reason: "unresolved-route-handler",
      });
  }
}
