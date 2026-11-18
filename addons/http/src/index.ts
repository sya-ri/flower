import type { RequestResolver } from "flower-code-analysis";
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
        return /^:|^\{[^}]+\}$|^\$/.test(decoded) ? ":param" : decoded;
      })
      .join("/") || "/"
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
 * Static HTTP patterns remain inferred; configured origins disambiguate services.
 */
export function createHttpResolver(
  externalOrigins: string[] = [],
  applicationPaths: string[] = [],
  rewrites: readonly HttpRewrite[] = [],
): RequestResolver {
  const external = new Set(externalOrigins.map((origin) => new URL(origin).origin));
  const gateway = rewrites.map(compileRewrite);
  const scopes = applicationPaths.map((path) => {
    if (!path.startsWith("/") || path.startsWith("//") || /[?#]/.test(path))
      throw new Error(`Invalid application path prefix: ${path}`);
    return path.replace(/\/$/, "") || "/";
  });
  return {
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
        const match = rule.apply(paths[0], origin);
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
        return { targets: [], reason: "dynamic-address" };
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
              (!unknownMethod && registeredMethod === method)
            );
          });
      const patterns = paths.map(routePattern);
      const matches = routes.filter(
        (node) =>
          patterns.includes(routePattern(node.endpoint!.path)) ||
          (!!translated && paths.some((path) => fitsRouteParameters(path, node.endpoint!.path))),
      );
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
}

/**
 * Default resolution preserves uncertainty for origins absent from deployment configuration.
 */
export const httpResolver = createHttpResolver();
