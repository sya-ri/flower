import type { RequestResolver } from "flower-code-analysis";

/**
 * GraphQL requests name a root field of an operation type: `method` is `query`, `mutation`, or
 * `subscription`, and `address` is the field. Servers declare the same pair as an endpoint with
 * protocol `graphql`, so a request reaches the server fields it selects.
 */
export function createGraphqlResolver(): RequestResolver {
  return {
    protocol: "graphql",

    /**
     * Match a root field to the server fields of the same operation type and name.
     */
    resolve(request, snapshot) {
      const method = request.method.toLowerCase();
      const targets = snapshot.nodes
        .filter(
          (node) =>
            node.endpoint?.protocol === "graphql" &&
            node.endpoint.method.toLowerCase() === method &&
            node.endpoint.path === request.address &&
            (!request.targetServiceId || node.serviceId === request.targetServiceId),
        )
        .map((node) => node.id);
      return targets.length
        ? { targets, evidence: "graphql-root-field" }
        : { targets: [], reason: "graphql-field-not-found" };
    },
  };
}

/**
 * The GraphQL resolver with no options.
 */
export const graphqlResolver = createGraphqlResolver();
