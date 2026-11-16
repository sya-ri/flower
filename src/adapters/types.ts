import type {
  Diagnostic,
  GraphEdge,
  GraphNode,
  Project,
  Service,
  SourceLocation,
  UnresolvedReference,
} from "../model.ts";

/** Source contents are supplied by discovery; adapters never execute the project. */
export interface SourceFile {
  path: string;
  absolute: string;
  text: string;
  projectId: string;
  serviceId: string;
}

/** Protocol resolvers run after every language adapter, including cross-language calls. */
export interface BoundaryRequest extends SourceLocation {
  from: string;
  protocol: string;
  method: string;
  address: string;
  serviceId: string;
  targetServiceId?: string;
  evidence: string;
}

/** The fragment boundary contains portable evidence, never parser-owned AST nodes. */
export interface AnalysisFragment {
  nodes: GraphNode[];
  edges: GraphEdge[];
  requests: BoundaryRequest[];
  diagnostics: Diagnostic[];
  unresolved: UnresolvedReference[];
  analyzedFiles: string[];
}

/** Later languages implement this interface and participate in the same linking pass. */
export interface LanguageAdapter {
  id: string;
  extensions: readonly string[];
  analyze(context: AnalysisContext): Promise<AnalysisFragment>;
}

/** Project roots carry configuration scope; deployment metadata carries HTTP identity. */
export interface AnalysisContext {
  root: string;
  files: SourceFile[];
  projects: Project[];
  services: Service[];
  previous?: { nodes: GraphNode[]; edges: GraphEdge[] };
}

/** Empty fragments make unsupported-file handling explicit at adapter boundaries. */
export function emptyFragment(): AnalysisFragment {
  return { nodes: [], edges: [], requests: [], diagnostics: [], unresolved: [], analyzedFiles: [] };
}
