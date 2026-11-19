import { extname } from "node:path";
import type { AnalysisContext, BoundaryRequest, LanguageAdapter } from "./analysis-types.ts";
import { parseSnapshot, validSuppliedInputs, type Snapshot } from "./model.ts";
import type { RequestResolver } from "./link.ts";
import { parseConfig, type ResolverConfig } from "./workspace.ts";
import { runProcess } from "./addon.ts";

/**
 * Reject non-object protocol payloads before accessing untrusted members.
 */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Preserve required string fields while rejecting malformed executable input.
 */
function field(value: Record<string, unknown>, name: string): string {
  if (typeof value[name] !== "string") throw new Error(`Invalid add-on field: ${name}`);
  return value[name];
}

/**
 * Validate source ownership and captured file contents before invoking an analyzer.
 */
function analysisContext(input: Record<string, unknown>): AnalysisContext {
  const root = field(input, "root");
  const previous = record(input.previous) ? input.previous : {};
  const snapshot = parseSnapshot({
    schemaVersion: 1,
    project: "analyzer-input",
    projects: input.projects,
    services: input.services,
    nodes: previous.nodes ?? [],
    edges: previous.edges ?? [],
    diagnostics: [],
    unresolved: [],
    coverage: { files: 0, analyzed: 0, languages: {} },
  });
  if (!Array.isArray(input.files)) throw new Error("Invalid analyzer files");
  const files = input.files.map((value) => {
    if (!record(value)) throw new Error("Invalid analyzer source file");
    const projectId = field(value, "projectId"),
      serviceId = field(value, "serviceId");
    if (
      !snapshot.projects.some((project) => project.id === projectId) ||
      !snapshot.services.some((service) => service.id === serviceId)
    )
      throw new Error("Invalid analyzer source ownership");
    return {
      path: field(value, "path"),
      absolute: field(value, "absolute"),
      text: field(value, "text"),
      projectId,
      serviceId,
    };
  });
  return {
    root,
    projects: snapshot.projects,
    services: snapshot.services,
    files,
    exclude: parseConfig({ exclude: input.exclude }).exclude,
    onProgress:
      input.progress === true ? (message) => process.stderr.write(`${message}\n`) : undefined,
    previous: { nodes: snapshot.nodes, edges: snapshot.edges },
  };
}

/**
 * Preserve only valid boundary request fields before delegating protocol resolution.
 */
function boundary(value: unknown, snapshot: Snapshot): BoundaryRequest {
  if (
    !record(value) ||
    typeof value.line !== "number" ||
    !Number.isSafeInteger(value.line) ||
    value.line < 1
  )
    throw new Error("Invalid resolver request location");
  const from = field(value, "from"),
    serviceId = field(value, "serviceId");
  if (
    !snapshot.nodes.some((node) => node.id === from) ||
    !snapshot.services.some((service) => service.id === serviceId)
  )
    throw new Error("Invalid resolver source");
  const candidates = value.candidateTargetIds;
  if (
    candidates !== undefined &&
    (!Array.isArray(candidates) ||
      !candidates.every(
        (id) => typeof id === "string" && snapshot.nodes.some((node) => node.id === id),
      ))
  )
    throw new Error("Invalid request destination scope");
  return {
    from,
    serviceId,
    protocol: field(value, "protocol"),
    method: field(value, "method"),
    address: field(value, "address"),
    evidence: field(value, "evidence"),
    file: field(value, "file"),
    line: value.line,
    ...(typeof value.runtimeDestinationEvidence === "string"
      ? { runtimeDestinationEvidence: value.runtimeDestinationEvidence }
      : {}),
    ...(candidates !== undefined ? { candidateTargetIds: candidates } : {}),
    ...(typeof value.targetServiceId === "string"
      ? { targetServiceId: value.targetServiceId }
      : {}),
    ...(typeof value.logicalOperation === "string"
      ? { logicalOperation: value.logicalOperation }
      : {}),
    ...(validSuppliedInputs(value.supplied) ? { supplied: value.supplied } : {}),
  };
}

/**
 * Read one UTF-8 protocol message without mixing diagnostic output into stdout.
 */
async function inputMessage(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!record(value) || !("protocolVersion" in value) || value.protocolVersion !== 1)
    throw new Error("Expected add-on protocolVersion 1");
  return value;
}

/**
 * Expose an analyzer as an executable; overlays retain only newly contributed identities.
 */
export async function serveAnalyzer(adapter: LanguageAdapter): Promise<void> {
  const input = await inputMessage();
  if (input.action === "discover") {
    if (typeof input.root !== "string") throw new Error("Expected a discovery root");
    const { exclude } = parseConfig({ exclude: input.exclude });
    const discovery = (await adapter.discover?.(input.root, exclude)) ?? {};
    process.stdout.write(JSON.stringify({ protocolVersion: 1, discovery }));
    return;
  }
  const context = analysisContext(input);
  const selected = {
    ...context,
    files: context.files.filter((file) =>
      adapter.extensions.includes(extname(file.path).toLowerCase()),
    ),
  };
  const analysis = await adapter.analyze(selected);
  const nodes = new Set(context.previous?.nodes.map((node) => node.id));
  const edges = new Set(context.previous?.edges.map((edge) => edge.id));
  analysis.nodeContexts = [
    ...(analysis.nodeContexts ?? []),
    ...analysis.nodes
      .filter((node) => nodes.has(node.id) && node.executionContexts?.length)
      .map((node) => ({ nodeId: node.id, contexts: node.executionContexts! })),
  ];
  analysis.nodes = analysis.nodes.filter((node) => !nodes.has(node.id));
  analysis.edges = analysis.edges.filter((edge) => !edges.has(edge.id));
  process.stdout.write(JSON.stringify({ protocolVersion: 1, analysis }));
}

/**
 * Expose a protocol resolver as one batch process rather than spawning it for every call site.
 */
export async function serveResolver(resolver: RequestResolver): Promise<void> {
  const input = await inputMessage();
  if (
    !Array.isArray(input.requests) ||
    typeof input.snapshot !== "object" ||
    input.snapshot === null
  )
    throw new Error("Invalid resolver context");
  const snapshot = parseSnapshot(input.snapshot);
  const requests = input.requests.map((request) => boundary(request, snapshot));
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 1,
      resolutions: requests.map((request) => resolver.resolve(request, snapshot)),
    }),
  );
}

/**
 * Prepare validated resolver decisions while leaving graph construction protocol-independent.
 */
export async function configuredResolvers(
  config: ResolverConfig[],
  root: string,
  snapshot: Snapshot,
  requests: BoundaryRequest[],
): Promise<RequestResolver[]> {
  const resolvers: RequestResolver[] = [];
  for (const item of config) {
    const batch = requests.filter((request) => request.protocol === item.protocol);
    if (!batch.length) continue;
    const response = await runProcess(
      item.command,
      { protocolVersion: 1, snapshot, requests: batch },
      root,
    );
    if (
      typeof response !== "object" ||
      response === null ||
      !("protocolVersion" in response) ||
      response.protocolVersion !== 1 ||
      !("resolutions" in response) ||
      !Array.isArray(response.resolutions) ||
      response.resolutions.length !== batch.length
    )
      throw new Error("Invalid resolver response");
    const decisions = new Map<BoundaryRequest, ReturnType<RequestResolver["resolve"]>>();
    for (const [index, value] of response.resolutions.entries()) {
      if (
        typeof value !== "object" ||
        value === null ||
        !Array.isArray(value.targets) ||
        !value.targets.every((target: unknown) => typeof target === "string") ||
        (value.reason !== undefined && typeof value.reason !== "string") ||
        (value.applicationEvidence !== undefined &&
          typeof value.applicationEvidence !== "string") ||
        (value.evidence !== undefined && typeof value.evidence !== "string") ||
        (value.confidence !== undefined && value.confidence !== "candidate") ||
        (value.external !== undefined && typeof value.external !== "boolean")
      )
        throw new Error("Invalid resolver decision");
      decisions.set(batch[index], value);
    }
    resolvers.push({
      protocol: item.protocol,
      /**
       * Retrieve the validated batch result for this exact source occurrence.
       */
      resolve(request) {
        return (
          decisions.get(request) ?? { targets: [], reason: "resolver-did-not-return-a-decision" }
        );
      },
    });
  }
  return resolvers;
}
