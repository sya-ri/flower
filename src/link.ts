import { edgeId, type GraphNode, type Snapshot } from "./model.ts";
import type { BoundaryRequest } from "./analysis-types.ts";
import { isMissingApiDefinition } from "./graph.ts";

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
     * Additional evidence supplied by a successful protocol mapping.
     */
    evidence?: string;

    /**
     * Candidate targets do not establish a destination and leave the original gap visible.
     */
    confidence?: "candidate";

    /**
     * Justification for treating a failed match as an application destination.
     */
    applicationEvidence?: string;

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
    const candidates = new Set(resolution.confidence === "candidate" ? targets : []);
    const handoff = request.relation === "handoff";
    if (handoff && (!targets.length || candidates.size)) continue;
    if (
      request.candidateTargetIds &&
      targets.some((id) => !request.candidateTargetIds!.includes(id))
    )
      throw new Error("Resolver returned a target outside the analyzer's destination scope");
    if (!targets.length || candidates.size) {
      const source = byId.get(request.from);
      if (!source) throw new Error(`Request source is missing: ${request.from}`);
      const logical =
        request.logicalOperation &&
        snapshot.services.find((service) => service.id === request.targetServiceId);
      const address = logical
        ? `${logical.name}:${request.logicalOperation}`
        : publicAddress(request.address);
      const kind = resolution.external ? "external" : "boundary";
      const runtime =
        !resolution.external && !resolution.applicationEvidence
          ? request.runtimeDestinationEvidence
          : undefined;
      const reason = resolution.reason ?? "unresolved-request";
      const missingApiDefinition =
        !resolution.external &&
        isMissingApiDefinition({ reason, applicationEvidence: resolution.applicationEvidence });
      const id = `${kind}:${request.protocol}:${request.method}:${address}:${logical ? logical.id : request.serviceId}${runtime ? ":runtime" : ""}`;
      const previous = byId.get(id);
      if (!previous) {
        const node: GraphNode = {
          id,
          projectId: logical ? logical.projectId : source.projectId,
          serviceId: logical ? logical.id : source.serviceId,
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
            ...(runtime ? { runtimeDestination: true } : {}),
            ...(logical
              ? { requestAddressKnown: false, logicalOperation: request.logicalOperation! }
              : {}),
            ...(missingApiDefinition ? { missingApiDefinition: true } : {}),
            sourceRole: "reference",
          },
        };
        snapshot.nodes.push(node);
        byId.set(id, node);
      } else if (previous.properties && !missingApiDefinition) {
        // A shared placeholder may only advertise evidence held by every use of that destination.
        delete previous.properties.missingApiDefinition;
      }
      targets = [...targets, id];
      const occurrence = {
        from: request.from,
        file: request.file,
        line: request.line,
        column: request.column,
        endLine: request.endLine,
        endColumn: request.endColumn,
      };
      if (runtime) {
        (snapshot.callBoundaries ??= []).push({
          ...occurrence,
          kind: "runtime-destination",
          target: `${request.protocol}:${request.method} ${address}`,
          evidence: runtime,
        });
      } else if (!resolution.external)
        snapshot.unresolved.push({
          ...occurrence,
          expression: `${request.protocol}:${request.method} ${address}`,
          reason,
          ...(resolution.applicationEvidence
            ? { applicationEvidence: resolution.applicationEvidence }
            : {}),
        });
    }
    for (const target of targets) {
      if (!byId.has(target)) throw new Error(`Resolver returned an unknown node: ${target}`);
      const edge = {
        from: request.from,
        to: target,
        kind: request.protocol,
        protocol: request.protocol,
        ...(handoff ? { relation: "handoff" as const } : {}),
        confidence: candidates.has(target) ? ("candidate" as const) : ("inferred" as const),
        evidence: [request.evidence, resolution.evidence].filter(Boolean).join(" · "),
        invocation: request.invocation,
        ...(request.supplied ? { supplied: request.supplied } : {}),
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
