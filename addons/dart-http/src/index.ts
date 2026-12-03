import type { DartArgument, DartCall, DartContext, DartRule } from "@flower-code-analysis/dart";

/**
 * HTTP methods of `package:http` request functions and `Client` methods.
 */
const methods = new Map([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["head", "HEAD"],
  ["read", "GET"],
  ["readBytes", "GET"],
]);

/**
 * Functions turning a string into the `Uri` a request is sent to.
 */
const parsers = new Set(["dart:core#Uri.parse", "dart:core#Uri.tryParse"]);

/**
 * Most addresses one request may produce; more choices are not worth listing.
 */
const choiceLimit = 16;

/**
 * Values the parameters of a function take at one call, with the scope of that call.
 */
interface Scope {
  /**
   * The call supplying the parameters.
   */
  call: DartCall;
  /**
   * The scope of the function making that call.
   */
  outer?: Scope;
}

/**
 * A function whose requests go to URLs only data supplies, and the system that serves them.
 */
interface RuntimeDestination {
  /**
   * Declaration ID prefix of the function, such as `package:app/images.dart#ImageLoader`.
   */
  declaration: string;
  /**
   * Name of the system that serves the URLs.
   */
  label: string;
}

/**
 * Read `{ "destinations": [{ "declaration": "...", "label": "..." }] }` from the rule options.
 */
function runtimeDestinations(options: unknown): RuntimeDestination[] {
  if (!options || typeof options !== "object" || !("destinations" in options)) return [];
  const destinations = options.destinations;
  if (!Array.isArray(destinations)) return [];
  return destinations.flatMap((item) =>
    item &&
    typeof item === "object" &&
    typeof item.declaration === "string" &&
    typeof item.label === "string"
      ? [{ declaration: item.declaration, label: item.label }]
      : [],
  );
}

/**
 * Requests made through `package:http` become HTTP requests. The URL is read from a literal, a
 * string interpolation, or `Uri.parse` of one, also inside a source helper that builds the `Uri`
 * from its parameters; parameters take the values the helper's callers pass, and other parts of an
 * interpolation are unknown segments. An address whose origin is unknown starts with `{origin}`.
 * `{ "destinations": [{ "declaration", "label" }] }` names the system behind a function whose URLs
 * only data supplies: when nothing of such a request's path is known, it reaches that system.
 */
export function dartHttpRules(context: DartContext, options?: unknown): DartRule {
  const destinations = runtimeDestinations(options);

  // Calls inside each declaration that owns them, closures included.
  const inside = new Map<string, DartCall[]>();
  for (const call of context.calls) {
    let owner = context.declarations.get(call.from);
    while (owner?.kind === "closure" && owner.parent)
      owner = context.declarations.get(owner.parent);
    if (owner) inside.set(owner.id, [...(inside.get(owner.id) ?? []), call]);
  }

  /**
   * The argument a call passes to a parameter.
   */
  const argumentFor = (call: DartCall, parameter: string) =>
    call.arguments?.find((argument) => argument.name === parameter);

  /**
   * The strings an argument may be, with unknown parts as `{param}`.
   */
  const strings = (
    argument: DartArgument,
    call: DartCall,
    scope: Scope | undefined,
    depth: number,
  ): string[] => {
    if (typeof argument.value === "string") return [argument.value];
    if (argument.parameter) return parameter(argument.parameter, scope, depth);
    if (argument.template) {
      let choices = [""];
      for (const part of argument.template) {
        const values =
          "text" in part
            ? [part.text]
            : "parameter" in part
              ? parameter(part.parameter, scope, depth)
              : ["{param}"];
        choices = choices
          .flatMap((prefix) =>
            (values.length ? values : ["{param}"]).map((value) => prefix + value),
          )
          .slice(0, choiceLimit);
      }
      return choices;
    }
    const nested = context.argumentCall(call, argument);
    return nested ? uris(nested, scope, depth) : [];
  };

  /**
   * The strings a parameter of the current function takes at its calls.
   */
  const parameter = (name: string, scope: Scope | undefined, depth: number): string[] => {
    const supplied = scope && argumentFor(scope.call, name);
    return supplied ? strings(supplied, scope.call, scope.outer, depth) : ["{param}"];
  };

  /**
   * The addresses the `Uri` a call returns may have.
   */
  const uris = (call: DartCall, scope: Scope | undefined, depth: number): string[] => {
    if (parsers.has(call.target)) {
      const text = call.arguments?.[0];
      return text ? strings(text, call, scope, depth) : [];
    }
    // A source helper builds the Uri from its parameters.
    if (depth > 4 || !context.declarations.has(call.target)) return [];
    return (inside.get(call.target) ?? [])
      .filter(
        (item) =>
          parsers.has(item.target) ||
          (context.declarations.has(item.target) && item.type?.display === "Uri"),
      )
      .flatMap((item) => uris(item, { call, outer: scope }, depth + 1));
  };

  return {
    id: "dart-http",

    /**
     * Turn a request call into an HTTP request for each address its URL may have.
     */
    call(call, owner) {
      if (!call.library?.startsWith("package:http/")) return;
      const method = methods.get(call.name);
      if (!method) return;
      const url = argumentFor(call, "url") ?? call.arguments?.[0];
      const found = url ? strings(url, call, undefined, 0) : [];
      const at = context.location(call);
      // A configured function fetches URLs that only data supplies, such as images a response names.
      const destination = destinations.find((item) => call.from.startsWith(item.declaration));
      if (destination && found.every(unknownPath)) {
        const target = context.addNode("external", destination.label, at, {
          id: `external:dart-http:${destination.label}`,
          runtime: "external",
          layer: "external",
          properties: { sourceRole: "reference", implementationCaptured: false },
        });
        context.addEdge(owner, target, at, method, "inferred", "dart-http-runtime-destination");
        return true;
      }
      for (const address of new Set(found.length ? found : ["{param}"]))
        context.fragment.requests.push({
          from: owner.id,
          protocol: "http",
          method,
          address: address.replace(/^(?:\{param\})+(?=\/)/, "{origin}"),
          serviceId: owner.serviceId,
          evidence: "dart-http",
          ...at,
        });
      return true;
    },
  };
}

/**
 * Whether nothing of an address is known but its placeholders and separators.
 */
function unknownPath(address: string): boolean {
  return address.replace(/\{[^}]*\}/g, "").replaceAll("/", "") === "";
}
