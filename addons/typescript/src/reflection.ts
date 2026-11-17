import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, type TypeScriptContext, type TypeScriptRule } from "./index.ts";

/**
 * Reflective calls can identify an SDK capability without claiming to know its runtime member name.
 */
export function reflectionRules(c: TypeScriptContext): TypeScriptRule {
  const capabilities = new Map<ts.CallExpression, GraphNode>();
  /**
   * Compiler declaration identity excludes application objects named Reflect.
   */
  function intrinsic(node: ts.Node, name: string): boolean {
    const declaration = c.declaration(node);
    if (!declaration || !ts.isFunctionDeclaration(declaration) || declaration.name?.text !== name)
      return false;
    const provider = c.declarationProvider(declaration);
    return (
      provider?.standard === true &&
      provider.name.startsWith("lib.") &&
      ts.isModuleBlock(declaration.parent) &&
      ts.isModuleDeclaration(declaration.parent.parent) &&
      declaration.parent.parent.name.getText() === "Reflect"
    );
  }

  /**
   * Known direct property writes invalidate the original SDK receiver's method identity.
   */
  function modified(receiver: ts.Node): boolean {
    const binding = c.binding(receiver);
    if (!binding) return true;
    let changed = false;
    for (const file of c.files)
      walk(file, (node) => {
        if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
          return;
        if (
          (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) &&
          c.binding(node.left.expression) === binding
        )
          changed = true;
      });
    return changed;
  }

  /**
   * Only selected method declarations qualify; SDK-typed callback fields remain unknown.
   */
  function capability(node: ts.CallExpression): GraphNode | undefined {
    const cached = capabilities.get(node);
    if (cached) return cached;
    const receiver = node.arguments[0];
    if (!receiver || modified(receiver)) return;
    const type = c.type(receiver);
    const key = node.arguments[1] && c.value(node.arguments[1]);
    const names =
      key !== undefined ? [key] : (type?.getProperties().map((symbol) => symbol.name) ?? []);
    const targets: GraphNode[] = [];
    for (const name of names) {
      const member = c.memberType(receiver, [name]);
      if (!member?.getCallSignatures().length) continue;
      const declarations = type?.getProperty(name)?.declarations;
      if (
        !declarations?.length ||
        declarations.some((value) => !ts.isMethodDeclaration(value) && !ts.isMethodSignature(value))
      )
        return;
      const target = c.memberTarget(receiver, [name]);
      if (!target) return;
      targets.push(target);
    }
    if (!targets.length) return;
    if (key !== undefined && targets.length === 1) {
      capabilities.set(node, targets[0]);
      return targets[0];
    }
    const modules = new Set(targets.map((target) => String(target.properties?.libraryModule)));
    if (modules.size !== 1) return;
    const module = [...modules][0];
    const exports = [
      ...new Set(targets.map((target) => String(target.properties?.libraryExport))),
    ].sort();
    const label = `${[...new Set(exports.map((name) => name.split(".")[0]))].join("|")}.[computed]`;
    const target = c.addNode("external", `${module}::${label}`, node, {
      id: `library-reflection:${c.source(node).projectId}:${module}:${JSON.stringify(exports)}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: module,
        libraryExport: label,
        memberNameKnown: false,
        candidateMethodCount: exports.length,
        implementationCaptured: false,
      },
    });
    for (const candidate of targets)
      c.addEdge(
        target,
        candidate,
        node,
        "reference",
        "inferred",
        "typescript-sdk-member-candidates",
      );
    capabilities.set(node, target);
    return target;
  }

  /**
   * Immutable aliases and explicit binding retain the receiver that supplied a reflected function.
   */
  function reflected(node: ts.Node, seen = new Set<ts.Node>()): GraphNode | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return reflected(node.expression, seen);
    if (ts.isCallExpression(node)) {
      if (intrinsic(node.expression, "get")) return capability(node);
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "bind")
        return reflected(node.expression.expression, seen);
    }
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return reflected(declaration.initializer, seen);
  }

  return {
    id: "typescript-reflection",
    /**
     * A retrieved SDK method can be forwarded through ordinary application functions.
     */
    resolveValue(node, path) {
      const target = !path.length && reflected(node);
      return target ? [{ node, target }] : undefined;
    },
    /**
     * Binding records a reference; Reflect.apply records a possible SDK method invocation.
     */
    call(node) {
      const apply = intrinsic(node.expression, "apply");
      const value = apply
        ? node.arguments[0]
        : ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "bind"
          ? node.expression.expression
          : undefined;
      const target = value && reflected(value);
      if (!target) return false;
      c.addEdge(
        c.owner(node),
        target,
        node,
        apply ? "library" : "reference",
        "inferred",
        apply ? "typescript-reflective-sdk-call" : "typescript-reflective-sdk-binding",
      );
      return true;
    },
  };
}
