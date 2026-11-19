import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import { walk, type TypeScriptContext } from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import type { reactProps, ReactTarget } from "./props.ts";

/**
 * Ref producers preserve source factories, explicit SDK boundaries, and opaque overrides separately.
 */
type Handle =
  | {
      /**
       * Source expressions supplying the handle's object members.
       */
      values: readonly ts.Expression[];
    }
  | {
      /**
       * An imported component supplies a library-owned handle without captured implementation bodies.
       */
      library: GraphNode;
    }
  | {
      /**
       * An unsupported producer can override this ref and prevents complete resolution.
       */
      unknown: true;
    };

/**
 * Immutable aliases preserve ref object identity without treating the object itself as a callable.
 */
export function reactRef(
  c: TypeScriptContext,
  node: ts.Node,
  api: (node: ts.Node) => string | undefined,
  seen = new Set<ts.Node>(),
): GraphNode | undefined {
  if (seen.has(node)) return;
  seen.add(node);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
    return reactRef(c, node.expression, api, seen);
  if (ts.isCallExpression(node) && ["useRef", "createRef"].includes(api(node.expression) ?? "")) {
    const location = c.location(node);
    return c.addNode("function", "React ref", node, {
      id: `react-ref:${location.file}:${location.line}:${location.column}`,
      properties: { display: "detail", sourceRole: "reference", reactRef: true },
    });
  }
  const declaration = c.binding(node);
  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & ts.NodeFlags.Const &&
    declaration.initializer
  )
    return reactRef(c, declaration.initializer, api, seen);
}

/**
 * Connect imperative methods to captured handle factories, including callback refs and current aliases.
 */
export function reactRefs(
  c: TypeScriptContext,
  props: Pick<ReturnType<typeof reactProps>, "resolve" | "members">,
  api: (node: ts.Node) => string | undefined,
  component: (node: ts.Node) => GraphNode[] | undefined,
) {
  const handles = new Map<string, Handle[]>();
  const implementations = new Map<string, ts.FunctionLikeDeclaration>();

  /**
   * Every captured producer remains a possible value until an invocation is resolved.
   */
  function register(id: string, handle: Handle) {
    const values = handles.get(id) ?? [];
    values.push(handle);
    handles.set(id, values);
  }

  /**
   * Callback refs receive the same handle through their first parameter rather than a current field.
   */
  function current(node: ts.Node, seen = new Set<ts.Node>()): string[] | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isConditionalExpression(node)) {
      const yes = current(node.whenTrue, new Set(seen));
      const no = current(node.whenFalse, new Set(seen));
      return yes?.length && no?.length ? [...new Set([...yes, ...no])] : undefined;
    }
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return current(node.expression, seen);
    if (ts.isPropertyAccessExpression(node) && node.name.text === "current") {
      const values = props.resolve(node.expression);
      if (values?.length && values.every((value) => value.target.properties?.reactRef === true))
        return values.map((value) => value.target.id);
    }
    const declaration = c.binding(node);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return current(declaration.initializer, seen);
    if (declaration && ts.isParameter(declaration)) {
      const owner = c.target(declaration.parent);
      const key = owner && `callback-ref:${owner.id}`;
      if (key && handles.has(key) && implementations.get(owner!.id)?.parameters[0] === declaration)
        return [key];
    }
  }

  /**
   * Source assignments may forward another known handle; unknown assignments remain blocking evidence.
   */
  function members(
    id: string,
    method: string,
    call: ts.CallExpression,
    seen = new Set<string>(),
  ): ReactTarget[] | undefined {
    if (seen.has(id)) return;
    const visited = new Set([...seen, id]);
    const values = handles.get(id);
    if (!values?.length) return;
    const results = values.map((handle) => {
      if ("unknown" in handle) return;
      if ("library" in handle) {
        const declaration = c.declaration(call.expression);
        const provider = declaration && c.declarationProvider(declaration);
        if (!provider || (declaration && c.files.includes(declaration.getSourceFile()))) return;
        const library = handle.library;
        const exported = `${library.properties?.libraryExport} ref.${method}`;
        return [
          {
            target: c.addNode(
              "external",
              `${library.properties?.libraryModule}::${exported}`,
              call,
              {
                id: `react-library-ref:${c.source(call).projectId}:${library.id}:${method}`,
                runtime: "library",
                layer: "library",
                properties: {
                  sourceRole: "reference",
                  libraryModule: String(library.properties?.libraryModule),
                  libraryExport: exported,
                  implementationCaptured: false,
                  declarationPackage: provider.name,
                  standardLibrary: provider.standard === true,
                },
              },
            ),
          },
        ];
      }
      const resolved = handle.values.map((value) => {
        const direct = props.members(value, [method]);
        if (direct) return direct;
        const forwarded = current(value);
        const linked = forwarded?.map((key) => members(key, method, call, visited));
        return linked?.length && linked.every((item) => item?.length)
          ? linked.flatMap((item) => item!)
          : undefined;
      });
      return resolved.length && resolved.every((value) => value?.length)
        ? resolved.flatMap((value) => value!)
        : undefined;
    });
    return results.every((value) => value?.length) ? results.flatMap((value) => value!) : undefined;
  }

  return {
    /**
     * Register all handle definitions before resolving calls, independently of source file order.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (
            ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node)
          ) {
            const target = c.target(node);
            if (target) implementations.set(target.id, node);
          }
          if (
            ts.isCallExpression(node) &&
            api(node.expression) === "useRef" &&
            node.arguments[0] &&
            ts.isObjectLiteralExpression(node.arguments[0])
          ) {
            const target = reactRef(c, node, api);
            if (target) register(target.id, { values: [node.arguments[0]] });
          }
        });
      for (const file of c.files)
        walk(file, (node) => {
          if (
            ts.isCallExpression(node) &&
            api(node.expression) === "useImperativeHandle" &&
            node.arguments[0]
          ) {
            const supplied = node.arguments[1] && props.resolve(node.arguments[1]);
            const factories = supplied?.map((value) =>
              completeFactoryReturns(implementations.get(value.target.id)),
            );
            const values =
              factories?.length && factories.every((value) => value?.length)
                ? factories.flatMap((value) => value!)
                : undefined;
            for (const value of props.resolve(node.arguments[0]) ?? []) {
              if (value.target.properties?.valueAbsent) continue;
              const key = value.target.properties?.reactRef
                ? value.target.id
                : implementations.has(value.target.id)
                  ? `callback-ref:${value.target.id}`
                  : undefined;
              if (key) register(key, values ? { values } : { unknown: true });
            }
          }
          if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isPropertyAccessExpression(node.left) &&
            node.left.name.text === "current"
          )
            for (const value of props.resolve(node.left.expression) ?? [])
              if (value.target.properties?.reactRef) {
                const type = c.type(node.right);
                if (
                  node.right.kind !== ts.SyntaxKind.NullKeyword &&
                  (!type || !(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)))
                )
                  register(value.target.id, { values: [node.right] });
              }
          if (
            (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
            !component(node.tagName)
          ) {
            for (const attribute of node.attributes.properties) {
              if (
                !ts.isJsxAttribute(attribute) ||
                attribute.name.getText() !== "ref" ||
                !attribute.initializer ||
                !ts.isJsxExpression(attribute.initializer) ||
                !attribute.initializer.expression
              )
                continue;
              const library = c.dependency(node.tagName);
              for (const value of props.resolve(attribute.initializer.expression) ?? [])
                if (value.target.properties?.reactRef)
                  register(value.target.id, library ? { library } : { unknown: true });
            }
          }
        });
    },
    /**
     * A complete set of handle producers adds source call edges rather than opaque ref-member gaps.
     */
    call(node: ts.CallExpression): boolean {
      const expression = node.expression;
      if (
        !ts.isPropertyAccessExpression(expression) ||
        c.target(expression) ||
        c.libraryTarget(expression)
      )
        return false;
      const keys = current(expression.expression);
      const resolved = keys?.map((key) => members(key, expression.name.text, node));
      if (!resolved?.length || resolved.some((value) => !value?.length)) return false;
      const targets = resolved.flatMap((value) => value!);
      if (targets.some((value) => value.target.properties?.valueAbsent) && !node.questionDotToken)
        return false;
      for (const value of targets)
        c.addEdge(
          c.owner(node),
          value.target,
          node,
          value.target.properties?.valueAbsent
            ? "reference"
            : value.target.kind === "external"
              ? "library"
              : "call",
          "inferred",
          "react-imperative-handle",
        );
      return true;
    },
  };
}

/**
 * Values a plain `useRef` object's `current` can hold: its initial value and every captured
 * assignment. A ref that escapes its declaring function may be written elsewhere and stays unknown.
 */
export function refCurrentValues(
  c: TypeScriptContext,
  node: ts.Node,
  path: readonly string[],
  api: (node: ts.Node) => string | undefined,
): ReturnType<TypeScriptContext["values"]> {
  if (path[0] !== "current" || !ts.isIdentifier(node)) return;
  const declaration = c.binding(node);
  if (
    !declaration ||
    !ts.isVariableDeclaration(declaration) ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    !(declaration.parent.flags & ts.NodeFlags.Const) ||
    !declaration.initializer ||
    !ts.isCallExpression(declaration.initializer) ||
    api(declaration.initializer.expression) !== "useRef"
  )
    return;
  let scope: ts.Node = declaration;
  while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  const assigned: ts.Expression[] = [];
  let escaped = false;
  walk(scope, (reference) => {
    if (escaped || !ts.isIdentifier(reference) || reference === declaration.name) return;
    if (c.binding(reference) !== declaration) return;
    const parent = reference.parent;
    if (!ts.isPropertyAccessExpression(parent) || parent.name.text !== "current") {
      escaped = true;
      return;
    }
    const write = parent.parent;
    if (
      ts.isBinaryExpression(write) &&
      write.left === parent &&
      write.operatorToken.kind === ts.SyntaxKind.EqualsToken
    )
      assigned.push(write.right);
    else if (
      ts.isBinaryExpression(write) &&
      write.left === parent &&
      write.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      write.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      escaped = true;
  });
  if (escaped) return;
  const initial = declaration.initializer.arguments[0];
  const rest = path.slice(1);
  const values = [
    initial
      ? c.values(initial, rest)
      : [{ node: declaration.initializer, absent: true, absentPath: rest.length }],
    ...assigned.map((value) => c.values(value, rest)),
  ];
  return values.every((value) => value !== undefined)
    ? values.flatMap((value) => value!)
    : undefined;
}
