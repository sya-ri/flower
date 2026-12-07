import type { FieldSelection } from "flower-code-analysis";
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
   * The fields selected at the root, aliases resolved.
   */
  fields: RootField[];
}

/**
 * One field an operation selects at its root, with what it selects below.
 */
interface RootField {
  /**
   * Field name.
   */
  name: string;
  /**
   * Fields selected below it, with fragments spread in place; absent when a fragment it spreads is
   * not in the document, so the fields it selects are not known.
   */
  selection?: FieldSelection[];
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
 * The selections of a `SelectionSetNode`.
 */
function selectionsOf(value: DartConstant | undefined): DartConstant[] {
  const selections = object(value, "SelectionSetNode")?.selections;
  return Array.isArray(selections) ? selections : [];
}

/**
 * The type a `TypeConditionNode` names.
 */
function condition(value: DartConstant | undefined): string | undefined {
  return name(object(object(value, "TypeConditionNode")?.on, "NamedTypeNode")?.name);
}

/**
 * The operations a constant `DocumentNode` defines, with the fields each selects. Fragment spreads
 * are replaced by the fragment's fields, under the fragment's type condition, as inline fragments
 * are.
 */
export function documentOperations(value: DartConstant | undefined): Operation[] {
  const definitions = object(value, "DocumentNode")?.definitions;
  if (!Array.isArray(definitions)) return [];
  const fragments = new Map<string, Record<string, DartConstant>>();
  for (const definition of definitions) {
    const fields = object(definition, "FragmentDefinitionNode");
    const fragment = fields && name(fields.name);
    if (fields && fragment) fragments.set(fragment, fields);
  }
  /**
   * The fields a selection set selects, or undefined when it spreads a fragment the document lacks.
   */
  const selected = (
    set: DartConstant | undefined,
    on: string | undefined,
    spread: string[],
  ): FieldSelection[] | undefined => {
    const result: FieldSelection[] = [];
    for (const selection of selectionsOf(set)) {
      const field = object(selection, "FieldNode");
      if (field) {
        const fieldName = name(field.name);
        // Meta-fields such as `__typename` are answered by every GraphQL server itself.
        if (!fieldName || fieldName.startsWith("__")) continue;
        const below = selected(field.selectionSet, undefined, spread);
        if (!below) return undefined;
        result.push({
          field: fieldName,
          ...(on ? { on } : {}),
          ...(below.length ? { selections: below } : {}),
        });
        continue;
      }
      const inline = object(selection, "InlineFragmentNode");
      if (inline) {
        const below = selected(inline.selectionSet, condition(inline.typeCondition) ?? on, spread);
        if (!below) return undefined;
        result.push(...below);
        continue;
      }
      const reference = name(object(selection, "FragmentSpreadNode")?.name);
      if (!reference) continue;
      const fragment = fragments.get(reference);
      if (!fragment) return undefined;
      if (spread.includes(reference)) continue;
      const below = selected(fragment.selectionSet, condition(fragment.typeCondition), [
        ...spread,
        reference,
      ]);
      if (!below) return undefined;
      result.push(...below);
    }
    return result;
  };
  const operations: Operation[] = [];
  for (const definition of definitions) {
    const fields = object(definition, "OperationDefinitionNode");
    const type = fields?.type;
    if (!fields || !type || typeof type !== "object" || Array.isArray(type) || !type.enum) continue;
    operations.push({
      type: type.enum,
      name: name(fields.name),
      fields: selectionsOf(fields.selectionSet).flatMap((selection) => {
        const field = object(selection, "FieldNode");
        const fieldName = name(field?.name);
        if (!field || !fieldName || fieldName.startsWith("__")) return [];
        const below = selected(field.selectionSet, undefined, []);
        return [{ name: fieldName, ...(below ? { selection: below } : {}) }];
      }),
    });
  }
  return operations;
}

/**
 * Constant GraphQL documents built from the gql AST, as code generators such as graphql_codegen
 * and ferry emit them, become nodes that request each root field their operations select, with
 * the fields selected below it. Reading the constant links its readers to the document.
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
              address: field.name,
              serviceId: node.serviceId,
              evidence: "gql-document",
              ...(field.selection ? { selection: field.selection } : {}),
              ...at,
            });
      }
    },
  };
}
