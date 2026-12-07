import type {
  EvidenceArgument,
  EvidenceCall,
  EvidenceDeclaration,
  KotlinContext,
  KotlinRule,
} from "@flower-code-analysis/kotlin";
import type { OpaqueInputs, ProtocolInput, SuppliedInputs } from "flower-code-analysis";

/**
 * Request functions of the Ktor client, by qualified name.
 */
const request = "io.ktor.client.request";

/**
 * HTTP methods Ktor client request functions send.
 */
const verbs = new Map(
  ["get", "post", "put", "delete", "patch", "head", "options"].flatMap((verb) => {
    const method = verb.toUpperCase();
    const prepared = `prepare${verb[0].toUpperCase()}${verb.slice(1)}`;
    return [
      [`${request}.${verb}`, method],
      [`${request}.${prepared}`, method],
    ];
  }),
);

/**
 * Functions whose method the request builder sets.
 */
const generic = new Set([`${request}.request`, `${request}.prepareRequest`]);

/**
 * Request builder functions that supply an input, by qualified name, with the input's carrier.
 */
const builderInputs = new Map([
  [`${request}.parameter`, "query"],
  [`${request}.header`, "header"],
]);

/**
 * How deep body members are followed into the classes of their properties.
 */
const bodyDepth = 5;

/**
 * Collections whose elements a serialized body member holds.
 */
const collections =
  /^kotlin\.collections\.(?:List|MutableList|Set|MutableSet|Collection|Iterable)<(.+)>$/;

/**
 * Most addresses one request may produce; more choices are not worth listing.
 */
const choiceLimit = 16;

/**
 * How many callers to follow when a URL comes from a parameter.
 */
const depthLimit = 4;

/**
 * The call that entered a function, with the scope of the function making that call.
 */
interface Scope {
  /**
   * The call supplying the parameters.
   */
  call: EvidenceCall;
  /**
   * The scope of the function making that call.
   */
  outer?: Scope;
}

/**
 * What one request call sends.
 */
interface Sent {
  /**
   * HTTP method, or `UNKNOWN` when the builder does not set a constant one.
   */
  method: string;
  /**
   * Addresses the URL may have.
   */
  addresses: string[];
  /**
   * Operation of a client contract the request was sent for, when it went through code whose
   * source is not captured.
   */
  operation?: string;
  /**
   * Query parameters and body members the request builder supplies.
   */
  supplied: SuppliedInputs;
}

/**
 * A function whose requests go to URLs only data supplies, and the system that serves them.
 */
interface RuntimeDestination {
  /**
   * Declaration ID prefix of the function or class, such as `com.example.ImageProbe`.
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
 * Whether a declaration ID is the configured declaration or a member, overload, or lambda of it.
 */
function declaredIn(id: string, declaration: string): boolean {
  return (
    id.startsWith(declaration) &&
    (id.length === declaration.length || /^[.($]/.test(id.slice(declaration.length)))
  );
}

/**
 * Requests sent with the Ktor client become HTTP requests. The URL is read from the `urlString`
 * argument or from `url(...)` in the request builder: a constant, a string template, or a
 * parameter of the enclosing function whose callers pass one. Template parts that are not known
 * become `{param}` segments, and an address whose origin is unknown starts with `{origin}`. A call
 * into code whose source is not captured, such as a generated API client compiled with the
 * project, sends the requests made inside it, with the arguments of that call; the function called
 * names the operation, as API client generators name functions after the contract's operations.
 * `{ "destinations": [{ "declaration", "label" }] }` names the system behind a function or class
 * whose URLs only data supplies: when nothing of such a request's path is known, it reaches that
 * system.
 */
export function ktorClientRules(c: KotlinContext, options?: unknown): KotlinRule {
  const destinations = runtimeDestinations(options);

  // Calls by the declaration they resolve to, for following parameters to their callers.
  const callers = new Map<string, EvidenceCall[]>();
  for (const call of c.calls) callers.set(call.target, [...(callers.get(call.target) ?? []), call]);

  /**
   * The named function a call belongs to, looking through lambdas.
   */
  const enclosing = (call: EvidenceCall): EvidenceDeclaration | undefined => {
    let current = c.declarations.get(call.from);
    while (current?.kind === "lambda" && current.parent)
      current = c.declarations.get(current.parent);
    return current;
  };

  // Calls inside each named function, lambdas included.
  const within = new Map<string, EvidenceCall[]>();
  for (const call of c.calls) {
    const owner = enclosing(call);
    if (owner) within.set(owner.id, [...(within.get(owner.id) ?? []), call]);
  }

  /**
   * The strings a parameter of the function containing a call takes: from the call that entered
   * the function when it is known, otherwise at every call of that function.
   */
  const parameter = (
    name: string,
    call: EvidenceCall,
    scope: Scope | undefined,
    depth: number,
  ): string[] => {
    const owner = enclosing(call);
    if (!owner || depth >= depthLimit) return ["{param}"];
    const entries =
      scope && scope.call.target === owner.id
        ? [{ caller: scope.call, outer: scope.outer }]
        : (callers.get(owner.id) ?? []).map((caller) => ({ caller, outer: undefined }));
    const supplied = entries.flatMap(({ caller, outer }) => {
      const argument = caller.arguments?.find((item) => item.name === name);
      return argument ? strings(argument, caller, outer, depth + 1) : [];
    });
    return supplied.length ? supplied : ["{param}"];
  };

  /**
   * The strings an argument may be, with unknown parts as `{param}`.
   */
  const strings = (
    argument: EvidenceArgument,
    call: EvidenceCall,
    scope: Scope | undefined,
    depth: number,
  ): string[] => {
    if (typeof argument.value === "string") return [argument.value];
    if (argument.parameter) return parameter(argument.parameter, call, scope, depth);
    if (!argument.template) return [];
    let choices = [""];
    for (const part of argument.template) {
      const values =
        "text" in part
          ? [part.text]
          : "parameter" in part
            ? parameter(part.parameter, call, scope, depth)
            : ["{param}"];
      choices = choices
        .flatMap((prefix) => values.map((value) => prefix + value))
        .slice(0, choiceLimit);
    }
    return choices;
  };

  /**
   * The URL argument of a call, by parameter name or as its first string argument.
   */
  const urlArgument = (call: EvidenceCall) =>
    call.arguments?.find((argument) => argument.name === "urlString") ??
    call.arguments?.find(
      (argument) => argument.kind === "Regular" && argument.type === "kotlin.String",
    );

  /**
   * Calls made inside the lambdas a call passes, nested lambdas included.
   */
  const inside = (call: EvidenceCall): EvidenceCall[] => {
    const lambdas = new Set(c.lambdas(call).map((lambda) => lambda.id));
    if (!lambdas.size) return [];
    return c.calls.filter((item) => {
      let current = c.declarations.get(item.from);
      while (current) {
        if (lambdas.has(current.id)) return true;
        if (current.kind !== "lambda" || !current.parent) return false;
        current = c.declarations.get(current.parent);
      }
      return false;
    });
  };

  /**
   * The method a request builder sets from an `HttpMethod` constant.
   */
  const builderMethod = (calls: EvidenceCall[]): string | undefined => {
    for (const item of calls) {
      if (item.kind !== "set" || !item.name.endsWith(".method")) continue;
      for (const reference of item.arguments?.flatMap((argument) => argument.references ?? []) ??
        []) {
        const match = /\.HttpMethod\.(?:Companion\.)?(\w+)$/.exec(reference);
        if (match) return match[1].toUpperCase();
      }
    }
    return undefined;
  };

  // Source subtypes of each class, for the variants a sealed type sends.
  const subtypes = new Map<string, string[]>();
  for (const type of c.classes.values())
    for (const supertype of type.supertypes ?? [])
      subtypes.set(supertype, [...(subtypes.get(supertype) ?? []), type.id]);

  /**
   * The members a serializable class sends as a body, under their serial names, following
   * properties whose classes are serializable too. A sealed type sends the members of any of its
   * serializable subtypes. A member whose class has no generated serializer, such as a JSON
   * element, has members that are not known.
   */
  const members = (
    type: string,
    prefix: string,
    depth: number,
    seen: Set<string>,
    supplied: SuppliedInputs,
  ): boolean => {
    if (depth > bodyDepth || seen.has(type)) return false;
    if (!c.classes.has(`${type}.$serializer`)) {
      let sent = false;
      for (const variant of subtypes.get(type) ?? [])
        sent = members(variant, prefix, depth + 1, new Set([...seen, type]), supplied) || sent;
      return sent;
    }
    for (const property of c.classes.get(type)?.properties ?? []) {
      const serial = property.annotations?.find(
        (annotation) => annotation.type === "kotlinx.serialization.SerialName",
      )?.arguments.value;
      if (
        property.annotations?.some(
          (annotation) => annotation.type === "kotlinx.serialization.Transient",
        )
      )
        continue;
      const name = `${prefix}${typeof serial === "string" ? serial : property.name}`;
      supplied.inputs.push({ location: "body", name });
      const declared = (property.type ?? "").replace(/\?$/, "");
      const element = collections.exec(declared)?.[1].replace(/\?$/, "") ?? declared;
      if (/^(?:kotlin|java)\./.test(element) && !element.startsWith("kotlinx.serialization.json"))
        continue;
      if (!members(element, `${name}.`, depth + 1, new Set([...seen, type]), supplied))
        supplied.opaque.push({ location: "body", name });
    }
    return true;
  };

  /**
   * The query parameters, headers, and body members a request builder supplies. Other headers stay
   * unknown: client plugins and default requests configured elsewhere add them to every request. A
   * builder handed in from elsewhere leaves every carrier unknown.
   */
  const suppliedBy = (call: EvidenceCall, builder: EvidenceCall[]): SuppliedInputs => {
    const inputs: ProtocolInput[] = [];
    const opaque: OpaqueInputs[] = [{ location: "header" }];
    const supplied = { inputs, opaque };
    const passed = call.arguments?.some(
      (argument) => argument.type.startsWith("kotlin.Function") && !argument.lambda,
    );
    if (passed) {
      opaque.push({ location: "query" }, { location: "body" }, { location: "cookie" });
      return supplied;
    }
    for (const item of builder) {
      const location = builderInputs.get(item.name);
      if (location) {
        const key = item.arguments?.find((argument) => argument.name === "key");
        if (typeof key?.value === "string") inputs.push({ location, name: key.value });
        else opaque.push({ location });
      } else if (item.name === `${request}.setBody`) {
        const type = item.typeArguments?.[0];
        if (!type || !members(type, "", 0, new Set(), supplied)) opaque.push({ location: "body" });
      }
    }
    return {
      inputs: [
        ...new Map(inputs.map((input) => [`${input.location}:${input.name}`, input])).values(),
      ],
      opaque: [
        ...new Map(opaque.map((scope) => [`${scope.location}:${scope.name}`, scope])).values(),
      ],
    };
  };

  /**
   * The method and addresses a Ktor client request call sends, or nothing for other calls.
   */
  const sent = (call: EvidenceCall, scope: Scope | undefined): Sent | undefined => {
    const method = verbs.get(call.name) ?? (generic.has(call.name) ? "UNKNOWN" : undefined);
    if (!method) return undefined;
    const builder = inside(call);
    const direct = urlArgument(call);
    const found = direct
      ? strings(direct, call, scope, 0)
      : builder
          .filter((item) => item.name === `${request}.url`)
          .flatMap((item) => {
            const argument = urlArgument(item);
            return argument ? strings(argument, item, scope, 0) : [];
          });
    return {
      method: method === "UNKNOWN" ? (builderMethod(builder) ?? method) : method,
      addresses: [...new Set(found.length ? found : ["{param}"])].map(originless),
      supplied: suppliedBy(call, builder),
    };
  };

  /**
   * Requests sent inside a function whose source is not captured, such as a generated API client,
   * with its parameters taking the values of the call that entered it.
   */
  const through = (call: EvidenceCall, scope: Scope | undefined, depth: number): Sent[] => {
    const target = c.declarations.get(call.target);
    if (!target || c.captured(target.file) || depth >= depthLimit) return [];
    const entered = { call, outer: scope };
    return (within.get(target.id) ?? []).flatMap((item) => {
      const request = sent(item, entered);
      return request ? [request] : through(item, entered, depth + 1);
    });
  };

  return {
    id: "ktor-client",

    /**
     * Turn a request call, or a call into uncaptured code that sends requests, into an HTTP
     * request for each address its URL may have.
     */
    call(call, owner) {
      const direct = sent(call, undefined);
      const operation = direct ? undefined : c.declarations.get(call.target)?.name;
      const found = direct
        ? [direct]
        : through(call, undefined, 0).map((item) => ({ ...item, operation }));
      if (!found.length) return;
      const at = c.location(call);
      // A configured function fetches URLs that only data supplies, such as images a record names.
      const destination = destinations.find((item) => declaredIn(call.from, item.declaration));
      if (destination && found.every((item) => item.addresses.every(unknownPath))) {
        const target = c.addNode("external", destination.label, at, {
          id: `external:ktor-client:${destination.label}`,
          runtime: "external",
          layer: "external",
          properties: { sourceRole: "reference", implementationCaptured: false },
        });
        for (const { method } of found)
          c.addEdge(owner, target, at, method, "inferred", "ktor-client-runtime-destination");
        return true;
      }
      for (const { method, addresses, operation: named, supplied } of found)
        for (const address of addresses)
          c.fragment.requests.push({
            from: owner.id,
            protocol: "http",
            method,
            address,
            serviceId: owner.serviceId,
            evidence: "ktor-client",
            ...(named ? { logicalOperation: named } : {}),
            supplied,
            ...at,
          });
      return true;
    },
  };
}

/**
 * Mark an address whose origin is not known: a leading unknown part, or a path relative to a base
 * URL the client was configured with.
 */
function originless(address: string): string {
  const unknown = address.replace(/^(?:\{param\})+(?=\/)/, "{origin}");
  if (unknown === "{param}" || /^(?:[a-z][a-z0-9+.-]*:|\/|\{)/i.test(unknown)) return unknown;
  return `{origin}/${unknown}`;
}

/**
 * Whether nothing of an address is known but its placeholders and separators.
 */
function unknownPath(address: string): boolean {
  return address.replace(/\{[^}]*\}/g, "").replaceAll("/", "") === "";
}
