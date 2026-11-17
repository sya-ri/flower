import ts from "typescript";
import { walk, type TypeScriptContext } from "./index.ts";

/**
 * A captured property assignment retains its receiver and remaining member path.
 */
interface SourceWrite {
  /**
   * Stable local binding supplying the receiver.
   */
  binding: ts.Declaration;

  /**
   * Literal member path below that binding.
   */
  path: readonly string[];

  /**
   * Missing values represent compound, deleted, or otherwise opaque property contents.
   */
  value?: ts.Node;
}

/**
 * Index direct source property writes without assuming that a const object is immutable.
 */
export function sourceMutations(c: TypeScriptContext) {
  const writes = new Map<ts.Declaration, SourceWrite[]>();

  /**
   * Constant receiver aliases retain their original object identity across imported bindings.
   */
  function receiver(
    node: ts.Node,
    path: readonly string[] = [],
    seen = new Set<ts.Node>(),
  ): SourceWrite | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return receiver(node.expression, path, seen);
    if (ts.isPropertyAccessExpression(node))
      return receiver(node.expression, [node.name.text, ...path], seen);
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression && c.value(node.argumentExpression);
      return key === undefined
        ? receiver(node.expression, [], seen)
        : receiver(node.expression, [key, ...path], seen);
    }
    const binding = c.binding(node);
    if (!binding) return;
    if (
      ts.isVariableDeclaration(binding) &&
      binding.initializer &&
      ts.isVariableDeclarationList(binding.parent) &&
      binding.parent.flags & ts.NodeFlags.Const &&
      (ts.isIdentifier(binding.initializer) || ts.isPropertyAccessExpression(binding.initializer))
    )
      return receiver(binding.initializer, path, seen);
    return { binding, path };
  }

  for (const file of c.files)
    walk(file, (node) => {
      const assignment =
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      const changed = assignment
        ? node.left
        : ts.isDeleteExpression(node)
          ? node.expression
          : (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
              (node.operator === ts.SyntaxKind.PlusPlusToken ||
                node.operator === ts.SyntaxKind.MinusMinusToken)
            ? node.operand
            : undefined;
      if (
        !changed ||
        (!ts.isPropertyAccessExpression(changed) && !ts.isElementAccessExpression(changed))
      )
        return;
      const target = receiver(changed);
      if (!target) return;
      let member: ts.Node = changed;
      let opaque = false;
      while (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) {
        if (
          ts.isElementAccessExpression(member) &&
          c.value(member.argumentExpression) === undefined
        )
          opaque = true;
        member = member.expression;
      }
      const assigned = writes.get(target.binding) ?? [];
      assigned.push({
        ...target,
        value:
          !opaque && assignment && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
            ? node.right
            : undefined,
      });
      writes.set(target.binding, assigned);
    });

  /**
   * Prefix overlap includes overwritten containers and nested writes that cannot be reconstructed.
   */
  function at(node: ts.Node, path: readonly string[] = []): SourceWrite[] {
    const root = receiver(node, path);
    if (!root) return [];
    return (writes.get(root.binding) ?? [])
      .filter(
        (write) =>
          write.binding === root.binding &&
          write.path
            .slice(0, Math.min(write.path.length, root.path.length))
            .every((key, index) => key === root.path[index]),
      )
      .map((write) => ({
        ...write,
        path: root.path.slice(write.path.length),
        value: write.path.length <= root.path.length ? write.value : undefined,
      }));
  }

  return { at, receiver };
}
