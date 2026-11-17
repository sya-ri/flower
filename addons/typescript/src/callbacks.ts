import ts from "typescript";
import type { TypeScriptContext } from "./index.ts";

/**
 * A framework contract identifies runtime-provided callback inputs and their public operations.
 */
export interface CallbackInputContract {
  /**
   * Verified module supplying the callback registration API.
   */
  module: string;

  /**
   * Public registration API used as the boundary's provenance.
   */
  exported: string;

  /**
   * Exact member paths owned by the runtime; an empty path denotes a supplied function itself.
   */
  members: readonly string[];

  /**
   * Selected declaration package prefixes permitted to define these operations.
   */
  providers: readonly string[];
}

/**
 * A captured parameter and member path retain their runtime producer contract.
 */
interface SuppliedInput {
  /**
   * Registration contract proving ownership independently of the input's type name.
   */
  contract: CallbackInputContract;

  /**
   * Ordered public member names reached from the registered parameter.
   */
  path: string[];

  /**
   * Root parameter whose body may also be invoked directly by application code.
   */
  parameter: ts.ParameterDeclaration;
}

/**
 * Framework add-ons register documented input contracts without broadening language type heuristics.
 */
export function callbackInputs(c: TypeScriptContext) {
  const inputs = new Map<ts.ParameterDeclaration, CallbackInputContract>();

  /**
   * Immutable aliases preserve a runtime input while calls and opaque receivers remain unknown.
   */
  function supplied(
    node: ts.Node,
    path: string[] = [],
    seen = new Set<ts.Node>(),
  ): SuppliedInput | undefined {
    if (seen.has(node)) return;
    seen.add(node);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return supplied(node.expression, path, seen);
    if (ts.isPropertyAccessExpression(node))
      return supplied(node.expression, [node.name.text, ...path], seen);
    const declaration = c.binding(node);
    if (declaration && ts.isParameter(declaration)) {
      const contract = inputs.get(declaration);
      if (contract) return { contract, path, parameter: declaration };
    }
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return supplied(declaration.initializer, path, seen);
  }

  return {
    /**
     * Only captured callback bodies can receive a documented runtime parameter contract.
     */
    register(node: ts.Node, index: number, contract: CallbackInputContract) {
      const seen = new Set<ts.Node>();
      while (ts.isIdentifier(node)) {
        if (seen.has(node)) return;
        seen.add(node);
        const declaration = c.binding(node);
        if (declaration && ts.isFunctionDeclaration(declaration)) {
          node = declaration;
          break;
        }
        if (
          declaration &&
          ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) &&
          declaration.parent.flags & ts.NodeFlags.Const &&
          declaration.initializer
        )
          node = declaration.initializer;
        else return;
      }
      if (
        !(
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)
        ) ||
        !node.body
      )
        return;
      const parameter = node.parameters[index];
      if (parameter && ts.isIdentifier(parameter.name) && !parameter.dotDotDotToken)
        inputs.set(parameter, contract);
    },
    /**
     * Declaration ownership and an exact contract path are both required before removing a gap.
     */
    call(node: ts.CallExpression): boolean {
      if (c.target(node.expression)) return false;
      const input = supplied(node.expression);
      if (!input || !input.contract.members.includes(input.path.join("."))) return false;
      if (c.callSites(input.parameter.parent).length) {
        c.fragment.unresolved.push({
          from: c.owner(node).id,
          ...c.location(node),
          expression: node.expression.getText(),
          reason: "mixed-runtime-callback-input",
        });
        return false;
      }
      const candidates = [
        c.declaration(node.expression),
        c.type(node.expression)?.getCallSignatures()[0]?.declaration,
      ];
      const provider = candidates
        .map((value) => value && c.declarationProvider(value))
        .find(
          (value) =>
            value && input.contract.providers.some((prefix) => value.name.startsWith(prefix)),
        );
      if (!provider) return false;
      const exported = `${input.contract.exported} callback.${input.path.join(".") || "function"}`;
      const boundary = c.addNode("external", `${input.contract.module}::${exported}`, node, {
        id: `library:${c.source(node).projectId}:${input.contract.module}:${exported}`,
        runtime: "library",
        layer: "library",
        properties: {
          sourceRole: "reference",
          libraryModule: input.contract.module,
          libraryExport: exported,
          declarationPackage: provider.name,
          implementationCaptured: false,
          runtimeProvidedInput: true,
        },
      });
      c.addEdge(c.owner(node), boundary, node, "library", "inferred", "runtime-callback-input");
      return true;
    },
  };
}
