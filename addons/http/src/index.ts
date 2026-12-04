import type { GraphNode, RequestResolver } from "flower-code-analysis";
import { compileRewrite, type HttpRewrite } from "./rewrites.ts";
export type { HttpRewrite } from "./rewrites.ts";

/**
 * Parameterized route syntax is normalized only by the HTTP resolver.
 */
function routePattern(path: string): string {
  return (
    path
      .split(/[?#]/)[0]
      .replace(/\/$/, "")
      .split("/")
      .map((segment) => {
        let decoded = segment;
        try {
          decoded = decodeURIComponent(segment);
        } catch {
          /* Invalid escapes remain literal. */
        }
        // Catch-all segments match the remaining path: `+` requires a segment, `*` allows none.
        if (/^\{[^}]+\+\}$|^:[^/]+\+$/.test(decoded)) return ":rest+";
        if (/^\{[^}]+\*\}$|^:[^/]+\*$/.test(decoded)) return ":rest*";
        return /^:|^\{[^}]+\}$|^\$/.test(decoded) ? ":param" : decoded;
      })
      .join("/") || "/"
  );
}

/**
 * A catch-all route matches every request that extends its literal prefix.
 */
function catchAllMatches(requested: string, declared: string): boolean {
  const segments = declared.split("/");
  const last = segments.at(-1);
  if (last !== ":rest+" && last !== ":rest*") return false;
  const prefix = segments.slice(0, -1);
  const path = requested.split("/");
  return (
    path.length >= prefix.length + (last === ":rest+" ? 1 : 0) &&
    !path.slice(prefix.length).includes(":rest+") &&
    prefix.every((segment, index) => segment === path[index])
  );
}

/**
 * Whether a route pattern ends with a catch-all segment.
 */
function catchAll(route: string): boolean {
  return /\/:rest[+*]$/.test(routePattern(route));
}

/**
 * A route serves its own method, and a GET route also serves HEAD when its server answers HEAD
 * requests with GET routes (`httpHeadServed`).
 */
function servesMethod(node: GraphNode, method: string): boolean {
  const registered = node.endpoint!.method.toUpperCase();
  return (
    registered === method ||
    (method === "HEAD" && registered === "GET" && node.properties?.httpHeadServed === true)
  );
}

/**
 * A concrete segment can fit a captured path parameter even when exact pattern matching fails.
 */
function fitsRouteParameters(path: string, route: string): boolean {
  const requested = routePattern(path).split("/");
  const declared = routePattern(route).split("/");
  return (
    requested.length === declared.length &&
    declared.every((segment, index) => segment === requested[index] || segment === ":param")
  );
}

/**
 * Routers try a literal segment before a parameter in the same position, so among routes
 * matching one request, a route literal wherever any other is literal (and somewhere more)
 * is the one the request reaches.
 */
function mostSpecific(routes: readonly GraphNode[]): GraphNode | undefined {
  const literals = routes.map((node) =>
    routePattern(node.endpoint!.path)
      .split("/")
      .map((segment) => segment !== ":param"),
  );
  const index = literals.findIndex((own, position) =>
    literals.every(
      (other, index) =>
        index === position ||
        (other.length === own.length &&
          other.every((literal, segment) => !literal || own[segment]) &&
          own.some((literal, segment) => literal && !other[segment])),
    ),
  );
  return index < 0 ? undefined : routes[index];
}

/**
 * Registrations of one route in one file run in source order; when each but the last may
 * pass the request on (`httpRoutePassing`), every registration can handle it.
 */
function passedOn(routes: readonly GraphNode[]): GraphNode[] | undefined {
  const [first] = routes;
  const pattern = routePattern(first.endpoint!.path);
  if (
    !routes.every(
      (node) =>
        node.serviceId === first.serviceId &&
        node.file === first.file &&
        node.endpoint!.method === first.endpoint!.method &&
        routePattern(node.endpoint!.path) === pattern,
    )
  )
    return;
  const ordered = [...routes].sort((left, right) => left.line - right.line);
  return ordered.slice(0, -1).every((node) => node.properties?.httpRoutePassing === true)
    ? ordered
    : undefined;
}

/**
 * Unbounded prefixes leave a suffix that cannot by itself establish a deployment or route.
 * A requested path is also partial when one of its segments has an unknown value; route
 * templates may spell parameters the same way, so only requests are read like this.
 */
function knownSuffix(path: string, requested = false) {
  const prefix = /^(?:\{(?:param|origin|runtime-origin|dynamic)\})+(?=\/)/.exec(path);
  const segments = routePattern(prefix ? path.slice(prefix[0].length) : path)
    .split("/")
    .filter(Boolean);
  const raw = (prefix ? path.slice(prefix[0].length) : path).split("/").filter(Boolean);
  const unknown = raw.lastIndexOf("{dynamic}");
  const unknownSegment = requested && raw.some((segment) => /^\{[^}]+\}$/.test(segment));
  return {
    segments: segments.slice(unknown + 1),
    partial: !!prefix || unknown >= 0 || unknownSegment,
  };
}

/**
 * Retain every compatible suffix with at least two matching literal segments.
 */
function suffixResolution(
  request: Parameters<RequestResolver["resolve"]>[0],
  snapshot: Parameters<RequestResolver["resolve"]>[1],
  paths: string[],
  services: string[],
): ReturnType<RequestResolver["resolve"]> | undefined {
  const method = request.method.toUpperCase();
  const inbound = paths.map((path) => knownSuffix(path, true));
  const candidates = new Map<string, number>();
  for (const target of snapshot.nodes) {
    const endpoint = target.endpoint;
    if (
      endpoint?.protocol !== "http" ||
      endpoint.path === "*" ||
      (services.length && !services.includes(target.serviceId)) ||
      (request.candidateTargetIds && !request.candidateTargetIds.includes(target.id))
    )
      continue;
    const verb = endpoint.method.toUpperCase();
    if (
      method &&
      method !== "UNKNOWN" &&
      verb !== "ANY" &&
      verb !== "ALL" &&
      !servesMethod(target, method)
    )
      continue;
    const route = knownSuffix(endpoint.path);
    for (const path of inbound) {
      if (!path.partial && !route.partial && target.properties?.prefixKnown !== false) continue;
      const count = Math.min(path.segments.length, route.segments.length);
      let literals = 0;
      let compatible = true;
      for (let offset = 1; offset <= count; offset++) {
        const left = path.segments.at(-offset);
        const right = route.segments.at(-offset);
        if (left === ":param" || right === ":param") continue;
        if (left !== right) {
          compatible = false;
          break;
        }
        literals++;
      }
      if (compatible && literals >= 2)
        candidates.set(target.id, Math.max(candidates.get(target.id) ?? 0, count));
    }
  }
  if (!candidates.size) return;
  const spans = [...new Set(candidates.values())].sort((a, b) => a - b);
  return {
    targets: [...candidates.keys()],
    confidence: "candidate",
    reason: candidates.size > 1 ? "ambiguous-http-suffix" : "http-suffix-candidate",
    evidence: `HTTP suffix match (${spans.join(", ")} matching segments; ${candidates.size} candidate route(s)); unknown request segments remain.`,
  };
}

/**
 * The one operation a request's client contract names, when its method and address fit it.
 */
function operationResolution(
  request: Parameters<RequestResolver["resolve"]>[0],
  snapshot: Parameters<RequestResolver["resolve"]>[1],
): ReturnType<RequestResolver["resolve"]> | undefined {
  const name = request.logicalOperation;
  if (!name) return undefined;
  const method = request.method.toUpperCase();
  const path = request.address
    .split(/[?#]/)[0]
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "")
    .replace(/^\{(?:origin|runtime-origin)\}(?=\/)/, "");
  // Unknown parts of the request may stand for one or more segments of the declared path.
  const shape = new RegExp(
    `^${path
      .split(/(\{[^}]*\})/)
      .map((part) =>
        /^\{[^}]*\}$/.test(part) ? ".+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
  );
  const named = snapshot.nodes.filter(
    (node) =>
      node.endpoint?.protocol === "http" &&
      node.properties?.operationId === name &&
      (!request.targetServiceId || node.serviceId === request.targetServiceId) &&
      (request.candidateTargetIds === undefined || request.candidateTargetIds.includes(node.id)) &&
      servesMethod(node, method) &&
      shape.test(node.endpoint.path.replace(/\{[^}]+\}|:[^/]+/g, "_")),
  );
  if (named.length !== 1) return undefined;
  const [operation] = named;
  return {
    targets: [operation.id],
    evidence: `The client contract names operation ${name}, declared as ${operation.endpoint!.method} ${operation.endpoint!.path}; the address alone does not decide the route.`,
  };
}

/**
 * Static HTTP patterns remain inferred; configured origins disambiguate services.
 */
export function createHttpResolver(
  externalOrigins: string[] = [],
  applicationPaths: string[] = [],
  rewrites: readonly HttpRewrite[] = [],
  suffixMatch = false,
): RequestResolver {
  const external = new Set(externalOrigins.map((origin) => new URL(origin).origin));
  const gateway = rewrites.map(compileRewrite);
  const scopes = applicationPaths.map((path) => {
    if (!path.startsWith("/") || path.startsWith("//") || /[?#]/.test(path))
      throw new Error(`Invalid application path prefix: ${path}`);
    return path.replace(/\/$/, "") || "/";
  });
  const byAddress: RequestResolver = {
    protocol: "http",

    /**
     * Match static HTTP routes using deployment evidence and retain ambiguous destinations.
     */
    resolve(request, snapshot) {
      let paths = [request.address.split(/[?#]/)[0]];
      let services = request.targetServiceId ? [request.targetServiceId] : [];
      let origin: string | undefined;
      let rewriteEvidence: string | undefined;
      if (
        request.targetServiceId &&
        !snapshot.services.some((service) => service.id === request.targetServiceId)
      )
        return { targets: [], reason: "unknown-target-service" };
      if (/^https?:\/\//.test(request.address)) {
        try {
          const url = new URL(request.address);
          origin = url.origin;
          paths = [url.pathname];
        } catch {
          return { targets: [], reason: "dynamic-or-invalid-url" };
        }
      }
      const rewritten = gateway.flatMap((rule) => {
        const match = rule.apply(
          paths[0].replace(/^\{(?:origin|runtime-origin)\}(?=\/)/, ""),
          origin,
        );
        return match ? [{ ...match, service: rule.service }] : [];
      });
      const distinct = new Set(rewritten.map((item) => JSON.stringify([item.service, item.path])));
      if (distinct.size > 1) return { targets: [], reason: "ambiguous-http-rewrite" };
      const translated = rewritten[0];
      if (translated) {
        const service = snapshot.services.find((item) => item.name === translated.service);
        if (!service || (services.length && !services.includes(service.id)))
          return { targets: [], reason: "unknown-target-service" };
        paths = [translated.path];
        services = [service.id];
        rewriteEvidence = translated.evidence;
      }
      if (!translated && origin !== undefined) {
        let url: URL;
        try {
          url = new URL(request.address);
        } catch {
          return { targets: [], reason: "dynamic-or-invalid-url" };
        }
        paths = [url.pathname];
        const mappings = snapshot.services
          .flatMap((service) =>
            (service.addresses.http ?? []).map((base) => ({ service, base: new URL(base) })),
          )
          .filter(
            (mapping) =>
              (!services.length || services.includes(mapping.service.id)) &&
              mapping.base.origin === url.origin &&
              (mapping.base.pathname === "/" ||
                url.pathname === mapping.base.pathname ||
                url.pathname.startsWith(`${mapping.base.pathname.replace(/\/$/, "")}/`)),
          );
        if (!services.length)
          services = [...new Set(mappings.map((mapping) => mapping.service.id))];
        for (const mapping of mappings)
          paths.push(url.pathname.slice(mapping.base.pathname.replace(/\/$/, "").length) || "/");
        if (!services.length) {
          const resources = snapshot.nodes.filter(
            (node) =>
              node.kind === "store" &&
              node.properties?.httpOrigin === url.origin &&
              (request.candidateTargetIds === undefined ||
                request.candidateTargetIds.includes(node.id)),
          );
          if (resources.length === 1) return { targets: [resources[0].id] };
          if (resources.length > 1) return { targets: [], reason: "ambiguous-http-resource" };
          return external.has(url.origin)
            ? { targets: [], reason: "external-origin", external: true }
            : { targets: [], reason: "unmapped-origin" };
        }
      } else if (!translated && !request.address.startsWith("/"))
        return (
          (suffixMatch ? suffixResolution(request, snapshot, paths, services) : undefined) ?? {
            targets: [],
            reason: "dynamic-address",
          }
        );
      const method = request.method.toUpperCase();
      const dynamic = paths.some(
        (path) => path === "/{param}" || path === "/:param" || path.includes("{dynamic}"),
      );
      const unknownMethod = !method.trim() || method === "UNKNOWN";
      const routes = dynamic
        ? []
        : snapshot.nodes.filter((node) => {
            if (
              node.endpoint?.protocol !== "http" ||
              node.properties?.prefixKnown === false ||
              (request.candidateTargetIds !== undefined &&
                !request.candidateTargetIds.includes(node.id)) ||
              (services.length && !services.includes(node.serviceId))
            )
              return false;
            const registeredMethod = node.endpoint.method.toUpperCase();
            return (
              registeredMethod === "ALL" ||
              registeredMethod === "ANY" ||
              (!unknownMethod && servesMethod(node, method))
            );
          });
      const patterns = paths.map(routePattern);
      const found = routes.filter(
        (node) =>
          patterns.includes(routePattern(node.endpoint!.path)) ||
          patterns.some((pattern) => catchAllMatches(pattern, routePattern(node.endpoint!.path))) ||
          (!!translated && paths.some((path) => fitsRouteParameters(path, node.endpoint!.path))),
      );
      // A route registered for HEAD itself answers before a GET route that would serve it.
      const explicit = found.filter(
        (node) => method !== "HEAD" || node.endpoint!.method.toUpperCase() !== "GET",
      );
      const matched = explicit.length ? explicit : found;
      // A specific route takes precedence over a catch-all route that also matches.
      const matches = matched.some((node) => !catchAll(node.endpoint!.path))
        ? matched.filter((node) => !catchAll(node.endpoint!.path))
        : matched;
      const relative =
        request.address.startsWith("/") &&
        !request.address.startsWith("//") &&
        !request.targetServiceId;
      const configuredPath =
        relative &&
        scopes.find(
          (scope) => scope === "/" || paths[0] === scope || paths[0].startsWith(`${scope}/`),
        );
      const local = relative ? matches.filter((node) => node.serviceId === request.serviceId) : [];
      const candidates = local.length ? local : matches;
      if (candidates.length === 1)
        return { targets: [candidates[0].id], evidence: rewriteEvidence };
      if (candidates.length > 1) {
        const [first] = candidates;
        const handler = first.properties?.httpHandlerId;
        if (
          typeof handler === "string" &&
          candidates.every(
            (node) =>
              node.serviceId === first.serviceId && node.properties?.httpHandlerId === handler,
          )
        ) {
          const exact = candidates.find((node) => paths.includes(node.endpoint!.path));
          return { targets: [(exact ?? first).id], evidence: rewriteEvidence };
        }
        const specific = mostSpecific(candidates);
        if (specific)
          return {
            targets: [specific.id],
            evidence: [
              rewriteEvidence,
              `${specific.endpoint!.path} is more specific than the other matching routes.`,
            ]
              .filter(Boolean)
              .join(" "),
          };
        const passing = passedOn(candidates);
        if (passing)
          return {
            targets: passing.map((node) => node.id),
            evidence: [
              rewriteEvidence,
              "Earlier registrations of the route pass the request on to the next one.",
            ]
              .filter(Boolean)
              .join(" "),
          };
        return {
          targets: [],
          reason: `ambiguous-endpoint:${candidates.map((node) => node.id).join(",")}`,
          applicationEvidence: "The captured application registers distinct matching routes.",
        };
      }
      if (!candidates.length) {
        const dispatchers = snapshot.nodes.filter(
          (node) =>
            node.endpoint?.protocol === "http" &&
            node.endpoint.path === "*" &&
            node.properties?.httpDispatchBoundary === true &&
            (request.candidateTargetIds === undefined ||
              request.candidateTargetIds.includes(node.id)) &&
            (services.length
              ? services.includes(node.serviceId)
              : relative && node.serviceId === request.serviceId),
        );
        if (dispatchers.length === 1) return { targets: [dispatchers[0].id] };
      }
      if (suffixMatch) {
        const suffix = suffixResolution(request, snapshot, paths, services);
        if (suffix) return suffix;
      }
      if (dynamic) return { targets: [], reason: "dynamic-address" };
      if (unknownMethod) return { targets: [], reason: "dynamic-method" };
      const serviceNames = snapshot.services
        .filter((service) => services.includes(service.id))
        .map((service) => service.name)
        .join(", ");
      const scopeEvidence =
        rewriteEvidence ??
        (serviceNames
          ? request.targetServiceId
            ? `The request names the captured target service ${serviceNames}.`
            : `The request URL matches a configured application service address (${serviceNames}).`
          : configuredPath
            ? `The configured application owns the ${configuredPath} route prefix.`
            : undefined);
      if (scopeEvidence)
        for (const path of paths) {
          const possible = routes.find((node) => fitsRouteParameters(path, node.endpoint!.path));
          if (possible)
            return {
              targets: [],
              reason: "unconfirmed-route-pattern",
              applicationEvidence: `${scopeEvidence} ${method} ${path} could match ${possible.endpoint!.path} at ${possible.file}:${possible.line}.`,
            };
        }
      return {
        targets: [],
        reason: "endpoint-not-found",
        ...(scopeEvidence
          ? {
              applicationEvidence: `${scopeEvidence} No captured HTTP route matches ${method} ${[...new Set(paths)].join(" or ")}.`,
            }
          : {}),
      };
    },
  };
  return {
    protocol: "http",

    /**
     * Match by address, then by the operation the client contract names when the address does not
     * decide the route.
     */
    resolve(request, snapshot) {
      const found = byAddress.resolve(request, snapshot);
      if (found.targets.length && found.confidence !== "candidate") return found;
      return operationResolution(request, snapshot) ?? found;
    },
  };
}

/**
 * Default resolution preserves uncertainty for origins absent from deployment configuration.
 */
export const httpResolver = createHttpResolver();
