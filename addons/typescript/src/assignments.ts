import ts from "typescript";
import { walk, type TypeScriptContext } from "./index.ts";

/**
 * Bindings are scanned once per compiler node.
 */
const assignments = new WeakMap<ts.VariableDeclaration, ts.Expression[] | undefined>();

/**
 * Values a mutable binding can hold, or undefined when an update is not a plain assignment.
 */
export function assignedValues(
  c: Pick<TypeScriptContext, "binding">,
  binding: ts.VariableDeclaration,
): ts.Expression[] | undefined {
  if (assignments.has(binding)) return assignments.get(binding);
  const scope = ts.findAncestor(binding, (node) => ts.isBlock(node) || ts.isSourceFile(node));
  let values: ts.Expression[] | undefined =
    scope && ts.isIdentifier(binding.name)
      ? binding.initializer
        ? [binding.initializer]
        : []
      : undefined;
  if (values)
    walk(scope!, (node) => {
      if (!values || !ts.isIdentifier(node) || node === binding.name) return;
      if (c.binding(node) !== binding) return;
      const parent = node.parent;
      if (
        ts.isBinaryExpression(parent) &&
        parent.left === node &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        // Resetting a cached value to null or undefined does not supply another producer.
        if (
          parent.right.kind !== ts.SyntaxKind.NullKeyword &&
          !(ts.isIdentifier(parent.right) && parent.right.text === "undefined")
        )
          values.push(parent.right);
      } else if (written(node)) values = undefined;
    });
  assignments.set(binding, values);
  return values;
}

/**
 * Compound updates and destructuring targets change a binding without a plain value.
 */
function written(node: ts.Node): boolean {
  for (let current = node; current.parent; current = current.parent) {
    const parent = current.parent;
    if (ts.isBinaryExpression(parent))
      return (
        parent.left === current &&
        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      );
    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
      return (
        parent.operator === ts.SyntaxKind.PlusPlusToken ||
        parent.operator === ts.SyntaxKind.MinusMinusToken
      );
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent))
      return parent.initializer === current;
    if (
      !ts.isArrayLiteralExpression(parent) &&
      !ts.isObjectLiteralExpression(parent) &&
      !(ts.isPropertyAssignment(parent) && parent.initializer === current) &&
      !ts.isShorthandPropertyAssignment(parent) &&
      !ts.isSpreadElement(parent) &&
      !ts.isSpreadAssignment(parent) &&
      !ts.isParenthesizedExpression(parent)
    )
      return false;
  }
  return false;
}

/**
 * Class fields are scanned once per compiler node.
 */
const fields = new WeakMap<ts.PropertyDeclaration, ts.Expression[] | undefined>();

/**
 * Values a class field can hold: its initializer and plain `this.field = value` assignments in the
 * class. Other writes in the file, or compound updates, leave the field unknown.
 */
export function fieldValues(field: ts.PropertyDeclaration): ts.Expression[] | undefined {
  if (fields.has(field)) return fields.get(field);
  const owner = field.parent;
  let values: ts.Expression[] | undefined =
    ts.isClassLike(owner) &&
    ts.isIdentifier(field.name) &&
    !field.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
      ? field.initializer
        ? [field.initializer]
        : []
      : undefined;
  const name = ts.isIdentifier(field.name) ? field.name.text : undefined;
  if (values)
    walk(field.getSourceFile(), (node) => {
      if (!values || !ts.isPropertyAccessExpression(node) || node.name.text !== name) return;
      if (!written(node)) return;
      const container =
        node.expression.kind === ts.SyntaxKind.ThisKeyword
          ? ts.findAncestor(node, (item) => ts.isClassLike(item))
          : undefined;
      // `this` in another class is that class's instance unless it extends the field's class.
      const base = container?.heritageClauses
        ?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
        ?.types[0]?.expression.getText();
      if (container && container !== owner && (!base || base !== owner.name?.getText())) return;
      const own = container === owner;
      const parent = node.parent;
      if (
        own &&
        ts.isBinaryExpression(parent) &&
        parent.left === node &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      )
        values.push(parent.right);
      else values = undefined;
    });
  fields.set(field, values);
  return values;
}
