import ts from "typescript";
import {
  createTypeScriptAdapter,
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { platformReference, requestExpression } from "@flower-code-analysis/fetch/request";
import { stringAddresses, stringValue } from "./values.ts";

/**
 * Only public request aliases describe an HTTP method. Form aliases share the same routes.
 */
const methods = new Map([
  ["get", "GET"],
  ["head", "HEAD"],
  ["options", "OPTIONS"],
  ["delete", "DELETE"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["postForm", "POST"],
  ["putForm", "PUT"],
  ["patchForm", "PATCH"],
]);

/**
 * One Axios factory call has its own defaults; module defaults have a separate identity.
 */
type Client = "default" | ts.CallExpression;

/**
 * Reuse source alias resolution while requiring a captured import from the actual Axios package.
 */
function client(c: TypeScriptContext, input: ts.Expression): Client | undefined {
  const node = requestExpression(c, input);
  const reference = c.imported(node);
  if (reference?.module === "axios" && (reference.name === "default" || reference.name === "*"))
    return "default";
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "create" &&
    c.imported(node.expression.expression)?.module === "axios"
  ) {
    const factory = c.imported(node.expression.expression);
    if (factory?.name === "default" || factory?.name === "*") return node;
  }
}

/**
 * Undefined means a setting is absent; null preserves uncertainty from opaque overrides or spreads.
 */
function option(c: TypeScriptContext, input: ts.Expression | undefined, name: string) {
  if (!input || platformReference(c, input, "undefined")) return;
  const node = requestExpression(c, input);
  if (!ts.isObjectLiteralExpression(node)) return null;
  for (const property of [...node.properties].reverse()) {
    if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return null;
    if (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) continue;
    if (property.name.text !== name) continue;
    if (ts.isPropertyAssignment(property)) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property)) return property.name;
    return null;
  }
}

/**
 * Combine Axios base and request paths without retaining user information, query values, or fragments.
 */
function address(url: string, base: string | undefined, allowAbsolute: boolean) {
  const absolute = /^(?:[\w+.-]+:)?\/\//.test(url);
  if (!absolute && /^[a-z][\w+.-]*:/i.test(url)) return;
  const combined =
    base && (!absolute || !allowAbsolute)
      ? base.replace(/\/+$/, "") + "/" + url.replace(/^\/+/, "")
      : url;
  if (/^https?:\/\//i.test(combined)) {
    try {
      const parsed = new URL(combined);
      if (!parsed.username && !parsed.password) return parsed.origin + parsed.pathname;
    } catch {
      return;
    }
  } else if (combined.startsWith("/") && !combined.startsWith("//")) {
    return combined.split(/[?#]/, 1)[0];
  }
}

/**
 * Emit possible request destinations for statically identified Axios clients.
 */
export function axiosRules(c: TypeScriptContext): TypeScriptRule {
  const modified = new Set<Client>();
  return {
    id: "axios",

    /**
     * Captured route-affecting mutations invalidate the corresponding client's static defaults.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (
            !ts.isBinaryExpression(node) ||
            node.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
            node.operatorToken.kind > ts.SyntaxKind.LastAssignment ||
            !ts.isPropertyAccessExpression(node.left)
          )
            return;
          const member = node.left.name.text;
          let receiver = node.left.expression;
          if (
            ts.isPropertyAccessExpression(receiver) &&
            receiver.name.text === "defaults" &&
            ["baseURL", "url", "method", "allowAbsoluteUrls", "adapter"].includes(member)
          )
            receiver = receiver.expression;
          else if (!methods.has(member) && !["request", "defaults"].includes(member)) return;
          const instance = client(c, receiver);
          if (instance) modified.add(instance);
        });
    },

    /**
     * Identify aliases, callable clients, and request options; preserve dynamic destinations explicitly.
     */
    call(node) {
      const callee = node.expression;
      const alias = ts.isPropertyAccessExpression(callee)
        ? methods.get(callee.name.text)
        : undefined;
      const propertyCall =
        ts.isPropertyAccessExpression(callee) && (alias || callee.name.text === "request");
      if (ts.isPropertyAccessExpression(callee) && !propertyCall && callee.name.text !== "default")
        return;
      const instance = client(
        c,
        propertyCall && ts.isPropertyAccessExpression(callee) ? callee.expression : callee,
      );
      if (!instance) return;
      const defaults = instance === "default" ? undefined : instance.arguments[0];
      const first = node.arguments[0];
      const direct = stringAddresses(c, first);
      const options = alias
        ? node.arguments[["POST", "PUT", "PATCH"].includes(alias) ? 2 : 1]
        : direct || node.arguments.length > 1
          ? node.arguments[1]
          : first;
      /**
       * Per-request options override a factory default if present.
       */
      const setting = (key: string) => {
        const scoped = option(c, options, key);
        return scoped === undefined ? option(c, defaults, key) : scoped;
      };
      const urlOption = alias || direct ? undefined : setting("url");
      const url = direct ?? (urlOption && stringAddresses(c, urlOption));
      const base = setting("baseURL");
      const baseValue = base && stringValue(c, base);
      const methodOption = alias ? undefined : setting("method");
      const methodValue = methodOption && stringValue(c, methodOption);
      const method =
        alias ?? (methodOption === undefined ? "GET" : methodValue?.text.toUpperCase());
      const absolute = setting("allowAbsoluteUrls");
      const allowAbsolute = absolute && requestExpression(c, absolute);
      const adapter = setting("adapter");
      const destination =
        !modified.has(instance) &&
        url &&
        method &&
        (base === undefined || baseValue) &&
        adapter === undefined &&
        (absolute === undefined ||
          allowAbsolute?.kind === ts.SyntaxKind.TrueKeyword ||
          allowAbsolute?.kind === ts.SyntaxKind.FalseKeyword)
          ? [
              ...new Set(
                url.texts
                  .map((item) =>
                    address(
                      item,
                      baseValue?.text,
                      allowAbsolute?.kind !== ts.SyntaxKind.FalseKeyword,
                    ),
                  )
                  .filter((item): item is string => item !== undefined),
              ),
            ]
          : [];
      const location = c.location(node);
      const owner = c.owner(node);
      const conditional =
        (url && url.conditional) ||
        (baseValue && baseValue.conditional) ||
        (methodValue && methodValue.conditional);
      for (const candidate of destination.length ? destination : ["{dynamic}"])
        c.fragment.requests.push({
          from: owner.id,
          protocol: "http",
          method: method ?? "UNKNOWN",
          address: candidate,
          serviceId: c.source(node).serviceId,
          evidence: conditional
            ? "axios-conditional-request"
            : destination.length > 1
              ? "axios-finite-destinations"
              : "axios-request",
          ...location,
        });
      if (destination.length && conditional)
        c.fragment.unresolved.push({
          from: owner.id,
          expression: "Axios request with an opaque alternative",
          reason: "conditional-axios-destination",
          ...location,
        });
      return true;
    },
  };
}

/**
 * Standalone executable analysis supports the TypeScript and JavaScript script dialects.
 */
export const axiosAdapter = {
  ...createTypeScriptAdapter(
    [axiosRules],
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  ),
  id: "axios",
};
