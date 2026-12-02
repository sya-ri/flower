import type { GraphNode } from "flower-code-analysis";
import type { EvidenceDeclaration, KotlinContext, KotlinRule } from "@flower-code-analysis/kotlin";

/**
 * graphql-kotlin interfaces whose implementations contribute root fields, by operation type.
 */
const operationTypes = new Map([
  ["com.expediagroup.graphql.server.operations.Query", "query"],
  ["com.expediagroup.graphql.server.operations.Mutation", "mutation"],
  ["com.expediagroup.graphql.server.operations.Subscription", "subscription"],
]);

/**
 * Annotation renaming a schema element.
 */
const nameAnnotation = "com.expediagroup.graphql.generator.annotations.GraphQLName";

/**
 * Annotation leaving a function out of the schema.
 */
const ignoreAnnotation = "com.expediagroup.graphql.generator.annotations.GraphQLIgnore";

/**
 * DataLoader implementations that graphql-kotlin registers by name.
 */
const dataLoaderType = "com.expediagroup.graphql.dataloader.KotlinDataLoader";

/**
 * Calls that look a registered DataLoader up by name and load through it.
 */
const dataLoaderLookups = new Set([
  "com.expediagroup.graphql.server.extensions.getValueFromDataLoader",
  "com.expediagroup.graphql.server.extensions.getValuesFromDataLoader",
  "graphql.schema.DataFetchingEnvironment.getDataLoader",
]);

/**
 * graphql-kotlin turns each function of a Query, Mutation, or Subscription implementation into a
 * root field, which becomes an endpoint with protocol `graphql`. The schema generator also calls
 * the functions of the types a field returns as field resolvers, so the endpoint reaches them.
 * Loading through a DataLoader by a constant name reaches the `getDataLoader` of the
 * `KotlinDataLoader` whose `dataLoaderName` is that constant.
 */
export function graphqlKotlinRules(context: KotlinContext): KotlinRule {
  /**
   * Whether a class implements a type through any of its supertypes.
   */
  const implementsType = (id: string, type: string, seen = new Set<string>()): boolean => {
    if (id === type) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (context.classes.get(id)?.supertypes ?? []).some((supertype) =>
      implementsType(supertype, type, seen),
    );
  };
  // `getDataLoader` of each DataLoader implementation, by its constant `dataLoaderName`.
  const dataLoaders = new Map<string, string[]>();
  return {
    id: "graphql-kotlin",

    /**
     * Index DataLoader implementations by name.
     */
    prepare() {
      const names = new Map<string, string>();
      for (const declaration of context.declarations.values())
        if (
          declaration.kind === "initializer" &&
          declaration.name === "dataLoaderName" &&
          declaration.owner &&
          typeof declaration.value === "string"
        )
          names.set(declaration.owner, declaration.value);
      for (const declaration of context.declarations.values()) {
        const name = declaration.owner && names.get(declaration.owner);
        if (
          !name ||
          declaration.name !== "getDataLoader" ||
          !implementsType(declaration.owner!, dataLoaderType)
        )
          continue;
        dataLoaders.set(name, [...(dataLoaders.get(name) ?? []), declaration.id]);
      }
    },

    /**
     * Connect a DataLoader lookup by constant name to the loader it reaches.
     */
    call(call, owner) {
      if (!dataLoaderLookups.has(call.name)) return;
      const name = call.arguments?.find(
        (argument) => argument.kind === "Regular" && argument.type === "kotlin.String",
      )?.value;
      if (typeof name !== "string") return;
      for (const id of dataLoaders.get(name) ?? []) {
        const loader = context.node(id);
        if (loader && loader !== owner)
          context.addEdge(
            owner,
            loader,
            context.location(call),
            "call",
            "inferred",
            "graphql-kotlin-dataloader",
          );
      }
    },

    /**
     * Add an endpoint for every root field once every declaration has its node.
     */
    finish() {
      const members = new Map<string, EvidenceDeclaration[]>();
      for (const declaration of context.declarations.values())
        if (declaration.owner)
          members.set(declaration.owner, [...(members.get(declaration.owner) ?? []), declaration]);

      /**
       * The operation type a class contributes root fields to, through any supertype.
       */
      const operation = (id: string, seen = new Set<string>()): string | undefined => {
        if (operationTypes.has(id)) return operationTypes.get(id);
        if (seen.has(id)) return undefined;
        seen.add(id);
        for (const supertype of context.classes.get(id)?.supertypes ?? []) {
          const found = operation(supertype, seen);
          if (found) return found;
        }
        return undefined;
      };

      /**
       * Source classes a declared Kotlin type names, including its type arguments.
       */
      const mentioned = (type: string | undefined) =>
        [...(type ?? "").matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+/g)]
          .map((match) => match[0])
          .filter((name) => context.classes.has(name));

      /**
       * Connect an endpoint to the resolvers of every type reachable from a return type.
       */
      const resolvers = (endpoint: GraphNode, type: string | undefined, seen: Set<string>) => {
        for (const name of mentioned(type)) {
          if (seen.has(name)) continue;
          seen.add(name);
          for (const member of members.get(name) ?? []) {
            if (member.kind !== "function" && member.kind !== "getter") continue;
            if (member.visibility && member.visibility !== "public") continue;
            if (member.annotations?.some((item) => item.type === ignoreAnnotation)) continue;
            const node = context.node(member.id);
            if (node)
              context.addEdge(
                endpoint,
                node,
                context.location(member),
                "call",
                "inferred",
                "graphql-kotlin-field",
              );
            resolvers(endpoint, member.returns, seen);
          }
        }
      };

      for (const type of context.classes.values()) {
        if (type.kind === "INTERFACE" || !context.captured(type.file)) continue;
        const method = operation(type.id);
        if (!method) continue;
        for (const member of members.get(type.id) ?? []) {
          if (member.kind !== "function" || member.abstract) continue;
          if (member.visibility && member.visibility !== "public") continue;
          const annotations = member.annotations ?? [];
          if (annotations.some((item) => item.type === ignoreAnnotation)) continue;
          const node = context.node(member.id);
          if (!node) continue;
          const renamed = annotations.find((item) => item.type === nameAnnotation)?.arguments.value;
          const field = typeof renamed === "string" ? renamed : member.name;
          const at = context.location(member);
          const label = `${method.toUpperCase()} ${field}`;
          const endpoint = context.addNode("api", label, at, {
            id: `api:${at.file}:${at.line}:${label}`,
            runtime: "server",
            endpoint: { protocol: "graphql", method, path: field },
          });
          context.addEdge(endpoint, node, at, "call", "resolved", "graphql-kotlin-operation", {
            executes: true,
          });
          resolvers(endpoint, member.returns, new Set());
        }
      }
    },
  };
}
