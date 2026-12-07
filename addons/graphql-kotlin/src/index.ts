import type { FieldStep, GraphNode } from "flower-code-analysis";
import type {
  EvidenceAnnotation,
  EvidenceCall,
  EvidenceDeclaration,
  KotlinContext,
  KotlinRule,
} from "@flower-code-analysis/kotlin";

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
 * Hook through which a schema generator maps a Kotlin type to a schema type of the application's
 * choosing, such as a custom scalar.
 * See https://opensource.expediagroup.com/graphql-kotlin/docs/schema-generator/customizing-schemas/custom-type-reference.
 */
const schemaTypeHook =
  "com.expediagroup.graphql.generator.hooks.SchemaGeneratorHooks.willGenerateGraphQLType(";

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
 * the functions of the types a field returns as field resolvers, so the field reaches them, and each
 * resolver reaches the resolvers of the type it returns.
 * Types are followed through the types of their public properties, through their source
 * subtypes, which an interface or union field may return, and through their source supertypes,
 * whose default methods they serve.
 * Loading through a DataLoader by a constant name reaches the `getDataLoader` of the
 * `KotlinDataLoader` whose `dataLoaderName` is that constant. When a helper passes its own
 * parameter on as the name, each call of the helper with a constant reaches that loader.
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
  // Lookups whose name is a parameter of the function making them, with that parameter.
  const forwarded: [EvidenceCall, string][] = [];

  /**
   * Connect a caller to the loaders registered under a name.
   */
  const load = (owner: GraphNode, name: string, call: EvidenceCall) => {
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
  };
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
      const argument = call.arguments?.find(
        (item) => item.kind === "Regular" && item.type === "kotlin.String",
      );
      if (typeof argument?.value === "string") load(owner, argument.value, call);
      else if (argument?.parameter) forwarded.push([call, argument.parameter]);
    },

    /**
     * Add an endpoint for every root field once every declaration has its node, and connect
     * the callers of helpers that forward a loader name.
     */
    finish() {
      for (const [lookup, parameter] of forwarded) {
        // The helper is the function around the lookup, outside any lambdas.
        let helper = context.declarations.get(lookup.from);
        while (helper?.kind === "lambda" && helper.parent)
          helper = context.declarations.get(helper.parent);
        if (!helper) continue;
        for (const call of context.calls) {
          if (call.target !== helper.id || !context.captured(call.file)) continue;
          const name = call.arguments?.find((item) => item.name === parameter)?.value;
          const owner = context.owner(call.from);
          if (owner && typeof name === "string") load(owner, name, call);
        }
      }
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

      // Source subtypes of each type, which an interface or union field may return.
      const subtypes = new Map<string, string[]>();
      for (const type of context.classes.values())
        for (const supertype of type.supertypes)
          subtypes.set(supertype, [...(subtypes.get(supertype) ?? []), type.id]);

      /**
       * Whether a member is a field resolver of its type.
       */
      const field = (member: EvidenceDeclaration) =>
        (member.kind === "function" || member.kind === "getter") &&
        // The schema leaves out what the compiler writes, such as a data class's `copy`, and the
        // members every object has.
        !member.generated &&
        !member.overrides?.some((overridden) => overridden.startsWith("kotlin.Any.")) &&
        (!member.visibility || member.visibility === "public") &&
        !member.annotations?.some((item) => item.type === ignoreAnnotation);
      /**
       * The schema name of a class or member: its `@GraphQLName`, or its own name.
       */
      const schemaName = (annotations: EvidenceAnnotation[] | undefined, fallback: string) => {
        const renamed = annotations?.find((item) => item.type === nameAnnotation)?.arguments.value;
        return typeof renamed === "string" ? renamed : fallback;
      };
      /**
       * A class and its source supertypes, the class first.
       */
      const lineage = (name: string) => {
        const owners = [name];
        for (let index = 0; index < owners.length; index++)
          for (const supertype of context.classes.get(owners[index]!)?.supertypes ?? [])
            if (context.classes.has(supertype) && !owners.includes(supertype))
              owners.push(supertype);
        return owners;
      };
      /**
       * A field of a class, with the schema names of the class and its supertypes that a type
       * condition may name.
       */
      const step = (name: string, owner: string): FieldStep => ({
        name,
        types: lineage(owner).map((type) =>
          schemaName(context.classes.get(type)?.annotations, type.split(".").at(-1)!),
        ),
      });
      /**
       * The named declaration around a declaration, looking through lambdas.
       */
      const named = (id: string) => {
        let current = context.declarations.get(id);
        while (current?.kind === "lambda" && current.parent)
          current = context.declarations.get(current.parent);
        return current?.id;
      };
      // Classes that `SchemaGeneratorHooks.willGenerateGraphQLType` names by class literal, which
      // the schema maps to a type of its own, such as a custom scalar.
      const hooks = new Set(
        [...context.declarations.values()]
          .filter((declaration) =>
            declaration.overrides?.some((item) => item.startsWith(schemaTypeHook)),
          )
          .map((declaration) => declaration.id),
      );
      const mapped = new Set(
        context.calls
          .filter((call) => call.kind === "class" && hooks.has(named(call.from) ?? ""))
          .map((call) => call.target),
      );
      /**
       * Whether a class becomes a schema type with fields: an enum becomes an enum, and a value
       * class or a class a schema hook maps a scalar, whose functions are not fields.
       */
      const objectType = (name: string) => {
        const type = context.classes.get(name);
        return (
          !!type &&
          !mapped.has(name) &&
          type.kind !== "ENUM_CLASS" &&
          !type.annotations.some((item) => item.type === "kotlin.jvm.JvmInline")
        );
      };
      // Field edges by their source and target, with each path of fields that leads to the target.
      const fields = new Map<
        string,
        {
          /** Resolving node. */
          from: GraphNode;
          /** Field resolver. */
          to: GraphNode;
          /** Field resolver's declaration. */
          member: EvidenceDeclaration;
          /** Paths of fields, keyed by their names and types. */
          paths: Map<string, FieldStep[]>;
        }
      >();
      // Resolving nodes whose returned types are already followed.
      const expanded = new Set<string>();

      /**
       * Connect what resolves a value to the field resolvers of the value's type, one level at a
       * time: a resolver reaches the resolvers of the type it returns. A type is followed into the
       * types of its public properties and its subtypes, and serves the fields its source
       * supertypes implement, as an interface's default methods. Each edge keeps the paths of
       * fields from the resolved value to the field it resolves, so a request reaches only the
       * fields it selects.
       */
      const resolvers = (
        from: GraphNode,
        type: string | undefined,
        path: FieldStep[] = [],
        within: string[] = [],
      ) => {
        if (!path.length) {
          const key = `${from.id}|${type}`;
          if (expanded.has(key)) return;
          expanded.add(key);
        }
        for (const name of mentioned(type)) {
          // A type that contains itself through its properties ends the path there.
          if (within.includes(name) || !objectType(name)) continue;
          const inside = [...within, name];
          for (const property of context.classes.get(name)?.properties ?? [])
            if (
              (!property.visibility || property.visibility === "public") &&
              !property.annotations?.some((item) => item.type === ignoreAnnotation)
            )
              resolvers(
                from,
                property.type,
                [...path, step(schemaName(property.annotations, property.name), name)],
                inside,
              );
          for (const subtype of subtypes.get(name) ?? []) resolvers(from, subtype, path, inside);
          for (const owner of lineage(name))
            for (const member of members.get(owner) ?? []) {
              if (!field(member)) continue;
              const node = context.node(member.id);
              if (!node) continue;
              if (node !== from) {
                const fieldPath = [
                  ...path,
                  step(schemaName(member.annotations, member.name), name),
                ];
                const key = `${from.id}>${node.id}`;
                const entry = fields.get(key) ?? { from, to: node, member, paths: new Map() };
                entry.paths.set(JSON.stringify(fieldPath), fieldPath);
                fields.set(key, entry);
              }
              resolvers(node, member.returns);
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
          resolvers(node, member.returns);
        }
      }
      for (const { from, to, member, paths } of fields.values())
        context.addEdge(
          from,
          to,
          context.location(member),
          "call",
          "inferred",
          "graphql-kotlin-field",
          {
            fieldPaths: [...paths.values()],
          },
        );
    },
  };
}
