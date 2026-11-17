import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { completeFactoryReturns } from "@flower-code-analysis/typescript/rules";
import { callbackInputs } from "@flower-code-analysis/typescript/callbacks";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";

/**
 * Milkdown extension factories supply previous schemas and node-view position callbacks.
 */
export function milkdownRules(c: TypeScriptContext): TypeScriptRule {
  const inputs = callbackInputs(c);
  const schemas = new Map<string, boolean>();

  /**
   * A built-in preset can supply its renderer only when captured source does not customize its schema.
   */
  function presetSchema(view: ts.CallExpression) {
    const node = view.arguments[0];
    if (!node || !ts.isPropertyAccessExpression(node) || node.name.text !== "node") return;
    const dependency = c.dependency(node.expression);
    const module = dependency?.properties?.libraryModule;
    const exported = dependency?.properties?.libraryExport;
    const declaration = c.declaration(node.expression);
    if (
      typeof module !== "string" ||
      !module.startsWith("@milkdown/") ||
      !module.includes("/preset/") ||
      typeof exported !== "string" ||
      !declaration ||
      !c.declarationProvider(declaration)?.name.startsWith("@milkdown/") ||
      !c.type(node.expression)?.getProperty("node")
    )
      return;
    const identity = `${declaration.getSourceFile().fileName}:${declaration.getStart()}`;
    if (!schemas.has(identity)) {
      let unchanged = true;
      for (const file of c.files)
        walk(file, (child) => {
          if (!unchanged) return;
          if (ts.isCallExpression(child) || ts.isNewExpression(child)) {
            const factory = c.dependency(child.expression);
            const source = factory?.properties?.libraryModule;
            const name = factory?.properties?.libraryExport;
            if (
              typeof source === "string" &&
              ((source.startsWith("@milkdown/") &&
                ["$node", "$nodeSchema"].includes(String(name))) ||
                ((source.startsWith("@milkdown/") || source === "prosemirror-model") &&
                  name === "Schema"))
            )
              unchanged = false;
          }
          if (
            ts.isIdentifier(child) &&
            ts.isPropertyAccessExpression(child.parent) &&
            child.parent.name === child
          )
            return;
          if (!ts.isIdentifier(child) && !ts.isPropertyAccessExpression(child)) return;
          const imported = c.imported(child);
          if (
            imported?.module.startsWith("@milkdown/") &&
            imported.name === "schemaCtx" &&
            !ts.isImportSpecifier(child.parent)
          )
            unchanged = false;
          const target = c.declaration(child);
          if (!target || `${target.getSourceFile().fileName}:${target.getStart()}` !== identity)
            return;
          const parent = child.parent;
          if (ts.isImportSpecifier(parent)) return;
          if (
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === child &&
            parent.name.text === "node" &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.arguments[0] === parent
          ) {
            const registration = c.dependency(parent.parent.expression);
            if (
              String(registration?.properties?.libraryModule).startsWith("@milkdown/") &&
              registration?.properties?.libraryExport === "$view"
            )
              return;
          }
          unchanged = false;
        });
      schemas.set(identity, unchanged);
    }
    return schemas.get(identity)
      ? {
          module,
          exported: `${exported}.nodeView`,
          members: ["type.spec.toDOM"],
          providers: ["@milkdown/", "prosemirror-"],
        }
      : undefined;
  }
  return {
    id: "milkdown",
    /**
     * Schema extensions and node views have distinct documented callback input contracts.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node)) return;
          const dependency = c.dependency(node.expression);
          const module = dependency?.properties?.libraryModule;
          const exported = dependency?.properties?.libraryExport;
          if (
            typeof module !== "string" ||
            !module.startsWith("@milkdown/") ||
            typeof exported !== "string"
          )
            return;
          const providers = ["@milkdown/", "prosemirror-"];
          if (exported.endsWith(".extendSchema") && node.arguments[0]) {
            for (const value of c.values(node.arguments[0]) ?? [])
              if (!value.absent)
                inputs.register(value.node, 0, { module, exported, members: [""], providers });
          }
          if (exported === "$view" && node.arguments[1]) {
            const schema = presetSchema(node);
            for (const value of c.values(node.arguments[1]) ?? []) {
              const declaration = value.node;
              if (
                !(
                  ts.isArrowFunction(declaration) ||
                  ts.isFunctionExpression(declaration) ||
                  ts.isFunctionDeclaration(declaration)
                )
              )
                continue;
              for (const returned of completeFactoryReturns(declaration) ?? []) {
                inputs.register(returned, 2, { module, exported, members: [""], providers });
                if (schema) inputs.register(returned, 0, schema);
              }
            }
          }
        });
    },
    /**
     * Arbitrary schema callbacks and configured render functions remain outside this contract.
     */
    call: inputs.call,
  };
}

/**
 * Milkdown contracts can be selected independently of JSX or a UI framework.
 */
export function createMilkdownAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["@milkdown/kit"], dependencyRoot, [milkdownRules]),
    id: "milkdown",
  };
}

/**
 * Standalone analysis selects installed Milkdown types while excluding runtime implementations.
 */
export const milkdownAdapter = createMilkdownAdapter();
