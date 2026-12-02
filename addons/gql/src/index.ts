import type {
  DartConstant,
  DartContext,
  DartDeclaration,
  DartRule,
} from "@flower-code-analysis/dart";

/**
 * Library defining the GraphQL AST that documents are built from.
 */
const astLibrary = "package:gql/src/ast/ast.dart";

/**
 * One operation of a document: its type, name, and root fields.
 */
interface Operation {
  /**
   * `query`, `mutation`, or `subscription`.
   */
  type: string;
  /**
   * Operation name, when the document names it.
   */
  name?: string;
  /**
   * Names of the fields selected at the root, aliases resolved.
   */
  fields: string[];
}

/**
 * The fields of an evaluated object of a given gql AST class, or undefined for anything else.
 */
function object(value: DartConstant | undefined, type: string) {
  return value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value.type === `${astLibrary}#${type}`
    ? (value.fields ?? {})
    : undefined;
}

/**
 * The string value of a `NameNode`.
 */
function name(value: DartConstant | undefined): string | undefined {
  const fields = object(value, "NameNode");
  return typeof fields?.value === "string" ? fields.value : undefined;
}

/**
 * The operations a constant `DocumentNode` defines.
 */
export function documentOperations(value: DartConstant | undefined): Operation[] {
  const definitions = object(value, "DocumentNode")?.definitions;
  if (!Array.isArray(definitions)) return [];
  const operations: Operation[] = [];
  for (const definition of definitions) {
    const fields = object(definition, "OperationDefinitionNode");
    const type = fields?.type;
    if (!fields || !type || typeof type !== "object" || Array.isArray(type) || !type.enum) continue;
    const selections = object(fields.selectionSet, "SelectionSetNode")?.selections;
    operations.push({
      type: type.enum,
      name: name(fields.name),
      fields: (Array.isArray(selections) ? selections : []).flatMap((selection) => {
        const field = name(object(selection, "FieldNode")?.name);
        // Meta-fields such as `__typename` are answered by every GraphQL server itself.
        return field && !field.startsWith("__") ? [field] : [];
      }),
    });
  }
  return operations;
}

/**
 * Constant GraphQL documents built from the gql AST, as code generators such as graphql_codegen
 * and ferry emit them, become nodes that request each root field their operations select.
 * Reading the constant links its readers to the document.
 */
export function gqlRules(context: DartContext): DartRule {
  const documents = new Map<DartDeclaration, Operation[]>();
  return {
    id: "gql",

    /**
     * Give each constant document with operations a node of its own.
     */
    prepare() {
      for (const declaration of context.declarations.values()) {
        if (declaration.kind !== "initializer") continue;
        const operations = documentOperations(declaration.constant);
        if (!operations.length) continue;
        documents.set(declaration, operations);
        const label = operations
          .map((operation) => `${operation.type} ${operation.name ?? "(anonymous)"}`)
          .join(", ");
        context.promote(declaration, label);
      }
    },

    /**
     * Request each root field of each operation from the document's node.
     */
    finish() {
      for (const [declaration, operations] of documents) {
        const node = context.node(declaration.id);
        if (!node) continue;
        const at = context.location(declaration);
        for (const operation of operations)
          for (const field of operation.fields)
            context.fragment.requests.push({
              from: node.id,
              protocol: "graphql",
              method: operation.type,
              address: field,
              serviceId: node.serviceId,
              evidence: "gql-document",
              ...at,
            });
      }
    },
  };
}
