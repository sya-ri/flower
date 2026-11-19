import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "@flower-code-analysis/typescript";
import type { ProtocolInput, SuppliedInputs } from "flower-code-analysis";
import { walk } from "@flower-code-analysis/typescript";
import { addHttpInput } from "@flower-code-analysis/fetch/request";

/**
 * openapi-fetch exposes one uppercase method per HTTP verb on its client.
 */
const methods = new Set(["GET", "PUT", "POST", "DELETE", "OPTIONS", "HEAD", "PATCH", "TRACE"]);

/**
 * Request option carriers that openapi-fetch serializes from `params`.
 */
const parameterCarriers = ["query", "path", "header", "cookie"] as const;

/**
 * Bound recursion through nested body members and value flow.
 */
const maxDepth = 8;

/**
 * Member names established for one carrier, with uncertainty kept separate.
 */
interface Members {
  /**
   * Member names, with nested members joined by dots.
   */
  names: Set<string>;

  /**
   * Member scopes whose names could not be enumerated; an empty name covers the whole carrier.
   */
  opaque: Set<string>;
}

/**
 * Members whose names are unknown below a prefix.
 */
function unknownAt(prefix: string): Members {
  return { names: new Set(), opaque: new Set([prefix.replace(/\.$/, "")]) };
}

/**
 * No members and no uncertainty.
 */
function none(): Members {
  return { names: new Set(), opaque: new Set() };
}

/**
 * One request option read through source values, with uncertainty about its member set.
 */
interface OptionValue {
  /**
   * Expression supplying the option, when one was found.
   */
  node?: ts.Expression;

  /**
   * Whether the option might be supplied by a value whose members are unknown.
   */
  opaque: boolean;
}

/**
 * Remove syntax that does not change the runtime value.
 */
function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  )
    current = current.expression;
  return current;
}

/**
 * Recover openapi-fetch requests and the parameter and body members each call site supplies.
 */
export function openapiFetchRules(context: TypeScriptContext): TypeScriptRule {
  /**
   * Identify a `createClient` call imported from openapi-fetch.
   */
  const isClientFactory = (node: ts.Node): node is ts.CallExpression => {
    if (!ts.isCallExpression(node)) return false;
    const imported = context.imported(node.expression);
    return (
      imported?.module === "openapi-fetch" &&
      (imported.name === "default" || imported.name === "createClient")
    );
  };

  /**
   * Find the factory call that produced a client receiver through captured value flow.
   */
  const clientFactory = (receiver: ts.Expression): ts.CallExpression | undefined => {
    const expression = unwrap(receiver);
    if (isClientFactory(expression)) return expression;
    for (const value of context.values(expression) ?? []) {
      const node = ts.isExpression(value.node) ? unwrap(value.node) : value.node;
      if (isClientFactory(node)) return node;
    }
    const declaration = context.binding(expression);
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const initializer = unwrap(declaration.initializer);
      if (isClientFactory(initializer)) return initializer;
    }
    return undefined;
  };

  /**
   * Read a statically known `baseUrl` option; an unknown base keeps the request path relative.
   */
  const baseUrl = (factory: ts.CallExpression): string | undefined => {
    const options = factory.arguments[0] && unwrap(factory.arguments[0]);
    if (!options || !ts.isObjectLiteralExpression(options)) return undefined;
    const property = options.properties.find(
      (item): item is ts.PropertyAssignment =>
        ts.isPropertyAssignment(item) && propertyName(item.name) === "baseUrl",
    );
    const value = property && context.value(property.initializer);
    return value && /^https?:\/\//.test(value) ? value.replace(/\/$/, "") : undefined;
  };

  /**
   * Read a property name that is static in source.
   */
  const propertyName = (name: ts.PropertyName): string | undefined => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
      return name.text;
    if (ts.isComputedPropertyName(name)) return context.value(name.expression);
    return undefined;
  };

  /**
   * Fall back to compiler types: required members must be present, optional ones stay unknown.
   */
  const typedMembers = (node: ts.Expression, depth: number, prefix: string): Members => {
    const type = context.type(node);
    if (!type) return unknownAt(prefix);
    return membersOfType(node, type, depth, prefix, new Set());
  };

  /**
   * Enumerate members of a compiler type, treating literal-inferred object types as exact.
   */
  const membersOfType = (
    node: ts.Node,
    type: ts.Type,
    depth: number,
    prefix: string,
    seen: Set<ts.Type>,
  ): Members => {
    const result = none();
    if (seen.has(type) || depth > maxDepth) return unknownAt(prefix);
    seen.add(type);
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return unknownAt(prefix);
    if (type.isUnion()) {
      for (const member of type.types)
        merge(result, membersOfType(node, member, depth, prefix, seen));
      return result;
    }
    const element = type.getNumberIndexType();
    const arrayLike =
      ["Array", "ReadonlyArray"].includes(type.getSymbol()?.getName() ?? "") ||
      ((type.flags & ts.TypeFlags.Object) !== 0 &&
        ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0 &&
        (((type as ts.TypeReference).target.objectFlags ?? 0) & ts.ObjectFlags.Tuple) !== 0);
    // Array items are transparent in member names, matching how contracts nest item schemas.
    if (element && arrayLike) return membersOfType(node, element, depth, prefix, seen);
    if (!(type.flags & ts.TypeFlags.Object)) return result;
    for (const property of type.getProperties()) {
      const inferred = property.declarations?.every(
        (declaration) =>
          ts.isPropertyAssignment(declaration) ||
          ts.isShorthandPropertyAssignment(declaration) ||
          ts.isSpreadAssignment(declaration),
      );
      const optional = (property.flags & ts.SymbolFlags.Optional) !== 0;
      const name = `${prefix}${property.name}`;
      if (optional && !inferred) {
        result.opaque.add(name);
        continue;
      }
      result.names.add(name);
      if (depth < maxDepth) {
        const memberType = context.memberType(node, [property.name], type);
        if (memberType)
          merge(result, membersOfType(node, memberType, depth + 1, `${name}.`, new Set(seen)));
      }
    }
    return result;
  };

  /**
   * Combine alternative values: a member supplied by any alternative may reach the server.
   */
  const merge = (target: Members, source: Members) => {
    for (const name of source.names) target.names.add(name);
    for (const scope of source.opaque) target.opaque.add(scope);
  };

  /**
   * Enumerate the members an expression supplies, following source values before types.
   */
  const members = (
    node: ts.Expression,
    depth: number,
    prefix: string,
    seen: Set<ts.Node>,
    nested: boolean,
  ): Members => {
    const expression = unwrap(node);
    const result = none();
    if (seen.has(expression) || depth > maxDepth) return unknownAt(prefix);
    seen.add(expression);
    if (ts.isObjectLiteralExpression(expression)) {
      for (const property of expression.properties) {
        if (ts.isSpreadAssignment(property)) {
          merge(result, members(property.expression, depth, prefix, seen, nested));
          continue;
        }
        if (
          !ts.isPropertyAssignment(property) &&
          !ts.isShorthandPropertyAssignment(property) &&
          !ts.isMethodDeclaration(property)
        )
          continue;
        const key = propertyName(property.name);
        if (key === undefined) {
          result.opaque.add(prefix.replace(/\.$/, ""));
          continue;
        }
        const value = ts.isPropertyAssignment(property)
          ? property.initializer
          : ts.isShorthandPropertyAssignment(property)
            ? property.name
            : undefined;
        if (value && isAbsentValue(unwrap(value))) continue;
        const name = `${prefix}${key}`;
        result.names.add(name);
        if (nested && value) merge(result, members(value, depth + 1, `${name}.`, seen, nested));
      }
      return result;
    }
    if (ts.isArrayLiteralExpression(expression)) {
      for (const element of expression.elements)
        merge(
          result,
          members(
            ts.isSpreadElement(element) ? element.expression : element,
            depth,
            prefix,
            seen,
            nested,
          ),
        );
      return result;
    }
    if (ts.isConditionalExpression(expression)) {
      merge(result, members(expression.whenTrue, depth, prefix, seen, nested));
      merge(result, members(expression.whenFalse, depth, prefix, seen, nested));
      return result;
    }
    if (
      ts.isBinaryExpression(expression) &&
      [
        ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.AmpersandAmpersandToken,
      ].includes(expression.operatorToken.kind)
    ) {
      if (expression.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken)
        merge(result, members(expression.left, depth, prefix, seen, nested));
      merge(result, members(expression.right, depth, prefix, seen, nested));
      return result;
    }
    if (isAbsentValue(expression) || isScalar(expression)) return result;
    const returned = ts.isCallExpression(expression) ? returnedValues(expression) : undefined;
    if (returned) {
      for (const value of returned) merge(result, members(value, depth, prefix, seen, nested));
      return result;
    }
    const values = (context.values(expression) ?? []).filter(
      (value) => value.node !== expression && !value.absent,
    );
    if (values.length)
      for (const value of values)
        merge(
          result,
          ts.isExpression(value.node)
            ? members(value.node, depth, prefix, seen, nested)
            : typedMembers(expression, depth, prefix),
        );
    else if (nested || depth === 0) merge(result, typedMembers(expression, depth, prefix));
    return result;
  };

  /**
   * Resolve a captured source function from a callee or callback argument.
   */
  const sourceFunction = (node: ts.Expression): ts.SignatureDeclaration | undefined => {
    const expression = unwrap(node);
    if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) return expression;
    const declaration = context.declaration(expression);
    if (!declaration || declaration.getSourceFile().isDeclarationFile) return undefined;
    if (
      (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) &&
      declaration.body
    )
      return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const initializer = unwrap(declaration.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        return initializer;
    }
    return undefined;
  };

  /**
   * Collect a source function's returned expressions, excluding nested function bodies.
   */
  const returnsOf = (fn: ts.SignatureDeclaration): ts.Expression[] => {
    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return [fn.body];
    const body = (fn as ts.FunctionLikeDeclaration).body;
    if (!body) return [];
    const found: ts.Expression[] = [];
    /**
     * Visit statements of this function only.
     */
    const visit = (node: ts.Node) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(body, visit);
    return found;
  };

  /**
   * Values produced by a call: source function returns and array callbacks keep their members.
   */
  const returnedValues = (call: ts.CallExpression): ts.Expression[] | undefined => {
    const callee = unwrap(call.expression);
    if (ts.isPropertyAccessExpression(callee)) {
      const name = callee.name.text;
      const receiverType = context.type(callee.expression);
      // An untyped receiver is accepted: the member set still comes from the source callback.
      const array =
        !receiverType ||
        (receiverType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 ||
        !!receiverType.getNumberIndexType();
      if (array && ["map", "flatMap"].includes(name) && call.arguments[0]) {
        const callback = sourceFunction(call.arguments[0]);
        return callback ? returnsOf(callback) : undefined;
      }
      // Array operations that keep or reorder their elements carry the receiver's members.
      if (
        array &&
        ["filter", "slice", "toSorted", "toReversed", "sort", "reverse", "concat"].includes(name)
      )
        return [callee.expression, ...(name === "concat" ? call.arguments : [])];
    }
    const fn = sourceFunction(callee);
    if (!fn) return undefined;
    const returned = returnsOf(fn);
    return returned.length ? returned : undefined;
  };

  /**
   * Values that serialize no member, such as `undefined`.
   */
  const isAbsentValue = (node: ts.Expression) =>
    (ts.isIdentifier(node) && node.text === "undefined") ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isVoidExpression(node);

  /**
   * Primitive literals carry no nested members.
   */
  const isScalar = (node: ts.Expression) =>
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    ts.isTemplateExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    ts.isPrefixUnaryExpression(node);

  /**
   * Read one property of a request options object through source values when possible.
   */
  const option = (init: ts.Expression, path: readonly string[]): OptionValue => {
    let current: ts.Expression | undefined = unwrap(init);
    for (const key of path) {
      if (!current) return { opaque: false };
      if (ts.isObjectLiteralExpression(current)) {
        let found: ts.Expression | undefined;
        let opaque = false;
        for (const property of current.properties) {
          if (ts.isSpreadAssignment(property)) opaque = true;
          else if (
            (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
            propertyName(property.name) === key
          )
            found = ts.isPropertyAssignment(property) ? property.initializer : property.name;
        }
        if (!found) return { opaque };
        current = unwrap(found);
        continue;
      }
      const values = (context.values(current) ?? []).filter((value) => !value.absent);
      const literal = values.find(
        (value) => ts.isExpression(value.node) && ts.isObjectLiteralExpression(unwrap(value.node)),
      );
      if (values.length === 1 && literal) {
        current = unwrap(literal.node as ts.Expression);
        const next = option(current, [key]);
        if (!next.node) return next;
        current = next.node;
        continue;
      }
      const type = context.type(current);
      if (!type || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { opaque: true };
      return type.getProperty(key) ? { node: current, opaque: true } : { opaque: false };
    }
    return { node: current, opaque: false };
  };

  /**
   * Identify an unknown scope within a carrier.
   */
  const scopeKey = (location: string, name = "") => `${location}\u0000${name}`;

  /**
   * Establish the parameter and body members supplied by a request's options argument.
   */
  const supplied = (init: ts.Expression | undefined): SuppliedInputs => {
    const inputs: ProtocolInput[] = [];
    const opaque = new Set<string>();
    if (!init) return { inputs, opaque: [] };
    for (const carrier of parameterCarriers) {
      const value = option(init, ["params", carrier]);
      if (value.opaque && !value.node) {
        opaque.add(scopeKey(carrier));
        continue;
      }
      if (!value.node) continue;
      if (value.opaque) opaque.add(scopeKey(carrier));
      const found = members(value.node, 0, "", new Set(), false);
      for (const scope of found.opaque) opaque.add(scopeKey(carrier, scope));
      for (const name of found.names) inputs.push({ location: carrier, name });
    }
    const body = option(init, ["body"]);
    if (body.opaque && !body.node) opaque.add(scopeKey("body"));
    else if (body.node) {
      if (body.opaque) opaque.add(scopeKey("body"));
      const found = members(body.node, 0, "", new Set(), true);
      for (const scope of found.opaque) opaque.add(scopeKey("body", scope));
      for (const name of found.names) inputs.push({ location: "body", name });
    }
    return {
      inputs,
      opaque: [...opaque].map((key) => {
        const [location, name] = key.split("\u0000");
        return name ? { location, name } : { location };
      }),
    };
  };

  /**
   * A transport option given as a function value, declaration, or immutable alias.
   */
  const transportFunction = (node: ts.Node): ts.SignatureDeclaration | undefined => {
    if (ts.isFunctionLike(node)) return node;
    if (!ts.isIdentifier(node)) return undefined;
    const declaration = context.binding(node);
    if (declaration && ts.isFunctionDeclaration(declaration)) return declaration;
    const initializer =
      declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
        ? unwrap(declaration.initializer)
        : undefined;
    return initializer && ts.isFunctionLike(initializer) ? initializer : undefined;
  };

  return {
    id: "openapi-fetch",

    /**
     * A custom `fetch` option receives the Request each client call builds; the call sites record
     * the destinations, so the transport sends to the client's runtime receiver.
     */
    prepare() {
      for (const file of context.files)
        walk(file, (node) => {
          if (!isClientFactory(node) || !node.arguments[0]) return;
          const transports = (context.values(node.arguments[0], ["fetch"]) ?? [])
            .map((value) => (value.absent ? undefined : transportFunction(value.node)))
            .filter((fn): fn is ts.SignatureDeclaration => !!fn?.parameters[0]);
          if (!transports.length) return;
          const receiver = context.addNode("external", "openapi-fetch::createClient fetch", node, {
            id: `library:${context.source(node).projectId}:openapi-fetch:createClient fetch:${context.location(node).file}:${context.location(node).line}`,
            runtime: "library",
            layer: "library",
            properties: {
              sourceRole: "reference",
              libraryModule: "openapi-fetch",
              libraryExport: "createClient fetch",
              requestAddressKnown: false,
              endpointSelectionKnown: false,
              implementationCaptured: false,
            },
          });
          for (const transport of transports)
            addHttpInput(context, transport.parameters[0].name, {
              targetId: receiver.id,
              inputKind: "request",
              module: "openapi-fetch",
              exported: "createClient fetch",
            });
        });
    },

    /**
     * Record the declared operation path and supplied members without executing the client.
     */
    call(node) {
      const callee = node.expression;
      if (!ts.isPropertyAccessExpression(callee)) return;
      const member = callee.name.text;
      let method: string | undefined;
      let pathArgument: ts.Expression | undefined;
      let init: ts.Expression | undefined;
      if (methods.has(member)) {
        method = member;
        [pathArgument, init] = node.arguments;
      } else if (member === "request") {
        method = context.value(node.arguments[0])?.toUpperCase();
        if (!method || !methods.has(method)) return;
        [, pathArgument, init] = node.arguments;
      } else return;
      const factory = clientFactory(callee.expression);
      if (!factory) return;
      const path = pathArgument && context.value(pathArgument);
      if (path === undefined || !path.startsWith("/")) return;
      const base = baseUrl(factory);
      context.fragment.requests.push({
        from: context.owner(node).id,
        protocol: "http",
        method,
        address: base ? `${base}${path}` : path,
        serviceId: context.source(node).serviceId,
        evidence: "openapi-fetch-client",
        supplied: supplied(init),
        ...context.location(node),
      });
      return true;
    },
  };
}
