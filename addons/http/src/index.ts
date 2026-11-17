import type { RequestResolver } from "flower-code-analysis";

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
 * Static HTTP patterns remain inferred; configured origins disambiguate services.
 */
export function createHttpResolver(externalOrigins: string[] = []): RequestResolver {
  const external = new Set(externalOrigins.map((origin) => new URL(origin).origin));
  return {
    protocol: "http",

    /**
     * Match static HTTP routes using deployment evidence and retain ambiguous destinations.
     */
    resolve(request, snapshot) {
      let paths = [request.address.split(/[?#]/)[0]];
      let services = request.targetServiceId ? [request.targetServiceId] : [];
      if (/^https?:\/\//.test(request.address)) {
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
      } else if (!request.address.startsWith("/"))
        return { targets: [], reason: "dynamic-address" };
      const dynamic = paths.some((path) => path === "/{param}" || path === "/:param");
      const matches = snapshot.nodes.filter(
        (node) =>
          !dynamic &&
          node.endpoint?.protocol === "http" &&
          (request.candidateTargetIds === undefined ||
            request.candidateTargetIds.includes(node.id)) &&
          (!services.length || services.includes(node.serviceId)) &&
          [request.method.toUpperCase(), "ALL", "ANY"].includes(
            node.endpoint.method.toUpperCase(),
          ) &&
          paths.some((path) => routePattern(path) === routePattern(node.endpoint!.path)),
      );
      const relative =
        request.address.startsWith("/") &&
        !request.address.startsWith("//") &&
        !request.targetServiceId;
      const local = relative ? matches.filter((node) => node.serviceId === request.serviceId) : [];
      const candidates = local.length ? local : matches;
      if (candidates.length === 1) return { targets: [candidates[0].id] };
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
      return {
        targets: [],
        reason:
          candidates.length > 1
            ? `ambiguous-endpoint:${candidates.map((node) => node.id).join(",")}`
            : "endpoint-not-found",
      };
    },
  };
}

/**
 * Default resolution preserves uncertainty for origins absent from deployment configuration.
 */
export const httpResolver = createHttpResolver();
