import ts from "typescript";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";

/**
 * Methods React calls on a mounted class component around its renders.
 */
const lifecycleMethods = new Set([
  "componentDidMount",
  "componentDidUpdate",
  "componentWillUnmount",
  "shouldComponentUpdate",
  "getSnapshotBeforeUpdate",
  "componentDidCatch",
  "getDerivedStateFromProps",
  "getDerivedStateFromError",
  "componentWillMount",
  "componentWillReceiveProps",
  "componentWillUpdate",
  "UNSAFE_componentWillMount",
  "UNSAFE_componentWillReceiveProps",
  "UNSAFE_componentWillUpdate",
]);

/**
 * Connect each class component's render to the lifecycle methods React runs with it, so whatever
 * renders the component also reaches what it does after mounting or updating.
 */
export function reactLifecycles(c: TypeScriptContext) {
  /**
   * A class extending React's Component or PureComponent, directly or through source classes.
   */
  function componentClass(node: ts.ClassLikeDeclaration, seen = new Set<ts.Node>()): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    const base = node.heritageClauses?.find(
      (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
    )?.types[0]?.expression;
    if (!base) return false;
    const imported = ts.isPropertyAccessExpression(base)
      ? c.imported(base.expression)
      : c.imported(base);
    const name = ts.isPropertyAccessExpression(base) ? base.name.text : imported?.name;
    if (
      imported?.module === "react" &&
      (ts.isPropertyAccessExpression(base) ? ["*", "default"].includes(imported.name) : true) &&
      (name === "Component" || name === "PureComponent")
    )
      return true;
    const declaration = c.declaration(base);
    return !!declaration && ts.isClassLike(declaration) && componentClass(declaration, seen);
  }

  return {
    /**
     * Add one lifecycle edge from each component's render to each lifecycle method it defines.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isClassLike(node) || !componentClass(node)) return;
          const methods = node.members.filter(
            (member): member is ts.MethodDeclaration =>
              ts.isMethodDeclaration(member) && !!member.body && ts.isIdentifier(member.name),
          );
          const render = methods.find((member) => (member.name as ts.Identifier).text === "render");
          const owner = render && c.target(render);
          if (!owner) return;
          for (const method of methods) {
            if (!lifecycleMethods.has((method.name as ts.Identifier).text)) continue;
            const target = c.target(method);
            if (target)
              c.addEdge(owner, target, method, "callback", "inferred", "react-class-lifecycle");
          }
        });
    },
  };
}
