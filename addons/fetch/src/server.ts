import ts from "typescript";
import { posix, win32 } from "node:path";
import { type TypeScriptContext, type TypeScriptRule } from "@flower-code-analysis/typescript";
import { requestExpression } from "./request.ts";

/**
 * SDK contracts match an exact import and read only explicitly named data properties.
 */
interface Contract {
  /**
   * Package or literal module specifier that owns the boundary.
   */
  module?: string;

  /**
   * Captured module path for a local client contract, relative to the workspace.
   */
  file?: string;

  /**
   * Imported export name before any local aliasing.
   */
  export: string;

  /**
   * Optional method on the imported value.
   */
  member?: string;

  /**
   * Zero-based position of the argument containing request data.
   */
  argument?: number;

  /**
   * One-based invocation stage for curried client calls.
   */
  call?: number;

  /**
   * Property supplying the exact configured service name.
   */
  serviceProperty?: string;

  /**
   * Property supplying an origin-relative path.
   */
  pathProperty: string;

  /**
   * Explicit member-access patterns describing the service and operation behind a runtime address.
   * A pattern without `{operation}` names a service's base URL, and the path appended to it
   * identifies the operation.
   */
  pathFrom?: string | string[];

  /**
   * Known verb of this call when it is fixed by the SDK contract.
   */
  method?: string;

  /**
   * Property supplying the verb when it varies with each call.
   */
  methodProperty?: string;
}

/**
 * Validate configuration before matching any application calls.
 */
function contracts(input: unknown): Contract[] {
  if (input === undefined) return [];
  /**
   * Names must be explicit and verbs must be HTTP tokens; no wildcard contracts are inferred.
   */
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  if (
    !Array.isArray(input) ||
    !input.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        (item.file === undefined
          ? text(item.module)
          : item.module === undefined &&
            text(item.file) &&
            !posix.isAbsolute(item.file) &&
            !win32.parse(item.file).root &&
            !item.file.includes("\0") &&
            !item.file.split(/[/\\]/).includes("..") &&
            /\.[cm]?[jt]sx?$/.test(item.file)) &&
        text(item.export) &&
        (item.pathFrom === undefined
          ? text(item.serviceProperty)
          : (Array.isArray(item.pathFrom) ? item.pathFrom : [item.pathFrom]).length > 0 &&
            (Array.isArray(item.pathFrom) ? item.pathFrom : [item.pathFrom]).every(
              (pattern: unknown) =>
                typeof pattern === "string" &&
                /^\*\.(?:[\w$]+\.|\{(?:service|operation)\}\.)*[\w$}{]+$/.test(pattern) &&
                pattern.split(".").filter((part) => part === "{service}").length === 1 &&
                pattern.split(".").filter((part) => part === "{operation}").length <= 1,
            )) &&
        text(item.pathProperty) &&
        (item.member === undefined || text(item.member)) &&
        (item.argument === undefined ||
          (Number.isSafeInteger(item.argument) && item.argument >= 0)) &&
        (item.call === undefined || (Number.isSafeInteger(item.call) && item.call > 0)) &&
        (item.method === undefined
          ? text(item.methodProperty)
          : typeof item.method === "string" &&
            /^[A-Z]+$/i.test(item.method) &&
            item.methodProperty === undefined),
    )
  )
    throw new Error("Invalid server HTTP contract");
  const identities = input.map((item) =>
    JSON.stringify([item.module, item.file, item.export, item.member, item.call ?? 1]),
  );
  if (new Set(identities).size !== identities.length)
    throw new Error("Duplicate server HTTP contract");
  return input;
}

/**
 * A configured path read from a request option, with the text appended after it.
 */
interface ConfiguredPath {
  /**
   * The member access or alias that supplies the configured value.
   */
  path: ts.Expression;
  /**
   * Static text appended to the configured value, where unknown values read `{param}`.
   */
  suffix: string;
}

/**
 * Filling a placeholder or appending a sub-path keeps the configured operation, as in
 * `paths.item.replace(":id", id)` and `` `${paths.items}/${id}` ``.
 */
function configuredPath(c: TypeScriptContext, node: ts.Expression): ConfiguredPath {
  const value = requestExpression(c, node);
  /**
   * Static text of an appended operand.
   */
  const text = (operand: ts.Expression) => c.value(operand) ?? "{param}";
  if (
    ts.isCallExpression(value) &&
    ts.isPropertyAccessExpression(value.expression) &&
    ["replace", "replaceAll"].includes(value.expression.name.text) &&
    value.arguments.length === 2 &&
    c.value(value.arguments[0]) !== undefined
  )
    return configuredPath(c, value.expression.expression);
  if (
    ts.isTemplateExpression(value) &&
    !value.head.text &&
    (/^[/?#]/.test(value.templateSpans[0].literal.text) ||
      (value.templateSpans.length === 1 && !value.templateSpans[0].literal.text))
  ) {
    const [first, ...rest] = value.templateSpans;
    const inner = configuredPath(c, first.expression);
    return {
      path: inner.path,
      suffix:
        inner.suffix +
        first.literal.text +
        rest.map((span) => text(span.expression) + span.literal.text).join(""),
    };
  }
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    // Concatenation associates left, so the configured path is the leftmost operand.
    const operands: ts.Expression[] = [];
    let first: ts.Expression = value;
    while (ts.isBinaryExpression(first) && first.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      operands.unshift(first.right);
      first = first.left;
    }
    const [next] = operands;
    const head = ts.isTemplateExpression(next) ? next.head.text : c.value(next);
    if (head && /^[/?#]/.test(head)) {
      const inner = configuredPath(c, first);
      return { path: inner.path, suffix: inner.suffix + operands.map(text).join("") };
    }
  }
  return { path: value, suffix: "" };
}

/**
 * The receiver a destructured name reads from, with the member keys it selects on the way.
 * Parameters end the walk, because their caller supplies the root object.
 */
function destructured(
  declaration: ts.BindingElement,
  parts: string[],
): ts.Expression | ts.ParameterDeclaration | undefined {
  let element: ts.BindingElement = declaration;
  for (;;) {
    const key = element.propertyName ?? element.name;
    if (element.dotDotDotToken || !ts.isObjectBindingPattern(element.parent)) return;
    if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return;
    parts.unshift(key.text);
    const container = element.parent.parent;
    if (ts.isBindingElement(container)) {
      element = container;
      continue;
    }
    if (ts.isParameter(container)) return container;
    return ts.isVariableDeclaration(container) &&
      ts.isVariableDeclarationList(container.parent) &&
      container.parent.flags & ts.NodeFlags.Const
      ? container.initializer
      : undefined;
  }
}

/**
 * Extract logical names from syntax without reading the object storing the actual endpoint.
 */
function logicalDestination(
  c: TypeScriptContext,
  node: ts.Expression,
  patterns: readonly string[],
) {
  const parts: string[] = [];
  const { path, suffix } = configuredPath(c, node);
  let base = path;
  const seen = new Set<ts.Node>();
  for (;;) {
    if (seen.has(base)) return;
    seen.add(base);
    while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
      const key = ts.isPropertyAccessExpression(base)
        ? base.name.text
        : c.value(base.argumentExpression);
      if (!key || !/^[\w$-]+$/.test(key)) return;
      parts.unshift(key);
      base = base.expression;
    }
    if (!ts.isIdentifier(base)) break;
    // Constant aliases and destructuring keep reading the same configured object.
    const declaration = c.binding(base);
    if (declaration && ts.isBindingElement(declaration)) {
      const source = destructured(declaration, parts);
      if (!source) return;
      if (ts.isParameter(source)) break;
      base = requestExpression(c, source);
      continue;
    }
    const resolved = requestExpression(c, base);
    if (resolved === base) break;
    base = resolved;
  }
  if (!ts.isIdentifier(base) && base.kind !== ts.SyntaxKind.ThisKeyword) return;
  for (const pattern of patterns) {
    const keys = pattern.split(".").slice(1);
    if (
      keys.length !== parts.length ||
      keys.some((key, index) => !key.startsWith("{") && key !== parts[index])
    )
      continue;
    const operation = keys.indexOf("{operation}");
    return {
      service: parts[keys.indexOf("{service}")],
      // A base URL is identified by the path appended to it, without its query or fragment.
      operation: operation >= 0 ? parts[operation] : suffix.split(/[?#]/)[0] || "/",
    };
  }
}

/**
 * Unknown options are distinct from absent options, including spreads that can overwrite earlier values.
 */
function option(
  c: TypeScriptContext,
  input: ts.Expression | undefined,
  key: string,
): ts.Expression | null | undefined {
  if (!input) return;
  const node = requestExpression(c, input);
  if (!ts.isObjectLiteralExpression(node)) return null;
  for (let index = node.properties.length - 1; index >= 0; index--) {
    const property = node.properties[index];
    if (ts.isSpreadAssignment(property)) {
      // `flag && { … }` and literal alternatives only name the keys their objects declare.
      const spread = requestExpression(c, property.expression);
      const guarded =
        ts.isBinaryExpression(spread) &&
        spread.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
      const objects = guarded
        ? [spread.right]
        : ts.isConditionalExpression(spread)
          ? [spread.whenTrue, spread.whenFalse]
          : [spread];
      const values = objects.map((object) => option(c, object, key));
      if (values.every((value) => value === undefined)) continue;
      return objects.length === 1 && !guarded ? values[0] : null;
    }
    if (!property.name || ts.isComputedPropertyName(property.name)) return null;
    if (
      (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) ||
      property.name.text !== key
    )
      continue;
    if (ts.isPropertyAssignment(property)) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property)) return property.name;
    return null;
  }
}

/**
 * Record HTTP destinations with usable origins and omit credentials, queries, and fragments.
 */
function address(input: string | undefined, base?: string): string | undefined {
  if (!input || (!base && !/^https?:\/\//i.test(input)) || input.startsWith("//")) return;
  try {
    const url = new URL(input, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
      return (url.origin + url.pathname).replaceAll("%7Bparam%7D", "{param}");
  } catch {
    return;
  }
}

/**
 * Recognize Got's default export and the defaults of an explicitly extended instance.
 */
function got(
  c: TypeScriptContext,
  input: ts.Expression,
  seen = new Set<ts.Node>(),
): ts.CallExpression[] | undefined {
  const node = requestExpression(c, input);
  if (seen.has(node)) return;
  seen.add(node);
  const reference = c.imported(node);
  if (reference?.module === "got" && reference.name === "default") return [];
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "extend"
  ) {
    const parent = got(c, node.expression.expression, seen);
    if (parent) return [node, ...parent];
  }
}

/**
 * Supported HTTP shorthand methods on a Got instance.
 */
const gotMethods = new Set(["get", "post", "put", "patch", "head", "delete"]);

/**
 * Extract outbound server HTTP calls and declarative SDK boundaries within the TypeScript program.
 */
export function serverHttpRules(c: TypeScriptContext, input?: unknown): TypeScriptRule {
  const definitions = contracts(input);

  /**
   * Keep opaque destinations explicit and attach only independently established service ownership.
   */
  function emit(
    node: ts.CallExpression,
    method: string | undefined,
    destination: string | undefined,
    evidence: string,
    targetServiceId?: string,
    logicalOperation?: string,
  ) {
    const verb = method && /^[A-Z]+$/i.test(method) ? method.toUpperCase() : "UNKNOWN";
    c.fragment.requests.push({
      from: c.owner(node).id,
      protocol: "http",
      method: verb,
      address: verb !== "UNKNOWN" && destination ? destination : "{dynamic}",
      serviceId: c.source(node).serviceId,
      targetServiceId,
      ...(logicalOperation
        ? {
            logicalOperation,
            runtimeDestinationEvidence: `The declared client contract identifies operation ${logicalOperation}; its URL comes from runtime configuration.`,
          }
        : {}),
      evidence,
      ...c.location(node),
    });
    return true;
  }

  return {
    id: "server-http",
    /**
     * Match imported clients and preserve runtime gaps when request options are opaque.
     */
    call(node) {
      const callee = requestExpression(c, node.expression);
      const access = ts.isPropertyAccessExpression(callee) ? callee : undefined;
      const first = node.arguments[0];
      const second = node.arguments[1];
      const name = access?.name.text;
      const direct = c.imported(callee);
      const receiver = access && c.imported(access.expression);

      for (const contract of definitions) {
        let producer: ts.Expression | undefined = node.expression;
        for (let stage = 1; producer && stage < (contract.call ?? 1); stage++) {
          const application = requestExpression(c, producer);
          producer = ts.isCallExpression(application) ? application.expression : undefined;
        }
        if (!producer || ts.isCallExpression(producer)) continue;
        const property = ts.isPropertyAccessExpression(producer) ? producer : undefined;
        const selected = contract.member === undefined ? producer : property?.expression;
        const reference = selected && c.imported(selected);
        if (
          !selected ||
          (contract.file
            ? !c.isSourceExport(selected, contract.file.replaceAll("\\", "/"), contract.export)
            : reference?.module !== contract.module || reference?.name !== contract.export) ||
          (contract.member !== undefined && contract.member !== property?.name.text)
        )
          continue;
        const data = node.arguments[contract.argument ?? 0];
        /**
         * Read one contract property without inspecting unrelated request data.
         */
        const read = (property: string) => c.value(option(c, data, property) ?? undefined);
        const method = contract.method ?? read(contract.methodProperty!);
        if (contract.pathFrom) {
          const address = option(c, data, contract.pathProperty);
          const logical =
            address &&
            logicalDestination(
              c,
              address,
              Array.isArray(contract.pathFrom) ? contract.pathFrom : [contract.pathFrom],
            );
          const service =
            logical && c.workspace.services.find((item) => item.name === logical.service);
          return emit(
            node,
            method,
            undefined,
            "configured-http-contract",
            service?.id,
            service && logical ? logical.operation : undefined,
          );
        }
        const serviceName = read(contract.serviceProperty!);
        const service = c.workspace.services.find((item) => item.name === serviceName);
        const path = read(contract.pathProperty);
        return emit(
          node,
          method,
          service && path && /^\/(?!\/)/.test(path) ? path.split(/[?#]/, 1)[0] : undefined,
          "configured-http-contract",
          service?.id,
        );
      }

      const defaults = got(c, access && name && gotMethods.has(name) ? access.expression : callee);
      if (defaults) {
        const supplied = first && requestExpression(c, first);
        const objectForm = supplied && ts.isObjectLiteralExpression(supplied);
        const optionSources = [
          ...(objectForm ? [first] : [second]),
          ...defaults.flatMap((call) => [...call.arguments].reverse()),
        ];
        /**
         * Apply per-call overrides ahead of defaults from the newest extended client.
         */
        const setting = (key: string) => {
          for (const source of optionSources) {
            const value = option(c, source, key);
            if (value !== undefined) return value;
          }
        };
        const prefix = setting("prefixUrl");
        const base = c.value(prefix ?? undefined);
        const method = setting("method");
        const verb =
          name && gotMethods.has(name)
            ? name
            : method === undefined
              ? "GET"
              : c.value(method ?? undefined);
        const path = c.value(objectForm ? (setting("url") ?? undefined) : first);
        const destination =
          prefix !== undefined && base === undefined
            ? undefined
            : base
              ? path && !path.startsWith("/") && !/^[a-z][\w+.-]*:/i.test(path)
                ? address(path, base.replace(/\/+$/, "") + "/")
                : undefined
              : address(path);
        return emit(node, verb, destination, "got-request");
      }

      if (
        (direct?.module === "undici" && direct.name === "request") ||
        (receiver?.module === "undici" && receiver.name === "*" && name === "request")
      ) {
        const method = option(c, second, "method");
        const body = option(c, second, "body");
        const verb =
          method !== undefined
            ? c.value(method ?? undefined)
            : body === undefined || body?.kind === ts.SyntaxKind.NullKeyword
              ? "GET"
              : body && ts.isStringLiteralLike(body)
                ? body.text
                  ? "PUT"
                  : "GET"
                : undefined;
        const destination =
          option(c, second, "dispatcher") === undefined ? address(c.value(first)) : undefined;
        return emit(node, verb, destination, "undici-request");
      }

      const instance = access && name === "request" && requestExpression(c, access.expression);
      if (instance && ts.isNewExpression(instance)) {
        const constructor = c.imported(instance.expression);
        if (constructor?.module === "undici" && ["Client", "Pool"].includes(constructor.name)) {
          const origin = address(c.value(instance.arguments?.[0]));
          const path = c.value(option(c, first, "path") ?? undefined);
          return emit(
            node,
            c.value(option(c, first, "method") ?? undefined),
            origin && path && /^\/(?!\/)/.test(path) ? address(path, origin) : undefined,
            "undici-client-request",
          );
        }
      }
    },
  };
}
