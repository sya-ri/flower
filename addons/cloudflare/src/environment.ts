import ts from "typescript";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import { cloudflareConfigurations, type CloudflareDeployment } from "./config.ts";

/**
 * Runtime environment provenance follows configured Worker event inputs and captured forwarding calls.
 */
export function cloudflareEnvironment(
  c: TypeScriptContext,
  configurations = cloudflareConfigurations(c),
) {
  const runtime = new Map<ts.ParameterDeclaration, CloudflareDeployment>();
  const writes: ts.Node[] = [];
  for (const deployment of new Set(configurations.values())) {
    for (const statement of deployment.main?.statements ?? []) {
      if (!ts.isExportAssignment(statement) || statement.isExportEquals) continue;
      let value = statement.expression;
      while (
        ts.isSatisfiesExpression(value) ||
        ts.isAsExpression(value) ||
        ts.isParenthesizedExpression(value)
      )
        value = value.expression;
      if (!ts.isObjectLiteralExpression(value)) continue;
      for (const member of value.properties) {
        if (
          !("name" in member) ||
          !member.name ||
          !["fetch", "scheduled", "queue", "email", "tail", "trace"].includes(member.name.getText())
        )
          continue;
        const fn = ts.isMethodDeclaration(member)
          ? member
          : ts.isPropertyAssignment(member)
            ? (c.declaration(member.initializer) ?? member.initializer)
            : undefined;
        if (fn && ts.isFunctionLike(fn) && fn.parameters[1])
          runtime.set(fn.parameters[1], deployment);
      }
    }
  }
  for (const file of c.files)
    walk(file, (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        let receiver: ts.Node = node.left;
        while (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
          receiver = receiver.expression;
        writes.push(receiver);
      }
    });

  /**
   * Names and Env-shaped types do not establish runtime ownership on their own.
   */
  function origin(node: ts.Node, seen = new Set<ts.Node>()): CloudflareDeployment[] | undefined {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return origin(node.expression, visited);
    const imported = c.imported(node);
    if (imported?.module === "cloudflare:workers" && imported.name === "env") {
      const deployment = configurations.get(node.getSourceFile());
      return deployment ? [deployment] : undefined;
    }
    const binding = c.binding(node);
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      binding.initializer &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const
    )
      return origin(binding.initializer, visited);
    if (!binding || !ts.isParameter(binding) || binding.dotDotDotToken) return;
    const supplied = runtime.get(binding);
    const calls = c.callSites(binding.parent);
    if (supplied && !calls.length) return [supplied];
    const index = binding.parent.parameters.indexOf(binding);
    const sources = calls.map((call) =>
      call.arguments?.[index] && !call.arguments.some(ts.isSpreadElement)
        ? origin(call.arguments[index], visited)
        : undefined,
    );
    return sources.length && sources.every((value) => value !== undefined)
      ? [...new Set([...(supplied ? [supplied] : []), ...sources.flatMap((value) => value!)])]
      : undefined;
  }

  /**
   * Captured writes anywhere along an environment forwarding path invalidate its configured constants.
   */
  function sources(node: ts.Node): CloudflareDeployment[] | undefined {
    const selected = origin(node);
    if (!selected) return;
    const changed = writes.flatMap((value) => origin(value) ?? []);
    return selected.some((value) => changed.includes(value)) ? undefined : selected;
  }

  return sources;
}
