import { edgeId, type GraphNode, type Snapshot } from "./model.ts";
import type { BoundaryRequest } from "./analysis-types.ts";

/**
 * Resolvers translate a protocol address into evidence-backed graph targets.
 */
export interface RequestResolver {
  /**
   * Protocol used to match a boundary request to a destination implementation.
   */
  protocol: string;

  /**
   * Choose supported destinations and retain a reason when static evidence is insufficient.
   */
  resolve(
    request: BoundaryRequest,
    snapshot: Snapshot,
  ): {
    /**
     * Justified destination node IDs; empty when no matching implementation is known.
     */
    targets: string[];

    /**
     * Explanation for retaining a call or destination as unresolved.
     */
    reason?: string;

    /**
     * Explicit protocol evidence that the destination is external to the analyzed system.
     */
    external?: boolean;
  };
}

/**
 * Strip secrets from resource labels even when source code contains literal credentials.
 */
function publicAddress(address: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) {
    try {
      const url = new URL(address);
      return `${url.origin}${url.pathname}`;
    } catch {
      /* A dynamic address is still useful as an unresolved reference. */
    }
  }
  return address.split(/[?#]/)[0].slice(0, 300);
}

/**
 * Unknown protocols and ambiguous endpoints remain inspectable boundary nodes.
 */
export function linkRequests(
  snapshot: Snapshot,
  requests: BoundaryRequest[],
  resolvers: RequestResolver[] = [],
): void {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  for (const request of requests) {
    const resolver = resolvers.find((item) => item.protocol === request.protocol);
    const resolution: ReturnType<RequestResolver["resolve"]> = resolver?.resolve(
      request,
      snapshot,
    ) ?? {
      targets: [],
      reason: `unsupported-protocol:${request.protocol}`,
    };
    let targets = resolution.targets;
    if (
      request.candidateTargetIds &&
      targets.some((id) => !request.candidateTargetIds!.includes(id))
    )
      throw new Error("Resolver returned a target outside the analyzer's destination scope");
    if (!targets.length) {
      const source = byId.get(request.from);
      if (!source) throw new Error(`Request source is missing: ${request.from}`);
      const address = publicAddress(request.address);
      const kind = resolution.external ? "external" : "boundary";
      const id = `${kind}:${request.protocol}:${request.method}:${address}:${request.serviceId}`;
      if (!byId.has(id)) {
        const node: GraphNode = {
          id,
          projectId: source.projectId,
          serviceId: source.serviceId,
          kind,
          label: `${request.method} ${address}`.trim(),
          file: request.file,
          line: request.line,
          runtime: request.protocol,
          layer: resolution.external ? "external" : "unknown",
          language: source.language,
          properties: {
            protocol: request.protocol,
            address,
            resolution: resolution.reason ?? "unresolved",
            sourceRole: "reference",
          },
        };
        snapshot.nodes.push(node);
        byId.set(id, node);
      }
      targets = [id];
      if (!resolution.external)
        snapshot.unresolved.push({
          from: request.from,
          file: request.file,
          line: request.line,
          expression: `${request.protocol}:${request.method} ${address}`,
          reason: resolution.reason ?? "unresolved-request",
        });
    }
    for (const target of targets) {
      if (!byId.has(target)) throw new Error(`Resolver returned an unknown node: ${target}`);
      const edge = {
        from: request.from,
        to: target,
        kind: request.protocol,
        protocol: request.protocol,
        confidence: "inferred" as const,
        evidence: request.evidence,
        invocation: request.invocation,
        file: request.file,
        line: request.line,
        column: request.column,
        endLine: request.endLine,
        endColumn: request.endColumn,
      };
      snapshot.edges.push({ id: edgeId(edge), ...edge });
    }
  }
}
