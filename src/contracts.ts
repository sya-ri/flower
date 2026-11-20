import {
  handoffEdge,
  type GraphEdge,
  type GraphNode,
  type OpaqueInputs,
  type ProtocolInput,
  type Snapshot,
} from "./model.ts";

/**
 * A supplied input observed at one request site that the endpoint's contract does not declare.
 */
export interface UndeclaredInput extends ProtocolInput {
  /**
   * Source location of the request that supplied the input.
   */
  file: string;

  /**
   * One-based line of the request that supplied the input.
   */
  line: number;
}

/**
 * Compare one contract-backed endpoint with every linked request site.
 */
export interface EndpointCoverage {
  /**
   * Endpoint node identity.
   */
  id: string;

  /**
   * Human-readable endpoint label.
   */
  label: string;

  /**
   * Linked request sites; candidate links are counted separately because they are not proven.
   */
  callers: number;

  /**
   * Request sites linked only as candidates.
   */
  candidateCallers: number;

  /**
   * Declared inputs that no linked request supplies, while every request's carrier is known.
   */
  unusedInputs: ProtocolInput[];

  /**
   * Declared inputs not proven supplied because a request left their carrier or parent member opaque.
   */
  uncertainInputs: ProtocolInput[];

  /**
   * Supplied inputs the contract does not declare.
   */
  undeclaredInputs: UndeclaredInput[];

  /**
   * Linked requests that carry no input evidence at all.
   */
  requestsWithoutInputEvidence: number;
}

/**
 * Contract coverage summarizes declared endpoint inputs against supplied request inputs.
 */
export interface ContractCoverage {
  /**
   * Endpoints whose contracts declare inputs or that have no linked caller.
   */
  endpoints: EndpointCoverage[];

  /**
   * Endpoint identities without any linked request site.
   */
  uncalled: string[];
}

/**
 * A dotted member name also proves each of its enclosing members.
 */
function enclosing(name: string): string[] {
  const parts = name.split(".");
  return parts.map((_, index) => parts.slice(0, index + 1).join("."));
}

/**
 * Identify an input independently of whether the contract requires it.
 */
function key(input: ProtocolInput): string {
  return `${input.location}\u0000${input.name}`;
}

/**
 * An API node whose endpoint declares contract inputs.
 */
type ContractNode = GraphNode & {
  /**
   * Endpoint identity with declared inputs.
   */
  endpoint: NonNullable<GraphNode["endpoint"]>;
};

/**
 * Compare the inputs declared by contract-backed endpoints with those supplied by linked requests.
 */
export function contractCoverage(snapshot: Snapshot): ContractCoverage {
  const incoming = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges)
    if (edge.protocol && !handoffEdge(edge))
      incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);
  const contracted = snapshot.nodes.filter(
    (node): node is ContractNode => node.kind === "api" && !!node.endpoint?.inputs,
  );
  const endpoints = contracted.map((node) => {
    const edges = incoming.get(node.id) ?? [];
    const proven = edges.filter((edge) => edge.confidence !== "candidate");
    const declared = node.endpoint.inputs ?? [];
    const declaredKeys = new Set(declared.map(key));
    const supplied = new Set<string>();
    const opaque: OpaqueInputs[] = [];
    const undeclaredInputs: UndeclaredInput[] = [];
    let requestsWithoutInputEvidence = 0;
    for (const edge of proven) {
      if (!edge.supplied) {
        requestsWithoutInputEvidence++;
        continue;
      }
      opaque.push(...edge.supplied.opaque);
      for (const input of edge.supplied.inputs) {
        for (const name of enclosing(input.name))
          supplied.add(key({ location: input.location, name }));
        if (!declaredKeys.has(key(input)))
          undeclaredInputs.push({
            location: input.location,
            name: input.name,
            file: edge.file,
            line: edge.line,
          });
      }
    }
    const missing = declared.filter((input) => !supplied.has(key(input)));
    /**
     * A declared input is uncertain when an unknown scope could contain it.
     */
    const covered = (input: ProtocolInput) =>
      opaque.some(
        (scope) =>
          scope.location === input.location &&
          (scope.name === undefined ||
            input.name === scope.name ||
            input.name.startsWith(`${scope.name}.`)),
      );
    const unknown = requestsWithoutInputEvidence > 0;
    return {
      id: node.id,
      label: node.label,
      callers: proven.length,
      candidateCallers: edges.length - proven.length,
      unusedInputs: proven.length && !unknown ? missing.filter((input) => !covered(input)) : [],
      uncertainInputs: !proven.length ? [] : unknown ? missing : missing.filter(covered),
      undeclaredInputs,
      requestsWithoutInputEvidence,
    };
  });
  return {
    endpoints,
    uncalled: snapshot.nodes
      .filter((node) => node.kind === "api" && !(incoming.get(node.id) ?? []).length)
      .map((node) => node.id),
  };
}
