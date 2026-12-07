import type {
  Diagnostic,
  GraphEdge,
  GraphNode,
  Project,
  Service,
  SourceLocation,
  UnresolvedReference,
} from "./model.ts";

/**
 * Source contents are supplied by discovery; adapters never execute the project.
 */
export interface SourceFile {
  /**
   * Input path relative to the analyzed workspace root, used as graph source identity.
   */
  path: string;

  /**
   * Absolute local input path used by the analyzer process, not graph identity.
   */
  absolute: string;

  /**
   * Captured source contents supplied to the parser without executing the project.
   */
  text: string;

  /**
   * Source-project owner, kept separate from deployment ownership.
   */
  projectId: string;

  /**
   * Owning deployment identity used for grouping and request resolution.
   */
  serviceId: string;
}

/**
 * Protocol resolvers run after every language adapter, including cross-language calls.
 */
export interface BoundaryRequest extends SourceLocation {
  /**
   * Optional call-site syntax is preserved when a request is linked across analyzers.
   */
  invocation?: import("./model.ts").Invocation;
  /**
   * Source node identity for a relationship or boundary request.
   */
  from: string;

  /**
   * Protocol used to match a boundary request to a destination implementation.
   */
  protocol: string;

  /**
   * Protocol operation matched together with the destination address.
   */
  method: string;

  /**
   * Static or parameterized destination before protocol-specific resolution.
   */
  address: string;

  /**
   * Explain which runtime input supplies a destination when its implementation cannot be linked.
   */
  runtimeDestinationEvidence?: string;

  /**
   * Owning deployment identity used for grouping and request resolution.
   */
  serviceId: string;

  /**
   * Destination deployment identified by explicit binding or address evidence.
   */
  targetServiceId?: string;

  /**
   * Operation name from a declared client contract. Resolvers may match it to the contract's
   * operation when the address alone does not decide; with a target service, an unresolved request
   * is labeled by it.
   */
  logicalOperation?: string;

  /**
   * Protocol inputs proven at the request site; linked edges retain them for contract comparison.
   */
  supplied?: import("./model.ts").SuppliedInputs;

  /**
   * Fields the request selects below the field it requests, such as a GraphQL selection set; linked
   * edges retain them, and reachability follows the requested resolver's field edges along them.
   */
  selection?: import("./model.ts").FieldSelection[];

  /**
   * Source-proven destination scope supplied by an analyzer; an empty scope admits no targets.
   */
  candidateTargetIds?: string[];

  /**
   * A handoff request, such as a redirect, moves the client on to its destination instead of
   * depending on it; an unmatched one leaves the analyzed system and is not recorded as a gap.
   */
  relation?: import("./model.ts").EdgeRelation;

  /**
   * Extraction rule explaining how the relationship or request was observed.
   */
  evidence: string;
}

/**
 * The fragment boundary contains portable evidence, never parser-owned AST nodes.
 */
export interface AnalysisFragment {
  /**
   * Classified call occurrences that do not need additional graph nodes.
   */
  callBoundaries?: import("./model.ts").CallBoundary[];

  /**
   * Overlay analyzers can annotate previously registered definitions without duplicating their identities.
   */
  nodeContexts?: {
    /**
     * Existing or newly contributed definition receiving positive context evidence.
     */
    nodeId: string;
    /**
     * Portable context witnesses validated against the snapshot contract.
     */
    contexts: import("./model.ts").ExecutionContext[];
  }[];
  /**
   * Optional fingerprints of declarative inputs read by this analyzer without adding source coverage.
   */
  inputs?: import("./model.ts").CapturedInput[];
  /**
   * New definitions contributed by this analyzer; do not repeat earlier nodes.
   */
  nodes: GraphNode[];

  /**
   * New source relationships, including links to previously defined nodes.
   */
  edges: GraphEdge[];

  /**
   * Boundary calls linked only after every language analyzer has contributed its definitions.
   */
  requests: BoundaryRequest[];

  /**
   * Discovery, parsing, and coverage limitations needed to interpret results.
   */
  diagnostics: Diagnostic[];

  /**
   * Call-site evidence whose implementation or destination could not be determined.
   */
  unresolved: UnresolvedReference[];

  /**
   * Input-relative paths that this analyzer successfully processed.
   */
  analyzedFiles: string[];
}

/**
 * Later languages implement this interface and participate in the same linking pass.
 */
export interface LanguageAdapter {
  /**
   * Optional implementation version included in reproducibility metadata.
   */
  version?: string;
  /**
   * Coordinator key used to select or disable this analyzer.
   */
  id: string;

  /**
   * File extensions, including their leading dots, assigned to the analyzer.
   */
  extensions: readonly string[];

  /**
   * Return portable evidence for assigned inputs without executing the analyzed project.
   */
  analyze(context: AnalysisContext): Promise<AnalysisFragment>;

  /**
   * Optional source ownership and selection hints supplied by this analyzer.
   */
  discover?(
    root: string,
    exclude?: readonly string[],
  ): Promise<{
    /**
     * Suggested source roots and runtime labels, overridden by explicit configuration.
     */
    projects?: {
      /**
       * Portable directory relative to the input workspace.
       */
      root: string;
      /**
       * Optional source-project display label.
       */
      name?: string;
      /**
       * Analyzer-defined execution environment.
       */
      runtime?: string;
      /**
       * Optional architectural placement.
       */
      layer?: import("./model.ts").Layer;
    }[];
    /**
     * Input exclusions relevant to the analyzer's ecosystem.
     */
    exclude?: string[];
    /**
     * Ecosystem test globs excluded only when the workspace does not include tests.
     */
    testPatterns?: string[];
  }>;
}

/**
 * Project roots carry source ownership; deployment metadata carries protocol identity.
 */
export interface AnalysisContext {
  /**
   * Absolute local workspace directory used for discovery and analyzer execution.
   */
  root: string;

  /**
   * Captured source inputs assigned to this analyzer by extension matching.
   */
  files: SourceFile[];

  /**
   * Workspace exclusion globs also apply to analyzer-specific metadata discovery.
   */
  exclude?: readonly string[];

  /**
   * Optional progress sink for synchronous analysis milestones.
   */
  onProgress?: (message: string) => void;

  /**
   * Source ownership scopes kept independent of deployed services.
   */
  projects: Project[];

  /**
   * Deployment ownership and address metadata available for connection matching.
   */
  services: Service[];

  /**
   * Earlier analyzer output that overlays may reference without repeating nodes.
   */
  previous?: {
    /**
     * Earlier graph nodes that overlays can reference without re-emitting them.
     */
    nodes: GraphNode[];

    /**
     * Earlier relationships available to extraction overlays.
     */
    edges: GraphEdge[];
  };
}

/**
 * Empty fragments make unsupported-file handling explicit at adapter boundaries.
 */
export function emptyFragment(): AnalysisFragment {
  return { nodes: [], edges: [], requests: [], diagnostics: [], unresolved: [], analyzedFiles: [] };
}
