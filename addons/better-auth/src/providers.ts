import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { factoryReturns } from "@flower-code-analysis/typescript/rules";

/**
 * An SDK registry element retains earlier captured plugin replacements as candidate implementations.
 */
interface ProviderInput {
  /**
   * Runtime factory supplying the initial provider registry.
   */
  producer: GraphNode;

  /**
   * Earlier source objects that may replace or wrap a provider.
   */
  candidates: ts.Node[];
}

/**
 * Track ordered captured plugin initializers without treating an SDK-shaped application object as a provider.
 */
export function authProviders(
  c: TypeScriptContext,
): Pick<TypeScriptRule, "prepare" | "resolveValue" | "call"> {
  const inputs = new Map<ts.ParameterDeclaration, ProviderInput[]>();
  const blocked = new Set<ts.ParameterDeclaration>();

  /**
   * Supported source callbacks retain their bodies and exact first input binding.
   */
  function callback(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
    const declaration = c.declaration(node) ?? node;
    return ts.isFunctionDeclaration(declaration) ||
      ts.isArrowFunction(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isMethodDeclaration(declaration)
      ? declaration
      : undefined;
  }

  /**
   * Captured writes and opaque object escapes invalidate a registry's original method capability.
   */
  function mutated(
    fn: ts.FunctionLikeDeclaration,
    parameter: ts.ParameterDeclaration,
    seen = new Set<ts.ParameterDeclaration>(),
  ): boolean {
    if (seen.has(parameter)) return false;
    const visited = new Set([...seen, parameter]);
    let changed = false;
    /**
     * A local receiver alias cannot hide a write to the registered input.
     */
    const alias = (node: ts.Node, seen = new Set<ts.Node>()): boolean => {
      if (seen.has(node)) return false;
      seen.add(node);
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
        return alias(node.expression, seen);
      const binding = c.binding(node);
      return (
        binding === parameter ||
        !!(
          binding &&
          ts.isVariableDeclaration(binding) &&
          binding.initializer &&
          alias(binding.initializer, seen)
        )
      );
    };
    walk(fn, (node) => {
      let receiver: ts.Node | undefined =
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
          ? node.left
          : ts.isDeleteExpression(node)
            ? node.expression
            : undefined;
      if (receiver) {
        while (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
          receiver = receiver.expression;
        if (alias(receiver)) changed = true;
      }
      if (ts.isCallExpression(node))
        node.arguments.forEach((argument, index) => {
          if (!alias(argument)) return;
          const target = callback(node.expression);
          const input = target?.parameters[index];
          if (!target || !input || mutated(target, input, visited)) changed = true;
        });
    });
    return changed;
  }

  /**
   * Ordered array positions retain known prefixes even when a later plugin spread is opaque.
   */
  function plugins(node: ts.Node, seen = new Set<ts.Node>()): (ts.Node[] | undefined)[] {
    if (seen.has(node)) return [undefined];
    const visited = new Set([...seen, node]);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return plugins(node.expression, visited);
    if (ts.isArrayLiteralExpression(node))
      return node.elements.flatMap((element) =>
        ts.isSpreadElement(element)
          ? plugins(element.expression, visited)
          : [
              c
                .values(element)
                ?.filter((value) => !value.absent)
                .map((value) => value.node),
            ],
      );
    if (ts.isConditionalExpression(node))
      return [...plugins(node.whenTrue, visited), ...plugins(node.whenFalse, visited)];
    const values = c.values(node);
    return values?.length
      ? values.flatMap((value) =>
          value.absent ? [] : value.node === node ? [undefined] : plugins(value.node, visited),
        )
      : [undefined];
  }

  /**
   * Only a registered initializer's own social-provider map supplies SDK registry elements.
   */
  function registryMap(
    node: ts.Node,
    parameter: ts.ParameterDeclaration,
  ): ts.CallExpression | undefined {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "map"
    )
      return;
    const receiver = node.expression.expression;
    if (
      !ts.isPropertyAccessExpression(receiver) ||
      receiver.name.text !== "socialProviders" ||
      c.binding(receiver.expression) !== parameter
    )
      return;
    const declaration = c.declaration(node.expression);
    const provider = declaration && c.declarationProvider(declaration);
    return provider?.standard && provider.name.startsWith("lib.") ? node : undefined;
  }

  /**
   * Identity returns preserve the registry; captured replacements contribute their source objects.
   */
  function replacements(
    node: ts.Node,
    parameter: ts.ParameterDeclaration,
    seen = new Set<ts.Node>(),
  ): ts.Node[] | undefined {
    if (seen.has(node)) return;
    const visited = new Set([...seen, node]);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return replacements(node.expression, parameter, visited);
    if (c.binding(node) === parameter) return [];
    if (ts.isConditionalExpression(node)) {
      const yes = replacements(node.whenTrue, parameter, visited),
        no = replacements(node.whenFalse, parameter, visited);
      return yes && no ? [...yes, ...no] : undefined;
    }
    if (ts.isObjectLiteralExpression(node)) return [node];
    const values = c.values(node);
    const results = values?.map((value) =>
      value.node !== node && !value.absent
        ? replacements(value.node, parameter, visited)
        : undefined,
    );
    return results?.length && results.every((value) => value !== undefined)
      ? results.flatMap((value) => value!)
      : undefined;
  }

  return {
    /**
     * Initializers run in registration order; unknown preceding plugins retain an unknown input phase.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node) || !node.arguments[0]) return;
          const imported = c.imported(node.expression);
          if (
            !imported ||
            !["better-auth", "better-auth/minimal"].includes(imported.module) ||
            imported.name !== "betterAuth"
          )
            return;
          const positions = c.values(node.arguments[0], ["plugins"]);
          if (!positions) return;
          const producer = c.addNode("external", "better-auth::socialProviders", node, {
            id: `better-auth-providers:${c.source(node).projectId}:${c.location(node).line}:${c.location(node).column}`,
            layer: "library",
            runtime: "library",
            properties: {
              sourceRole: "reference",
              libraryModule: "better-auth",
              libraryExport: "socialProviders",
              runtimeProvidedInput: true,
              implementationCaptured: false,
            },
          });
          const candidates: ts.Node[] = [];
          let known = true;
          for (const group of positions.flatMap((value) => plugins(value.node))) {
            if (!group) {
              known = false;
              continue;
            }
            for (const plugin of group) {
              const initializers = c.values(plugin, ["init"]);
              if (!initializers) {
                known = false;
                continue;
              }
              for (const value of initializers) {
                if (value.absent) continue;
                const initializer = callback(value.node);
                const parameter = initializer?.parameters[0];
                if (!initializer || !parameter) {
                  known = false;
                  continue;
                }
                const target = c.target(initializer);
                if (target)
                  c.addEdge(
                    c.owner(node),
                    target,
                    node,
                    "callback",
                    "inferred",
                    "better-auth-plugin-init",
                  );
                if (mutated(initializer, parameter)) known = false;
                for (const result of factoryReturns(initializer)) {
                  const registries = c.values(result, ["context", "socialProviders"]);
                  if (!registries) {
                    known = false;
                    continue;
                  }
                  /**
                   * Literal registry arrays can combine mapped SDK elements with captured custom providers.
                   */
                  function registry(node: ts.Node, seen = new Set<ts.Node>()): void {
                    if (!parameter || !initializer) {
                      known = false;
                      return;
                    }
                    if (seen.has(node)) {
                      known = false;
                      return;
                    }
                    const visited = new Set([...seen, node]);
                    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
                      return registry(node.expression, visited);
                    if (
                      ts.isPropertyAccessExpression(node) &&
                      node.name.text === "socialProviders" &&
                      c.binding(node.expression) === parameter
                    )
                      return;
                    if (ts.isArrayLiteralExpression(node)) {
                      for (const element of node.elements) {
                        if (ts.isSpreadElement(element)) {
                          registry(element.expression, visited);
                          continue;
                        }
                        const supplied = c.values(element);
                        if (!supplied) {
                          known = false;
                          continue;
                        }
                        for (const value of supplied) {
                          if (
                            ts.isObjectLiteralExpression(value.node) ||
                            (ts.isCallExpression(value.node) &&
                              c.libraryTarget(value.node.expression))
                          )
                            candidates.push(value.node);
                          else known = false;
                        }
                      }
                      return;
                    }
                    const mapping = registryMap(node, parameter);
                    const mapper = mapping?.arguments[0] && callback(mapping.arguments[0]);
                    const provider = mapper?.parameters[0];
                    if (!mapper || !provider) {
                      known = false;
                      return;
                    }
                    if (!known || c.callSites(initializer).length || mutated(mapper, provider))
                      blocked.add(provider);
                    const previous = inputs.get(provider) ?? [];
                    previous.push({ producer, candidates: [...candidates] });
                    inputs.set(provider, previous);
                    for (const returned of factoryReturns(mapper)) {
                      const objects = replacements(returned, provider);
                      if (objects) candidates.push(...objects);
                      else known = false;
                    }
                  }
                  for (const value of registries) if (!value.absent) registry(value.node);
                }
              }
            }
          }
        });
    },
    /**
     * Runtime-produced methods and captured application overrides remain distinct possible targets.
     */
    resolveValue(node, path) {
      const parameter = c.binding(node);
      if (
        !parameter ||
        !ts.isParameter(parameter) ||
        path.length !== 1 ||
        blocked.has(parameter) ||
        c.callSites(parameter.parent).length
      )
        return;
      const registrations = inputs.get(parameter);
      if (!registrations) return;
      const values = registrations.flatMap((registration) => {
        const target = c.memberTarget(node, path, undefined, registration.producer);
        const candidates = registration.candidates.map((value) => c.values(value, path));
        if (!target || candidates.some((value) => value === undefined)) return [undefined];
        return [
          { node, target, type: c.memberType(node, path) },
          ...candidates.flatMap((value) => value!),
        ];
      });
      return values.length && values.every((value) => value !== undefined)
        ? values.map((value) => value!)
        : undefined;
    },
    /**
     * Source invocations do not erase the additional SDK-supplied input path.
     */
    call(node) {
      let receiver: ts.Node = node.expression;
      while (ts.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
      const parameter = c.binding(receiver);
      if (
        parameter &&
        ts.isParameter(parameter) &&
        inputs.has(parameter) &&
        c.callSites(parameter.parent).length
      )
        c.fragment.unresolved.push({
          from: c.owner(node).id,
          ...c.location(node),
          expression: node.expression.getText(),
          reason: "mixed-runtime-callback-input",
        });
      return false;
    },
  };
}
