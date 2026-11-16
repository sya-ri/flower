/**
 * Language adapters exchange source evidence through this versioned format.
 * Paths are relative to the analyzed root; layout and AST objects stay outside it.
 */
export interface Snapshot {
  schemaVersion: 1;
  project: string;
  projects: Project[];
  services: Service[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  diagnostics: Diagnostic[];
  unresolved: UnresolvedReference[];
  coverage: { files: number; analyzed: number; languages: Record<string, number> };
  sources?: Record<string, string>;
}

/** Source ownership and deployment ownership are intentionally separate. */
export interface Project {
  id: string;
  name: string;
  root: string;
  runtime?: string;
  layer?: Layer;
}

/** Protocol-specific addresses and dependency bindings identify deployed units. */
export interface Service {
  id: string;
  name: string;
  projectId: string;
  root: string;
  addresses: Record<string, string[]>;
  bindings: string[];
}

/** Execution contexts are evidence about placement, not recommendations. */
export type Runtime = string;

/** Placement works for native clients, local plugins, servers and external systems. */
export type Layer = "client" | "service" | "data" | "external" | "local" | "unknown";

/** Every source-derived node can be revisited without embedding source code. */
export type NodeKind = "screen" | "entrypoint" | "api" | "function" | "store" | "external";

/** A one-based source span; calls and definitions keep independent spans. */
export interface SourceLocation {
  file: string;
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
}

/** Counts describe syntax only. A transformation is not automatically misplaced. */
export interface SymbolMetrics {
  lines: number;
  branches: number;
  dataTransforms: number;
}

/** Endpoints preserve HTTP identity across language and framework boundaries. */
export interface Endpoint {
  protocol: string;
  method: string;
  path: string;
}

/** Named implementation units and boundary resources share a traversable graph. */
export interface GraphNode extends SourceLocation {
  id: string;
  projectId: string;
  serviceId: string;
  kind: NodeKind;
  label: string;
  language: string;
  runtime: Runtime;
  layer: Layer;
  endpoint?: Endpoint;
  metrics?: SymbolMetrics;
  properties?: Record<string, string | number | boolean>;
}

/** Confidence and extraction rule accompany every static relationship. */
export interface GraphEdge extends SourceLocation {
  id: string;
  from: string;
  to: string;
  kind: string;
  confidence: "resolved" | "inferred";
  evidence: string;
}

/** Unresolved calls remain observable rather than becoming invented edges. */
export interface UnresolvedReference extends SourceLocation {
  from: string;
  expression: string;
  reason: string;
}

/** Coverage and parse limitations are included in machine-readable output. */
export interface Diagnostic {
  code: string;
  message: string;
  file?: string;
  line?: number;
}

/** Aggregated view edges still identify the original call-site evidence. */
export interface DisplayEdge {
  id: string;
  from: string;
  to: string;
  edgeIds: string[];
  inferred: boolean;
}

/** Stable IDs use source identity, never an absolute machine-specific path. */
export function nodeId(kind: NodeKind, file: string, line: number, name: string): string {
  return `${kind}:${file}:${line}:${name}`;
}

/** Call sites on the same line may still represent different targets or effects. */
export function edgeId(edge: Omit<GraphEdge, "id">): string {
  return `${edge.from}>${edge.to}:${edge.file}:${edge.line}:${edge.column ?? 0}:${edge.kind}`;
}

/** Validate saved analysis before graph traversal or HTML rendering. */
export function parseSnapshot(value: unknown): Snapshot {
  const record = (item: unknown): item is Record<string, unknown> =>
    typeof item === "object" && item !== null && !Array.isArray(item);
  const text = (item: unknown): item is string => typeof item === "string";
  const natural = (item: unknown): item is number =>
    Number.isSafeInteger(item) && (item as number) >= 0;
  const span = (item: Record<string, unknown>) =>
    text(item.file) &&
    !item.file.startsWith("/") &&
    !/^[A-Za-z]:|(?:^|\/)\.\.(?:\/|$)|\\/.test(item.file) &&
    natural(item.line) &&
    item.line > 0 &&
    (item.column === undefined || (natural(item.column) && item.column > 0)) &&
    (item.endColumn === undefined || (natural(item.endColumn) && item.endColumn > 0)) &&
    (item.endLine === undefined || (natural(item.endLine) && item.endLine >= item.line));
  if (!record(value) || value.schemaVersion !== 1 || !text(value.project))
    throw new Error("Unsupported FLOWer snapshot (schemaVersion must be 1)");
  for (const key of ["projects", "services", "nodes", "edges", "diagnostics", "unresolved"])
    if (!Array.isArray(value[key])) throw new Error(`Invalid snapshot: ${key}`);
  const projects = value.projects as unknown[];
  if (!projects.every((item) => record(item) && [item.id, item.name, item.root].every(text)))
    throw new Error("Invalid projects");
  const projectIds = new Set(projects.map((item) => (item as Project).id));
  const services = value.services as unknown[];
  if (
    !services.every(
      (item) =>
        record(item) &&
        [item.id, item.name, item.root, item.projectId].every(text) &&
        projectIds.has(item.projectId as string) &&
        record(item.addresses) &&
        Object.values(item.addresses).every(
          (addresses) => Array.isArray(addresses) && addresses.every(text),
        ) &&
        Array.isArray(item.bindings) &&
        item.bindings.every(text),
    )
  )
    throw new Error("Invalid services");
  const serviceIds = new Set(services.map((item) => (item as Service).id));
  const nodes = value.nodes as unknown[];
  if (
    !nodes.every(
      (item) =>
        record(item) &&
        span(item) &&
        [item.id, item.label, item.language, item.runtime].every(text) &&
        projectIds.has(item.projectId as string) &&
        serviceIds.has(item.serviceId as string) &&
        ["screen", "entrypoint", "api", "function", "store", "external"].includes(
          item.kind as string,
        ) &&
        ["client", "service", "data", "external", "local", "unknown"].includes(
          item.layer as string,
        ) &&
        (item.endpoint === undefined ||
          (record(item.endpoint) &&
            text(item.endpoint.protocol) &&
            text(item.endpoint.method) &&
            text(item.endpoint.path))) &&
        (item.metrics === undefined ||
          (record(item.metrics) &&
            [item.metrics.lines, item.metrics.branches, item.metrics.dataTransforms].every(
              natural,
            ))) &&
        (item.properties === undefined ||
          (record(item.properties) &&
            Object.values(item.properties).every((property) =>
              ["string", "number", "boolean"].includes(typeof property),
            ))),
    )
  )
    throw new Error("Invalid nodes");
  const ids = new Set(nodes.map((item) => (item as GraphNode).id));
  if (
    ids.size !== nodes.length ||
    projectIds.size !== projects.length ||
    serviceIds.size !== services.length
  )
    throw new Error("Duplicate graph identity");
  const edges = value.edges as unknown[];
  if (
    !edges.every(
      (item) =>
        record(item) &&
        span(item) &&
        text(item.id) &&
        ids.has(item.from as string) &&
        ids.has(item.to as string) &&
        text(item.kind) &&
        ["resolved", "inferred"].includes(item.confidence as string) &&
        text(item.evidence),
    )
  )
    throw new Error("Invalid edges");
  if (new Set(edges.map((item) => (item as GraphEdge).id)).size !== edges.length)
    throw new Error("Duplicate edge identity");
  if (
    !record(value.coverage) ||
    !natural(value.coverage.files) ||
    !natural(value.coverage.analyzed) ||
    !record(value.coverage.languages) ||
    !Object.values(value.coverage.languages).every(natural)
  )
    throw new Error("Invalid coverage");
  if (
    !(value.diagnostics as unknown[]).every(
      (item) =>
        record(item) &&
        text(item.code) &&
        text(item.message) &&
        (item.file === undefined || text(item.file)) &&
        (item.line === undefined || natural(item.line)),
    )
  )
    throw new Error("Invalid diagnostics");
  if (
    !(value.unresolved as unknown[]).every(
      (item) =>
        record(item) &&
        span(item) &&
        ids.has(item.from as string) &&
        text(item.expression) &&
        text(item.reason),
    )
  )
    throw new Error("Invalid unresolved references");
  if (
    value.sources !== undefined &&
    (!record(value.sources) || !Object.values(value.sources).every(text))
  )
    throw new Error("Invalid sources");
  return value as unknown as Snapshot;
}
