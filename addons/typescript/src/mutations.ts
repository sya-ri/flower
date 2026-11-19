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
 * A computed key whose value is unknown stands for any one member, keeping the depth of the path.
 */
const anyKey = "\0";

/**
 * An unknown key typed as a number stands for one array position, never a named member.
 */
const anyIndex = "\0#";

/** Array positions are canonical non-negative integers. */
const position = /^(0|[1-9][0-9]*)$/;

/**
 * Keys match when they are equal or one of them is an unknown key that can name the other.
 */
const matches = (left: string, right: string) =>
  left === right ||
  left === anyKey ||
  right === anyKey ||
  (left === anyIndex && position.test(right)) ||
  (right === anyIndex && position.test(left));

/**
 * Paths overlap when every key they share matches.
 */
const overlaps = (left: readonly string[], right: readonly string[]) =>
  left
    .slice(0, Math.min(left.length, right.length))
    .every((key, index) => matches(key, right[index]));

/**
 * Index direct source property writes without assuming that a const object is immutable.
 */
export function sourceMutations(c: TypeScriptContext) {
  const writes = new Map<ts.Declaration, SourceWrite[]>();
  const escapes = new Map<ts.Declaration, (readonly string[])[]>();

  /**
   * Track the original imported object behind a const destructuring binding.
   */
  function destructured(
    binding: ts.BindingElement,
    path: readonly string[],
    seen: Set<ts.Node>,
  ): SourceWrite | undefined {
    if (!ts.isObjectBindingPattern(binding.parent) || binding.dotDotDotToken || binding.initializer)
      return;
    const key = binding.propertyName ?? binding.name;
    if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return;
    const owner = binding.parent.parent;
    const member = [key.text, ...path];
    if (ts.isBindingElement(owner)) return destructured(owner, member, seen);
    if (
      ts.isVariableDeclaration(owner) &&
      ts.isVariableDeclarationList(owner.parent) &&
      owner.parent.flags & ts.NodeFlags.Const &&
      owner.initializer
    )
      return receiver(owner.initializer, member, seen);
  }

  /**
   * A literal key, or the kind of member an unknown key can name.
   */
  function key(node: ts.Expression): string {
    if (ts.isNumericLiteral(node)) return String(Number(node.text));
    const value = c.value(node);
    if (value !== undefined) return value;
    const type = c.type(node);
    return type && !(type.flags & ts.TypeFlags.Any) && type.flags & ts.TypeFlags.NumberLike
      ? anyIndex
      : anyKey;
  }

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
    if (ts.isElementAccessExpression(node))
      return receiver(node.expression, [key(node.argumentExpression), ...path], seen);
    const binding = c.binding(node);
    if (!binding) return;
    if (ts.isBindingElement(binding)) return destructured(binding, path, seen);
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

  /**
   * Only module-level object literals participate in static configuration reads.
   */
  function constant(binding: ts.Declaration): boolean {
    if (ts.isExportAssignment(binding)) return ts.isObjectLiteralExpression(binding.expression);
    return (
      ts.isVariableDeclaration(binding) &&
      ts.isVariableDeclarationList(binding.parent) &&
      !!(binding.parent.flags & ts.NodeFlags.Const) &&
      ts.isVariableStatement(binding.parent.parent) &&
      ts.isSourceFile(binding.parent.parent.parent) &&
      !!binding.initializer &&
      ts.isObjectLiteralExpression(binding.initializer)
    );
  }

  /**
   * Compiler-owned read operations cannot replace a member of their input object.
   */
  function readsOnly(call: ts.CallExpression): boolean {
    const target = c.declaration(call.expression);
    if (
      !target ||
      !ts.isMethodSignature(target) ||
      !ts.isIdentifier(target.name) ||
      !ts.isInterfaceDeclaration(target.parent)
    )
      return false;
    const provider = c.declarationProvider(target);
    if (!provider?.standard || !provider.name.startsWith("lib.")) return false;
    const owner = target.parent.name.text;
    const method = target.name.text;
    return (
      (owner === "ObjectConstructor" && ["keys", "values", "entries"].includes(method)) ||
      (owner === "JSON" &&
        method === "stringify" &&
        (!call.arguments[1] || call.arguments[1].kind === ts.SyntaxKind.NullKeyword)) ||
      (["Array", "ReadonlyArray"].includes(owner) && method === "includes")
    );
  }

  /**
   * Escaping an object can change its members, while primitive reads carry no object identity.
   */
  function escape(node: ts.Expression) {
    const value = receiver(ts.isSpreadElement(node) ? node.expression : node);
    if (!value || !constant(value.binding)) return;
    const type = c.type(node);
    const primitive =
      ts.TypeFlags.StringLike |
      ts.TypeFlags.NumberLike |
      ts.TypeFlags.BooleanLike |
      ts.TypeFlags.BigIntLike |
      ts.TypeFlags.ESSymbolLike |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined;
    if (type && (type.isUnion() ? type.types : [type]).every((part) => part.flags & primitive))
      return;
    const paths = escapes.get(value.binding) ?? [];
    paths.push(value.path);
    escapes.set(value.binding, paths);
  }

  for (const file of c.files)
    walk(file, (node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        if (!ts.isCallExpression(node) || !readsOnly(node)) {
          for (const argument of node.arguments ?? []) escape(argument);
          if (ts.isPropertyAccessExpression(node.expression)) escape(node.expression.expression);
        }
      } else if (ts.isReturnStatement(node) && node.expression) escape(node.expression);
      else if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isVariableDeclarationList(node.parent) &&
        !(node.parent.flags & ts.NodeFlags.Const)
      )
        escape(node.initializer);
      const assignment =
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      if (assignment && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) escape(node.right);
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
      const opaque = target.path.some((key) => key.startsWith(anyKey));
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
      .filter((write) => write.binding === root.binding && overlaps(write.path, root.path))
      .map((write) => ({
        ...write,
        path: root.path.slice(write.path.length),
        // A read through an unknown key may name a sibling of the written member.
        value:
          write.path.length <= root.path.length &&
          !root.path
            .slice(0, write.path.length)
            .some((key, index) => key !== write.path[index] || key.startsWith(anyKey))
            ? write.value
            : undefined,
      }));
  }

  /**
   * A write or escape affects its ancestors and descendants, but never a sibling property.
   */
  function stableConstantMember(node: ts.Node): boolean {
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
    const root = receiver(node);
    return (
      !!root &&
      constant(root.binding) &&
      !at(node).length &&
      !(escapes.get(root.binding) ?? []).some((path) => overlaps(path, root.path))
    );
  }

  return { at, receiver, stableConstantMember };
}
