import ts from "typescript";
import type { GraphNode } from "flower-code-analysis";
import type { TypeScriptContext, TypeScriptDeclarations } from "./index.ts";
import { assignedValues, fieldValues } from "./assignments.ts";

/**
 * An external value keeps the source occurrence of its supplying import or factory.
 */
interface LibraryValue {
  /**
   * Declared external dependency supplying the value.
   */
  dependency: GraphNode;

  /**
   * Captured source occurrence that produced the value.
   */
  expression: ts.Node;

  /**
   * Alternatives come from different producers of one package, so no single producer is known.
   */
  mixed?: boolean;
}

/**
 * Merge alternative origins: one producer stays exact, while several producers of one package
 * still establish package ownership without naming a single producer.
 */
function combine(items: (LibraryValue | undefined)[]): LibraryValue | undefined {
  const [first] = items;
  if (!first || items.some((item) => !item)) return;
  if (items.every((item) => item!.dependency.id === first.dependency.id && !item!.mixed))
    return first;
  const module = first.dependency.properties?.libraryModule;
  return module !== undefined &&
    items.every((item) => item!.dependency.properties?.libraryModule === module)
    ? { ...first, mixed: true }
    : undefined;
}

/**
 * Trace callable declaration ownership without treating application callback types as implementations.
 */
export function libraryValueTarget(
  c: TypeScriptContext,
  node: ts.Node,
  signature: ts.Node | undefined,
  providerFor: (node: ts.Node) => TypeScriptDeclarations | undefined,
): GraphNode | undefined {
  const direct = c.dependency(node);
  if (direct) return direct;
  const imported = c.imported(node);
  const declared = c.declaration(node);
  const selected = declared && providerFor(declared);
  if (imported && selected && signature && providerFor(signature) === selected) {
    return c.addNode("external", `${imported.module}::${imported.name}`, node, {
      id: `library:${c.source(node).projectId}:${imported.module}:${imported.name}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: imported.module,
        libraryExport: imported.name,
        implementationCaptured: false,
        standardLibrary: selected.standard === true,
        declarationPackage: selected.name,
        ...(selected.version ? { declarationVersion: selected.version } : {}),
      },
    });
  }

  /**
   * Native Promise executors receive runtime-owned resolve and reject functions, irrespective of names.
   */
  function promiseResolver(value: ts.Node, seen = new Set<ts.Node>()): GraphNode | undefined {
    if (seen.has(value)) return;
    seen.add(value);
    const declaration = c.binding(value);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return promiseResolver(declaration.initializer, seen);
    if (!declaration || !ts.isParameter(declaration)) return;
    const executor = declaration.parent;
    if (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor)) return;
    const creation = executor.parent;
    if (!ts.isNewExpression(creation) || creation.arguments?.[0] !== executor) return;
    const constructor = c.declaration(creation.expression);
    const provider = constructor && providerFor(constructor);
    if (
      !constructor ||
      !ts.isVariableDeclaration(constructor) ||
      constructor.name.getText() !== "Promise" ||
      !provider?.standard ||
      !provider.name.startsWith("lib.")
    )
      return;
    const index = executor.parameters.indexOf(declaration);
    if (index !== 0 && index !== 1) return;
    const exported = `Promise executor ${index === 0 ? "resolve" : "reject"}`;
    return c.addNode("external", exported, value, {
      id: `library:${c.source(value).projectId}:${provider.name}:${exported}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: provider.name,
        libraryExport: exported,
        standardLibrary: true,
        implementationCaptured: false,
      },
    });
  }

  const resolver = promiseResolver(node);
  if (resolver) return resolver;

  /**
   * A function literal passed straight to a library call receives the library's own callbacks
   * when the parameter's function type comes from the same package, as with
   * `Future((reject, resolve) => …)`; parameters typed by the application stay unknown.
   */
  function libraryCallback(value: ts.Node, seen = new Set<ts.Node>()): GraphNode | undefined {
    if (seen.has(value)) return;
    seen.add(value);
    const declaration = c.binding(value);
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
    )
      return libraryCallback(declaration.initializer, seen);
    if (!declaration || !ts.isParameter(declaration) || declaration.dotDotDotToken) return;
    const callback = declaration.parent;
    if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return;
    let argument: ts.Node = callback;
    while (ts.isParenthesizedExpression(argument.parent)) argument = argument.parent;
    const call = argument.parent;
    if (
      (!ts.isCallExpression(call) && !ts.isNewExpression(call)) ||
      !call.arguments?.some((item) => item === argument)
    )
      return;
    const owner = c.declaration(call.expression);
    const provider = owner && providerFor(owner);
    const callee = c.dependency(call.expression) ?? c.libraryTarget(call.expression);
    const module = callee?.properties?.libraryModule;
    const name = callee?.properties?.libraryExport;
    if (
      callee?.runtime !== "library" ||
      typeof module !== "string" ||
      typeof name !== "string" ||
      !provider ||
      provider.standard ||
      !signature ||
      providerFor(signature) !== provider
    )
      return;
    const exported = `${name} callback parameter ${callback.parameters.indexOf(declaration)}`;
    return c.addNode("external", `${module}::${exported}`, value, {
      id: `library:${c.source(value).projectId}:${module}:${exported}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: module,
        libraryExport: exported,
        implementationCaptured: false,
        runtimeProvidedInput: true,
        declarationPackage: provider.name,
        ...(provider.version ? { declarationVersion: provider.version } : {}),
      },
    });
  }

  const provided = libraryCallback(node);
  if (provided) return provided;

  /**
   * A library factory call that produces a value directly, or a choice between such calls. Stored
   * bindings trace only these, since evaluating every assignment through value flow multiplies
   * across ordinary mutable locals.
   */
  function producer(value: ts.Node): LibraryValue | undefined {
    while (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isNonNullExpression(value) ||
      ts.isAwaitExpression(value)
    )
      value = value.expression;
    if (ts.isConditionalExpression(value))
      return combine([producer(value.whenTrue), producer(value.whenFalse)]);
    if (!ts.isCallExpression(value) && !ts.isNewExpression(value)) return;
    const candidate = c.libraryTarget(value.expression);
    const factory =
      c.dependency(value.expression) ??
      (candidate?.properties?.standardLibrary !== true ? candidate : undefined);
    return factory && { dependency: factory, expression: value };
  }

  /**
   * Follow SDK producers through captured source wrappers and immutable bindings.
   */
  function origin(value: ts.Node, seen = new Set<ts.Node>()): LibraryValue | undefined {
    if (seen.has(value)) return;
    seen.add(value);
    try {
      const imported = c.dependency(value);
      if (imported) return { dependency: imported, expression: value };
      if (
        ts.isParenthesizedExpression(value) ||
        ts.isAsExpression(value) ||
        ts.isNonNullExpression(value) ||
        ts.isAwaitExpression(value)
      )
        return origin(value.expression, seen);
      if (ts.isConditionalExpression(value))
        return combine([origin(value.whenTrue, seen), origin(value.whenFalse, seen)]);
      if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
        const candidate = c.libraryTarget(value.expression);
        const nativeResolvers =
          candidate?.properties?.standardLibrary === true &&
          candidate.properties.libraryExport === "PromiseConstructor.withResolvers";
        const factory =
          c.dependency(value.expression) ??
          (candidate && (candidate.properties?.standardLibrary !== true || nativeResolvers)
            ? candidate
            : undefined);
        if (factory) return { dependency: factory, expression: value };
        const values = c.values(value);
        const origins = values
          ?.filter((item) => item.node !== value)
          .map((item) =>
            item.target?.runtime === "library"
              ? { dependency: item.target, expression: item.node }
              : origin(item.node, seen),
          );
        const combined = origins && combine(origins);
        if (combined) return combined;
        return origin(value.expression, seen);
      }
      const declaration = c.binding(value);
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer
      )
        return origin(declaration.initializer, seen);
      // A lazily assigned binding keeps a producer that every plain assignment shares.
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) &&
        !(declaration.parent.flags & ts.NodeFlags.Const)
      ) {
        const assigned = assignedValues(c, declaration);
        const combined = assigned?.length && combine(assigned.map(producer));
        if (combined) return combined;
      }
      if (declaration && ts.isParameter(declaration)) {
        const values = c.values(value);
        const origins = values
          ?.filter((item) => item.node !== value)
          .map((item) =>
            item.target?.runtime === "library"
              ? { dependency: item.target, expression: item.node }
              : origin(item.node, seen),
          );
        const combined = origins && combine(origins);
        if (combined) return combined;
      }
      // A class field keeps a producer that its initializer and every assignment share.
      if (
        ts.isPropertyAccessExpression(value) &&
        value.expression.kind === ts.SyntaxKind.ThisKeyword
      ) {
        const field = c.declaration(value);
        const assigned = field && ts.isPropertyDeclaration(field) ? fieldValues(field) : undefined;
        const combined = assigned?.length && combine(assigned.map(producer));
        if (combined) return combined;
      }
      if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
        return origin(value.expression, seen);
      if (
        declaration &&
        ts.isBindingElement(declaration) &&
        ts.isVariableDeclaration(declaration.parent.parent)
      ) {
        const variable = declaration.parent.parent;
        if (
          ts.isVariableDeclarationList(variable.parent) &&
          variable.parent.flags & ts.NodeFlags.Const &&
          variable.initializer
        )
          return origin(variable.initializer, seen);
      }
      if (
        declaration &&
        ts.isPropertyDeclaration(declaration) &&
        declaration.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword,
        ) &&
        declaration.initializer
      )
        return origin(declaration.initializer, seen);
    } finally {
      seen.delete(value);
    }
  }

  /**
   * A library function typed to return its function argument's own type, as
   * `debounce<F>(fn: F, wait): F & { cancel(): void }`, returns a wrapper that runs the argument.
   */
  function wraps(call: ts.Node): boolean {
    if (!ts.isCallExpression(call)) return false;
    // A single call signature also names the function behind an alias such as `const f: typeof fn`.
    const signatures = c.type(call.expression)?.getCallSignatures();
    const callee =
      signatures?.length === 1 ? signatures[0].getDeclaration() : c.declaration(call.expression);
    if (!callee || !ts.isFunctionLike(callee) || !callee.type || !callee.typeParameters)
      return false;
    const names = new Set(callee.typeParameters.map((parameter) => parameter.name.text));
    const returned: readonly ts.TypeNode[] = ts.isIntersectionTypeNode(callee.type)
      ? callee.type.types
      : [callee.type];
    const wrapped = returned
      .filter((type): type is ts.TypeReferenceNode => ts.isTypeReferenceNode(type))
      .map((type) => type.typeName.getText())
      .filter((name) => names.has(name));
    return callee.parameters.some(
      (parameter, index) =>
        !!call.arguments[index] &&
        !!parameter.type &&
        ts.isTypeReferenceNode(parameter.type) &&
        wrapped.includes(parameter.type.typeName.getText()),
    );
  }

  /** The single library call a const binding or a class field holds, found without value flow. */
  function held(value: ts.Node): ts.CallExpression | undefined {
    const declaration = c.binding(value);
    const values =
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.initializer
        ? [declaration.initializer]
        : ts.isPropertyAccessExpression(value) &&
            value.expression.kind === ts.SyntaxKind.ThisKeyword
          ? (() => {
              const field = c.declaration(value);
              return field && ts.isPropertyDeclaration(field) ? fieldValues(field) : undefined;
            })()
          : undefined;
    const call = values?.length === 1 ? values[0] : undefined;
    return call && ts.isCallExpression(call) ? call : undefined;
  }

  // A value's origin cannot establish declaration ownership on its own, except for a wrapper
  // whose type is the application function it wraps.
  if (!(declared && providerFor(declared)) && !(signature && providerFor(signature))) {
    const call = held(node);
    const dependency = call && c.dependency(call.expression);
    const producerDeclaration = dependency && c.declaration(call.expression);
    const provider = producerDeclaration && providerFor(producerDeclaration);
    if (!call || !dependency || !provider || !wraps(call)) return;
    // Framework rules that return the wrapped function itself, as for a memoized callback, keep
    // the source implementation.
    if (c.values(call)?.some((value) => value.target && value.target.runtime !== "library")) return;
    const wrapper = { dependency, expression: call };
    const location = c.location(wrapper.expression);
    const module = String(wrapper.dependency.properties?.libraryModule);
    const exportName = String(wrapper.dependency.properties?.libraryExport);
    return c.addNode("external", `${module}::${exportName} returned callable`, wrapper.expression, {
      id: `library-return:${location.file}:${location.line}:${location.column}:${wrapper.dependency.id}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: module,
        libraryExport: exportName,
        returnedFunction: true,
        implementationCaptured: false,
        standardLibrary: provider.standard === true,
        declarationPackage: provider.name,
        ...(provider.version ? { declarationVersion: provider.version } : {}),
      },
    });
  }
  const value = origin(node);
  const declaration =
    node.kind === ts.SyntaxKind.SuperKeyword && signature && providerFor(signature)
      ? signature
      : declared && providerFor(declared)
        ? declared
        : (value || node.kind === ts.SyntaxKind.SuperKeyword) && signature && providerFor(signature)
          ? signature
          : undefined;
  if (!declaration) return;
  const provider = providerFor(declaration)!;
  const ownedMethod =
    ts.isClassLike(declaration.parent) ||
    (provider.standard &&
      (ts.isMethodSignature(declaration) ||
        ts.isMethodDeclaration(declaration) ||
        ts.isFunctionDeclaration(declaration)));
  if (!ownedMethod && !value) return;

  const memberName =
    "name" in declaration && declaration.name && ts.isIdentifier(declaration.name as ts.Node)
      ? (declaration.name as ts.Identifier).text
      : undefined;
  if (value && !ownedMethod && !memberName) {
    // A returned callable is named by its producer, which mixed alternatives cannot supply.
    if (value.mixed) return;
    const location = c.location(value.expression);
    const module = String(value.dependency.properties?.libraryModule);
    const exportName = String(value.dependency.properties?.libraryExport);
    const label = value.dependency.properties?.returnedFunction
      ? `${module}::${exportName}`
      : value.dependency.label;
    return c.addNode("external", `${label} returned callable`, value.expression, {
      id: `library-return:${location.file}:${location.line}:${location.column}:${value.dependency.id}`,
      runtime: "library",
      layer: "library",
      properties: {
        sourceRole: "reference",
        libraryModule: module,
        libraryExport: exportName,
        returnedFunction: true,
        implementationCaptured: false,
        standardLibrary: provider.standard === true,
        declarationPackage: provider.name,
        ...(provider.version ? { declarationVersion: provider.version } : {}),
      },
    });
  }
  const parent = declaration.parent;
  const container =
    "name" in parent && parent.name && ts.isIdentifier(parent.name as ts.Node)
      ? (parent.name as ts.Identifier).text
      : "";
  const name = ts.isConstructorDeclaration(declaration)
    ? "constructor"
    : "name" in declaration && declaration.name && ts.isIdentifier(declaration.name as ts.Node)
      ? (declaration.name as ts.Identifier).text
      : undefined;
  if (!name) return;
  const exported = container ? `${container}.${name}` : name;
  return c.addNode("external", `${provider.name}::${exported}`, node, {
    id: `library:${c.source(node).projectId}:${provider.name}:${exported}`,
    runtime: "library",
    layer: "library",
    properties: {
      sourceRole: "reference",
      libraryModule: provider.name,
      libraryExport: exported,
      implementationCaptured: false,
      standardLibrary: provider.standard === true,
      declarationPackage: provider.name,
      ...(provider.version ? { declarationVersion: provider.version } : {}),
    },
  });
}
