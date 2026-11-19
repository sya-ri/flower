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
   * Selected declaration package prefixes permitted to define these operations. An empty list
   * means the registration is a file or naming convention that itself proves the inputs, so the
   * application's own annotations need not come from a declaration package.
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
   * Root parameters, one per forwarding caller, whose bodies may also be invoked directly by
   * application code.
   */
  parameters: ts.ParameterDeclaration[];

  /**
   * Compiler type at the registered parameter, which proves declaration ownership after forwarding.
   */
  rootType?: ts.Type;
}

/**
 * Registrations made separately for the same documented contract agree with each other.
 */
function sameContract(left: CallbackInputContract, right: CallbackInputContract): boolean {
  return (
    left === right ||
    (left.module === right.module &&
      left.exported === right.exported &&
      left.members.join("\u0000") === right.members.join("\u0000") &&
      left.providers.join("\u0000") === right.providers.join("\u0000"))
  );
}

/**
 * Framework add-ons register documented input contracts without broadening language type heuristics.
 */
export function callbackInputs(c: TypeScriptContext) {
  const inputs = new Map<ts.ParameterDeclaration, CallbackInputContract>();
  const rests = new Map<ts.ParameterDeclaration, Map<number, CallbackInputContract>>();

  /**
   * Remove syntax that keeps the runtime value unchanged.
   */
  function unwrap(node: ts.Node): ts.Node {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      node = node.expression;
    return node;
  }

  /**
   * Follow immutable aliases to the expression that initialized them.
   */
  function constInitializer(declaration: ts.Node | undefined): ts.Expression | undefined {
    return declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
      ? declaration.initializer
      : undefined;
  }

  /**
   * One element of a registered rest parameter, reached directly or through a const alias.
   */
  function restElement(
    node: ts.Node,
    element: number,
    seen: Set<ts.Node>,
  ): SuppliedInput | undefined {
    const expression = unwrap(node);
    if (seen.has(expression)) return;
    seen.add(expression);
    const declaration = c.binding(expression);
    if (declaration && ts.isParameter(declaration)) {
      const contract = rests.get(declaration)?.get(element);
      if (!contract && declaration.dotDotDotToken && ts.isFunctionLike(declaration.parent))
        return forwardedAt(
          declaration.parent,
          declaration.parent.parameters.indexOf(declaration) + element,
          [],
          seen,
        );
      return contract
        ? {
            contract,
            path: [],
            parameters: [declaration],
            rootType: c.memberType(expression, [String(element)]),
          }
        : undefined;
    }
    const initializer = constInitializer(declaration);
    return initializer ? restElement(initializer, element, seen) : undefined;
  }

  /**
   * The input a captured call site passes at one parameter position, including rest spreads.
   */
  function argumentInput(
    site: ts.CallExpression | ts.NewExpression,
    index: number,
    seen: Set<ts.Node>,
  ): SuppliedInput | undefined {
    let position = 0;
    for (const argument of site.arguments ?? []) {
      if (ts.isSpreadElement(argument))
        return index >= position
          ? restElement(argument.expression, index - position, new Set(seen))
          : undefined;
      if (position === index) return supplied(argument, [], new Set(seen));
      position++;
    }
    return undefined;
  }

  /**
   * A parameter receives a runtime input when every captured caller forwards the same input.
   */
  function forwarded(
    parameter: ts.ParameterDeclaration,
    path: string[],
    seen: Set<ts.Node>,
  ): SuppliedInput | undefined {
    const owner = parameter.parent;
    if (parameter.dotDotDotToken || !ts.isFunctionLike(owner)) return;
    return forwardedAt(owner, owner.parameters.indexOf(parameter), path, seen);
  }

  /**
   * The input every captured caller passes at one argument position of a source function.
   */
  function forwardedAt(
    owner: ts.SignatureDeclaration,
    index: number,
    path: string[],
    seen: Set<ts.Node>,
  ): SuppliedInput | undefined {
    const sites = c.callSites(owner);
    if (!sites.length) return;
    let found: SuppliedInput | undefined;
    for (const site of sites) {
      const input = argumentInput(site, index, seen);
      if (
        !input ||
        (found &&
          (!sameContract(found.contract, input.contract) ||
            found.path.join(".") !== input.path.join(".")))
      )
        return;
      // Callers forwarding the same contract from different registrations keep every source.
      found = found
        ? { ...found, parameters: [...new Set([...found.parameters, ...input.parameters])] }
        : input;
    }
    return found && { ...found, path: [...found.path, ...path] };
  }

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
    if (ts.isElementAccessExpression(node) && ts.isNumericLiteral(node.argumentExpression)) {
      const input = restElement(node.expression, Number(node.argumentExpression.text), seen);
      return input && { ...input, path: [...input.path, ...path] };
    }
    const declaration = c.binding(node);
    if (declaration && ts.isParameter(declaration)) {
      const contract = inputs.get(declaration);
      if (contract) return { contract, path, parameters: [declaration], rootType: c.type(node) };
      return forwarded(declaration, path, seen);
    }
    if (
      declaration &&
      ts.isBindingElement(declaration) &&
      !declaration.dotDotDotToken &&
      ts.isObjectBindingPattern(declaration.parent) &&
      ts.isParameter(declaration.parent.parent)
    ) {
      // A destructured registered parameter supplies the named member.
      const parameter = declaration.parent.parent;
      const contract = inputs.get(parameter);
      const key = declaration.propertyName ?? declaration.name;
      if (!contract || !(ts.isIdentifier(key) || ts.isStringLiteral(key))) return;
      return { contract, path: [key.text, ...path], parameters: [parameter] };
    }
    if (
      declaration &&
      ts.isBindingElement(declaration) &&
      !declaration.dotDotDotToken &&
      ts.isArrayBindingPattern(declaration.parent)
    ) {
      const pattern = declaration.parent;
      const initializer = constInitializer(pattern.parent);
      if (!initializer) return;
      const input = restElement(initializer, pattern.elements.indexOf(declaration), seen);
      return input && { ...input, path: [...input.path, ...path] };
    }
    const initializer = constInitializer(declaration);
    if (initializer) return supplied(initializer, path, seen);
  }

  return {
    /**
     * The registered parameters, contract, and member path supplying an expression, if any.
     */
    input(node: ts.Node) {
      const input = supplied(node);
      return input && { contract: input.contract, path: input.path, parameters: input.parameters };
    },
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
      if (
        parameter &&
        (ts.isIdentifier(parameter.name) || ts.isObjectBindingPattern(parameter.name)) &&
        !parameter.dotDotDotToken
      ) {
        inputs.set(parameter, contract);
        return;
      }
      // A rest parameter receives the runtime inputs at and after its own position.
      const position = node.parameters.findIndex((item) => item.dotDotDotToken);
      const rest = node.parameters[position];
      if (rest && position <= index && ts.isIdentifier(rest.name)) {
        if (!rests.has(rest)) rests.set(rest, new Map());
        rests.get(rest)!.set(index - position, contract);
      }
    },
    /**
     * Declaration ownership and an exact contract path are both required before removing a gap.
     */
    call(node: ts.CallExpression): boolean {
      if (c.target(node.expression)) return false;
      const input = supplied(node.expression);
      if (!input || !input.contract.members.includes(input.path.join("."))) return false;
      if (input.parameters.some((parameter) => c.callSites(parameter.parent).length)) {
        c.fragment.unresolved.push({
          from: c.owner(node).id,
          ...c.location(node),
          expression: node.expression.getText(),
          reason: "mixed-runtime-callback-input",
        });
        return false;
      }
      const rootMember =
        input.rootType && input.path.length
          ? c.memberType(node.expression, input.path, input.rootType)
          : input.rootType;
      const candidates = [
        c.declaration(node.expression),
        c.type(node.expression)?.getCallSignatures()[0]?.declaration,
        rootMember?.getCallSignatures()[0]?.declaration,
      ];
      const provider = candidates
        .map((value) => value && c.declarationProvider(value))
        .find(
          (value) =>
            value && input.contract.providers.some((prefix) => value.name.startsWith(prefix)),
        );
      if (!provider && input.contract.providers.length) return false;
      const exported = `${input.contract.exported} callback.${input.path.join(".") || "function"}`;
      const boundary = c.addNode("external", `${input.contract.module}::${exported}`, node, {
        id: `library:${c.source(node).projectId}:${input.contract.module}:${exported}`,
        runtime: "library",
        layer: "library",
        properties: {
          sourceRole: "reference",
          libraryModule: input.contract.module,
          libraryExport: exported,
          ...(provider ? { declarationPackage: provider.name } : {}),
          implementationCaptured: false,
          runtimeProvidedInput: true,
        },
      });
      c.addEdge(c.owner(node), boundary, node, "library", "inferred", "runtime-callback-input");
      return true;
    },
  };
}
