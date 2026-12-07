import { validProvenance, type SnapshotProvenance } from "./provenance-model.ts";
export type { CapturedInput, SnapshotProvenance } from "./provenance-model.ts";

/**
 * Language adapters exchange source evidence through this versioned format.
 * Paths are relative to the analyzed root; layout and AST objects stay outside it.
 */
export interface Snapshot {
  /**
   * Optional source/configuration identity for reproduction and freshness checks.
   */
  provenance?: SnapshotProvenance;
  /**
   * Snapshot format version checked before consuming saved analysis.
   */
  schemaVersion: 1;

  /**
   * Display name of the analyzed workspace.
   */
  project: string;

  /**
   * Source ownership scopes kept independent of deployed services.
   */
  projects: Project[];

  /**
   * User-defined architectural lanes; equal depths share a horizontal position.
   */
  layers?: GraphLayer[];

  /**
   * Deployment ownership and address metadata available for connection matching.
   */
  services: Service[];

  /**
   * Entry points, implementations, and resources collected across all analyzers.
   */
  nodes: GraphNode[];

  /**
   * Source-backed relationships and inferred connections in the combined graph.
   */
  edges: GraphEdge[];

  /**
   * Discovery, parsing, and coverage limitations needed to interpret results.
   */
  diagnostics: Diagnostic[];

  /**
   * Call-site evidence whose implementation or destination could not be determined.
   */
  unresolved: UnresolvedReference[];

  /**
   * Classified call sites whose implementation or runtime destination lies outside the captured graph.
   */
  callBoundaries?: CallBoundary[];

  /**
   * File-level reading coverage, independent of whether every call was resolved.
   */
  coverage: {
    /**
     * Number of discovered candidate source files before analyzer coverage is applied.
     */
    files: number;

    /**
     * Number of distinct input files successfully processed by an analyzer.
     */
    analyzed: number;

    /**
     * Analyzed file counts keyed by source-file extension.
     */
    languages: Record<string, number>;
  };

  /**
   * Analyzed source bodies included only when details were explicitly requested.
   */
  sources?: Record<string, string>;
}

/**
 * Source ownership and deployment ownership are intentionally separate.
 */
export interface Project {
  /**
   * Source-project identity referenced by nodes and deployed services.
   */
  id: string;

  /**
   * Human-readable name used to identify this source or deployment scope.
   */
  name: string;

  /**
   * Ownership scope relative to the analyzed workspace root.
   */
  root: string;

  /**
   * Execution-environment label supplied by discovery or the analyzer.
   */
  runtime?: string;

  /**
   * Architectural placement independent of the runtime's display name.
   */
  layer?: Layer;
}

/**
 * Protocol-specific addresses and dependency bindings identify deployed units.
 */
export interface Service {
  /**
   * Deployment identity used for ownership and destination filtering.
   */
  id: string;

  /**
   * Human-readable name used to identify this source or deployment scope.
   */
  name: string;

  /**
   * Source-project owner, kept separate from deployment ownership.
   */
  projectId: string;

  /**
   * Ownership scope relative to the analyzed workspace root.
   */
  root: string;

  /**
   * Known entry addresses grouped by protocol for destination matching.
   */
  addresses: Record<string, string[]>;

  /**
   * Dependency binding names that identify this service at a call site.
   */
  bindings: string[];
}

/**
 * Execution contexts are evidence about placement, not recommendations.
 */
export type Runtime = string;

/**
 * Placement works for native clients, local plugins, servers and external systems.
 */
export type Layer = string;

/**
 * Architectural placement is configured independently of languages and resource kinds.
 */
export interface GraphLayer {
  /**
   * Identifier referenced by projects, node placement rules, and graph nodes.
   */
  id: string;

  /**
   * Lane heading shown in the human-readable report.
   */
  name: string;

  /**
   * Nonnegative lane depth, increasing from left to right.
   */
  depth: number;
}

/**
 * Every source-derived node can be revisited without embedding source code.
 */
export type NodeKind = (typeof nodeKinds)[number];

/**
 * Shared graph roles distinguish unresolved destinations from confirmed external systems.
 */
export const nodeKinds = [
  "screen",
  "entrypoint",
  "api",
  "function",
  "store",
  "external",
  "boundary",
] as const;

/**
 * Whether an edge's source uses its destination or hands execution over to it.
 */
export type EdgeRelation = (typeof edgeRelations)[number];

/**
 * Relations an edge can declare; an edge without one is a dependency.
 */
export const edgeRelations = ["dependency", "handoff"] as const;

/**
 * Handoffs connect behavior that runs after the source instead of behavior the source depends on.
 */
export function handoffEdge(edge: Pick<GraphEdge, "relation">): boolean {
  return edge.relation === "handoff";
}

/**
 * A one-based source span; calls and definitions keep independent spans.
 */
export interface SourceLocation {
  /**
   * Source identity relative to the analyzed workspace root.
   */
  file: string;

  /**
   * One-based line at the start of the source occurrence.
   */
  line: number;

  /**
   * Optional one-based UTF-16 column at the start of the occurrence.
   */
  column?: number;

  /**
   * One-based line at the exclusive end of the source range.
   */
  endLine?: number;

  /**
   * Optional one-based UTF-16 column at the exclusive end of the range.
   */
  endColumn?: number;
}

/**
 * Counts describe syntax only. A transformation is not automatically misplaced.
 */
export interface SymbolMetrics {
  /**
   * Source-line span of the implementation, including its boundary lines.
   */
  lines: number;

  /**
   * Supported branching constructs, excluding nested function bodies.
   */
  branches: number;

  /**
   * Recognized collection-transformation calls without a placement verdict.
   */
  dataTransforms: number;
}

/**
 * Endpoints preserve protocol identity across independently analyzed boundaries.
 */
export interface Endpoint {
  /**
   * Protocol used to match a boundary request to a destination implementation.
   */
  protocol: string;

  /**
   * Protocol operation matched together with the destination address.
   */
  method: string;

  /**
   * Protocol-specific path used for destination matching.
   */
  path: string;

  /**
   * Inputs declared by the endpoint's contract, independently of which callers supply them.
   */
  inputs?: ProtocolInput[];
}

/**
 * A named value carried by a protocol message, such as a query parameter or a body member.
 */
export interface ProtocolInput {
  /**
   * Protocol-specific carrier, such as query, path, header, cookie, or body.
   */
  location: string;

  /**
   * Member name; nested body members join their property names with dots.
   */
  name: string;

  /**
   * Whether a declared contract requires the input; omitted for observed requests.
   */
  required?: boolean;
}

/**
 * One field a request selects below the field it requests, with the fields it selects in turn,
 * such as a GraphQL selection set with its fragments spread in place.
 */
export interface FieldSelection {
  /**
   * Field name, with any alias resolved.
   */
  field: string;

  /**
   * Type condition of the fragment selecting the field, when one does.
   */
  on?: string;

  /**
   * Fields selected below this one.
   */
  selections?: FieldSelection[];
}

/**
 * One field on the way from the value a resolver returns to what resolves a field below it.
 */
export interface FieldStep {
  /**
   * Field name.
   */
  name: string;

  /**
   * Names of the type that has the field and of its supertypes, any of which a type condition
   * may name.
   */
  types: string[];
}

/**
 * Inputs supplied at one request site, with explicit uncertainty for opaque values.
 */
export interface SuppliedInputs {
  /**
   * Input names proven by source values or their compiler types.
   */
  inputs: ProtocolInput[];

  /**
   * Scopes whose supplied member set could not be established, such as an untyped options object.
   */
  opaque: OpaqueInputs[];
}

/**
 * A carrier, or the members below one supplied member, whose names are unknown.
 */
export interface OpaqueInputs {
  /**
   * Protocol-specific carrier, such as query or body.
   */
  location: string;

  /**
   * Supplied member whose nested members are unknown; omitted when the whole carrier is unknown.
   */
  name?: string;
}

/**
 * Named implementation units and boundary resources share a traversable graph.
 */
export interface GraphNode extends SourceLocation {
  /**
   * Positive execution evidence; absent evidence means unknown, independently of visual placement.
   */
  executionContexts?: ExecutionContext[];
  /**
   * Identity shared by source definitions, relationships, and viewer selections.
   */
  id: string;

  /**
   * Source-project owner, kept separate from deployment ownership.
   */
  projectId: string;

  /**
   * Owning deployment identity used for grouping and request resolution.
   */
  serviceId: string;

  /**
   * Graph role from the shared vocabulary used by every analyzer and the viewer.
   */
  kind: NodeKind;

  /**
   * Human-readable name used in navigation, search, and graph details.
   */
  label: string;

  /**
   * Language reported by the contributing analyzer.
   */
  language: string;

  /**
   * Execution-environment label supplied by discovery or the analyzer.
   */
  runtime: Runtime;

  /**
   * Architectural placement independent of the runtime's display name.
   */
  layer: Layer;

  /**
   * Protocol identity when this node represents an addressable API.
   */
  endpoint?: Endpoint;

  /**
   * Syntactic implementation counts rather than runtime measurements.
   */
  metrics?: SymbolMetrics;

  /**
   * Analyzer-specific facts restricted to scalar JSON values.
   */
  properties?: Record<string, string | number | boolean>;
}

/**
 * Confidence and extraction rule accompany every static relationship.
 */
export interface GraphEdge extends SourceLocation {
  /**
   * Explicit source invocation permits context propagation without treating registrations as execution.
   */
  executes?: boolean;

  /**
   * Environment alternatives selected by this edge, when a framework splits implementations.
   */
  executionContexts?: string[];

  /**
   * Syntactic completion and local guards do not prove runtime success or cancellation.
   */
  invocation?: Invocation;
  /**
   * Explicit boundary protocol distinguishes remote invocation from a source reference to an endpoint.
   */
  protocol?: string;
  /**
   * Protocol inputs supplied by the request site, when an analyzer can establish them.
   */
  supplied?: SuppliedInputs;
  /**
   * Fields a request selects below the field it requests. Reachability follows the field edges of
   * what resolves the requested field only along these selections.
   */
  selection?: FieldSelection[];
  /**
   * Paths of fields from the value the source resolves to the field the target resolves, one per
   * way of reaching it. A request reaching the source follows this edge only when it selects one of
   * them; reaching the source otherwise follows it as any edge.
   */
  fieldPaths?: FieldStep[][];
  /**
   * Identity of this source occurrence and relationship kind.
   */
  id: string;

  /**
   * Source node identity for a relationship or boundary request.
   */
  from: string;

  /**
   * Destination node identity for this relationship.
   */
  to: string;

  /**
   * Relationship type supplied by the analyzer, such as call, read, write, or a protocol.
   */
  kind: string;

  /**
   * How the source relates to the destination. A dependency (the default) means the source uses
   * the destination's behavior; a handoff means execution moves on to the destination without the
   * source using its result, such as a screen opening another screen. Dependency traversals do not
   * cross handoffs.
   */
  relation?: EdgeRelation;

  /**
   * Whether evidence resolves the relationship or only suggests it.
   */
  confidence: "resolved" | "inferred" | "candidate";

  /**
   * Extraction rule explaining how the relationship or request was observed.
   */
  evidence: string;
}

/**
 * An execution environment is accompanied by portable source evidence, rather than a placement verdict.
 */
export interface ExecutionContext extends SourceLocation {
  /**
   * Extensible environment name supplied by the responsible add-on.
   */
  name: string;

  /**
   * Whether the context is explicit or follows a static source path.
   */
  confidence: "resolved" | "inferred";

  /**
   * Rule that established the context at this source occurrence.
   */
  evidence: string;
}

/**
 * A branch records only its source span and alternative, without embedding its expression.
 */
export interface InvocationCondition extends SourceLocation {
  /**
   * Branch alternative such as then, else, loop, short-circuit-&&, or after-exit for the code after
   * an earlier `if (test) return;` that runs only when the test fails.
   */
  branch: string;

  /**
   * Tested expression on one line, shortened when long; absent for guards such as catch.
   */
  expression?: string;

  /**
   * The expression was longer than the recorded text, which ends with an ellipsis.
   */
  expressionTruncated?: boolean;

  /**
   * The test always holds (true) or always fails (false), as the compiler's literal types prove,
   * so one of its branches never runs.
   */
  constant?: boolean;

  /**
   * Values the expression reads, written as in the source, such as `flags[Key.Name]` or `isEnabled`.
   */
  references?: string[];

  /**
   * Values the references hold, followed back through a few assignments, props, or the returns of
   * a predicate, such as the flag a selector reads for a prop the guard tests.
   */
  sources?: string[];
}

/**
 * Where an effect stands among the yields of its generator.
 */
export interface InvocationStep {
  /**
   * Zero-based position of the effect's `yield` among the generator's yields in source order.
   */
  yield: number;

  /**
   * Call combining several effects in that one yield, such as `all` or `race`.
   */
  combined?: string;
}

/**
 * Immediate syntax explains how a call result is handled; subsequent alias use remains unknown.
 */
export interface Invocation {
  /**
   * Immediate result handling reported by the analyzer, such as awaited, returned, or discarded.
   */
  completion: string;

  /**
   * Lexical guards inside the containing function, excluding nested callback registration conditions.
   */
  conditions: InvocationCondition[];

  /**
   * Position of the effect among its generator's yields, when a `yield` makes the call.
   */
  step?: InvocationStep;
}

/**
 * Unresolved calls remain observable rather than becoming invented edges.
 */
export interface UnresolvedReference extends SourceLocation {
  /**
   * Generic extraction may be replaced by a later add-on claiming this source occurrence.
   * Explicit framework and protocol failures remain unresolved alongside partial evidence.
   */
  fallback?: boolean;

  /**
   * Source node identity for a relationship or boundary request.
   */
  from: string;

  /**
   * Callee description retained without embedding argument bodies.
   */
  expression: string;

  /**
   * Explanation for retaining a call or destination as unresolved.
   */
  reason: string;

  /**
   * Positive evidence that the missing destination belongs to the captured application.
   */
  applicationEvidence?: string;

  /**
   * Routes sharing one unresolved registration occurrence.
   */
  affectedRoutes?: string[];
}

/**
 * Portable evidence about a call that need not create an implementation node.
 */
export interface CallBoundary extends SourceLocation {
  /**
   * Captured definition owning the call site.
   */
  from: string;

  /**
   * A known standard API or a destination selected by runtime input.
   */
  kind: "standard-api" | "runtime-destination";

  /**
   * Callee or destination label without argument bodies.
   */
  target: string;

  /**
   * Source witness explaining the classification.
   */
  evidence: string;
}

/**
 * Coverage and parse limitations are included in machine-readable output.
 */
export interface Diagnostic {
  /**
   * Stable diagnostic category for filtering analysis limitations.
   */
  code: string;

  /**
   * Human-readable detail about the analysis limitation.
   */
  message: string;

  /**
   * Source identity relative to the analyzed workspace root.
   */
  file?: string;

  /**
   * One-based line at the start of the source occurrence.
   */
  line?: number;
}

/**
 * Aggregated view edges still identify the original call-site evidence.
 */
export interface DisplayEdge {
  /**
   * Viewer identity for a relationship that may summarize several source paths.
   */
  id: string;

  /**
   * Source node identity for a relationship or boundary request.
   */
  from: string;

  /**
   * Destination node identity for this relationship.
   */
  to: string;

  /**
   * Original source edges supporting this collapsed viewer relationship.
   */
  edgeIds: string[];

  /**
   * Whether any source edge in the aggregate relies on inference.
   */
  inferred: boolean;

  /**
   * Whether the relationship hands execution over to the destination instead of depending on it.
   */
  handoff?: boolean;
}

/**
 * Stable IDs use source identity, never an absolute machine-specific path.
 */
export function nodeId(kind: NodeKind, file: string, line: number, name: string): string {
  return `${kind}:${file}:${line}:${name}`;
}

/**
 * Call sites on the same line may still represent different targets or effects.
 */
export function edgeId(edge: Omit<GraphEdge, "id">): string {
  return `${edge.from}>${edge.to}:${edge.file}:${edge.line}:${edge.column ?? 0}:${edge.kind}`;
}

/**
 * Validate named protocol inputs shared by declared endpoints and observed requests.
 */
export function validProtocolInputs(value: unknown): value is ProtocolInput[] {
  return (
    Array.isArray(value) &&
    value.every(
      (input) =>
        typeof input === "object" &&
        input !== null &&
        typeof input.location === "string" &&
        input.location.length > 0 &&
        typeof input.name === "string" &&
        input.name.length > 0 &&
        (input.required === undefined || typeof input.required === "boolean"),
    )
  );
}

/**
 * Validate the inputs supplied at a request site, including carriers left opaque.
 */
export function validSuppliedInputs(value: unknown): value is SuppliedInputs {
  return (
    typeof value === "object" &&
    value !== null &&
    validProtocolInputs((value as SuppliedInputs).inputs) &&
    Array.isArray((value as SuppliedInputs).opaque) &&
    (value as SuppliedInputs).opaque.every(
      (scope) =>
        typeof scope === "object" &&
        scope !== null &&
        typeof scope.location === "string" &&
        scope.location.length > 0 &&
        (scope.name === undefined || (typeof scope.name === "string" && scope.name.length > 0)),
    )
  );
}

/**
 * Validate the fields a request selects, nested selections included.
 */
export function validFieldSelections(value: unknown): value is FieldSelection[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof item.field === "string" &&
        item.field.length > 0 &&
        (item.on === undefined || (typeof item.on === "string" && item.on.length > 0)) &&
        (item.selections === undefined || validFieldSelections(item.selections)),
    )
  );
}

/**
 * Validate the field paths of a field edge.
 */
export function validFieldPaths(value: unknown): value is FieldStep[][] {
  return (
    Array.isArray(value) &&
    value.every(
      (path) =>
        Array.isArray(path) &&
        path.length > 0 &&
        path.every(
          (step) =>
            typeof step === "object" &&
            step !== null &&
            typeof step.name === "string" &&
            step.name.length > 0 &&
            Array.isArray(step.types) &&
            step.types.every((type: unknown) => typeof type === "string"),
        ),
    )
  );
}

/**
 * Validate saved analysis before graph traversal or HTML rendering.
 */
export function parseSnapshot(value: unknown): Snapshot {
  /**
   * Guard decoded JSON objects before reading saved-analysis fields.
   */
  const record = (item: unknown): item is Record<string, unknown> =>
    typeof item === "object" && item !== null && !Array.isArray(item);

  /**
   * Accept strings, including intentionally empty captured source bodies.
   */
  const text = (item: unknown): item is string => typeof item === "string";

  /**
   * Reject fractional, negative, and unsafe counts at the snapshot boundary.
   */
  const natural = (item: unknown): item is number =>
    Number.isSafeInteger(item) && (item as number) >= 0;

  /**
   * Validate portable relative paths and one-based source coordinates.
   */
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
  if (value.provenance !== undefined && !validProvenance(value.provenance))
    throw new Error("Invalid snapshot provenance");
  for (const key of ["projects", "services", "nodes", "edges", "diagnostics", "unresolved"])
    if (!Array.isArray(value[key])) throw new Error(`Invalid snapshot: ${key}`);
  const projects = value.projects as unknown[];
  if (
    value.layers !== undefined &&
    (!Array.isArray(value.layers) ||
      !value.layers.every(
        (item) =>
          record(item) &&
          text(item.id) &&
          item.id.length > 0 &&
          text(item.name) &&
          natural(item.depth),
      ) ||
      new Set(value.layers.map((item) => item.id)).size !== value.layers.length)
  )
    throw new Error("Invalid layers");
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
        nodeKinds.includes(item.kind as NodeKind) &&
        text(item.layer) &&
        (item.executionContexts === undefined ||
          (Array.isArray(item.executionContexts) &&
            item.executionContexts.every(
              (context) =>
                record(context) &&
                span(context) &&
                text(context.name) &&
                text(context.evidence) &&
                ["resolved", "inferred"].includes(context.confidence as string),
            ))) &&
        (item.endpoint === undefined ||
          (record(item.endpoint) &&
            text(item.endpoint.protocol) &&
            text(item.endpoint.method) &&
            text(item.endpoint.path) &&
            (item.endpoint.inputs === undefined || validProtocolInputs(item.endpoint.inputs)))) &&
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
        (item.relation === undefined || edgeRelations.includes(item.relation as EdgeRelation)) &&
        ["resolved", "inferred", "candidate"].includes(item.confidence as string) &&
        text(item.evidence) &&
        (item.executes === undefined || typeof item.executes === "boolean") &&
        (item.executionContexts === undefined ||
          (Array.isArray(item.executionContexts) && item.executionContexts.every(text))) &&
        (item.invocation === undefined ||
          (record(item.invocation) &&
            text(item.invocation.completion) &&
            item.invocation.completion.trim().length > 0 &&
            Array.isArray(item.invocation.conditions) &&
            item.invocation.conditions.every(
              (condition) =>
                record(condition) &&
                span(condition) &&
                text(condition.branch) &&
                (condition.expression === undefined || text(condition.expression)) &&
                (condition.expressionTruncated === undefined ||
                  typeof condition.expressionTruncated === "boolean") &&
                (condition.constant === undefined || typeof condition.constant === "boolean") &&
                (condition.references === undefined ||
                  (Array.isArray(condition.references) && condition.references.every(text))) &&
                (condition.sources === undefined ||
                  (Array.isArray(condition.sources) && condition.sources.every(text))),
            ) &&
            (item.invocation.step === undefined ||
              (record(item.invocation.step) &&
                natural(item.invocation.step.yield) &&
                (item.invocation.step.combined === undefined ||
                  text(item.invocation.step.combined)))))) &&
        (item.protocol === undefined || text(item.protocol)) &&
        (item.supplied === undefined || validSuppliedInputs(item.supplied)) &&
        (item.selection === undefined || validFieldSelections(item.selection)) &&
        (item.fieldPaths === undefined || validFieldPaths(item.fieldPaths)),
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
        text(item.reason) &&
        (item.applicationEvidence === undefined || text(item.applicationEvidence)) &&
        (item.affectedRoutes === undefined ||
          (Array.isArray(item.affectedRoutes) &&
            item.affectedRoutes.every((route) => typeof route === "string" && ids.has(route)))) &&
        (item.fallback === undefined || typeof item.fallback === "boolean"),
    )
  )
    throw new Error("Invalid unresolved references");
  if (
    value.callBoundaries !== undefined &&
    (!Array.isArray(value.callBoundaries) ||
      !value.callBoundaries.every(
        (item: unknown) =>
          record(item) &&
          span(item) &&
          ids.has(item.from as string) &&
          (item.kind === "standard-api" || item.kind === "runtime-destination") &&
          text(item.target) &&
          text(item.evidence),
      ))
  )
    throw new Error("Invalid call boundaries");
  if (
    value.sources !== undefined &&
    (!record(value.sources) || !Object.values(value.sources).every(text))
  )
    throw new Error("Invalid sources");
  return value as unknown as Snapshot;
}
