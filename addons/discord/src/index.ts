import ts from "typescript";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { createNpmTypesAdapter } from "@flower-code-analysis/npm-types";
import { addHttpInput } from "@flower-code-analysis/fetch/request";

/**
 * Resolve registered REST transports from captured options and the selected SDK's declared API default.
 */
export function discordRules(c: TypeScriptContext): TypeScriptRule {
  return {
    id: "discord",
    /**
     * Runtime request inputs retain their origin while SDK route construction stays uncaptured.
     */
    prepare() {
      for (const file of c.files)
        walk(file, (node) => {
          if (!ts.isNewExpression(node) || !node.arguments?.[0]) return;
          const imported = c.imported(node.expression),
            declaration = c.declaration(node.expression);
          if (
            imported?.module !== "@discordjs/rest" ||
            imported.name !== "REST" ||
            !declaration ||
            c.declarationProvider(declaration)?.name !== "@discordjs/rest"
          )
            return;
          const options = node.arguments[0];
          if (
            !ts.isObjectLiteralExpression(options) ||
            options.properties.some(
              (property) =>
                ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name),
            )
          )
            return;
          let defaultApi: string | undefined;
          walk(declaration.getSourceFile(), (item) => {
            if (
              !ts.isVariableDeclaration(item) ||
              item.name.getText() !== "DefaultRestOptions" ||
              !item.type ||
              !ts.isTypeLiteralNode(item.type)
            )
              return;
            const api = item.type.members.find(
              (member) => ts.isPropertySignature(member) && member.name.getText() === "api",
            );
            if (
              api &&
              ts.isPropertySignature(api) &&
              api.type &&
              ts.isLiteralTypeNode(api.type) &&
              ts.isStringLiteralLike(api.type.literal)
            )
              defaultApi = api.type.literal.text;
          });
          const property = options.properties.find(
            (property) => property.name?.getText().replace(/^["']|["']$/g, "") === "api",
          );
          const base =
            property && ts.isPropertyAssignment(property)
              ? c.value(property.initializer)
              : property
                ? undefined
                : defaultApi;
          if (!base || !/^https?:\/\//.test(base)) return;
          /**
           * Captured writes invalidate a receiver even when value-flow resolution already rejects its mutation.
           */
          const owns = (value: ts.Node, seen = new Set<ts.Node>()): boolean => {
            if (value === node) return true;
            if (seen.has(value)) return false;
            seen.add(value);
            if (
              ts.isAsExpression(value) ||
              ts.isParenthesizedExpression(value) ||
              ts.isNonNullExpression(value)
            )
              return owns(value.expression, seen);
            const binding = c.binding(value);
            return !!(
              binding &&
              ts.isVariableDeclaration(binding) &&
              binding.initializer &&
              ts.isVariableDeclarationList(binding.parent) &&
              binding.parent.flags & ts.NodeFlags.Const &&
              owns(binding.initializer, seen)
            );
          };
          let changed = false;
          for (const source of c.files)
            walk(source, (item) => {
              if (
                !ts.isBinaryExpression(item) ||
                item.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
                item.operatorToken.kind > ts.SyntaxKind.LastAssignment
              )
                return;
              let receiver: ts.Node = item.left;
              while (
                ts.isPropertyAccessExpression(receiver) ||
                ts.isElementAccessExpression(receiver)
              )
                receiver = receiver.expression;
              if (owns(receiver)) changed = true;
            });
          if (changed) return;
          const target =
            base === defaultApi
              ? c.addNode("external", "@discordjs/rest::REST HTTP API", node, {
                  id: `discord-rest-api:${base}`,
                  runtime: "library",
                  layer: "external",
                  properties: {
                    sourceRole: "reference",
                    libraryModule: "@discordjs/rest",
                    libraryExport: "REST",
                    httpOrigin: new URL(base).origin,
                    httpAddressPrefix: base,
                    endpointSelectionKnown: false,
                    implementationCaptured: false,
                  },
                })
              : undefined;
          for (const value of c.values(options, ["makeRequest"]) ?? []) {
            if (value.absent || !ts.isFunctionLike(value.node) || !value.node.parameters[0])
              continue;
            addHttpInput(c, value.node.parameters[0].name, {
              ...(target
                ? { targetId: target.id }
                : { address: `${base.replace(/\/$/, "")}/{param}` }),
              inputKind: "url",
              module: "@discordjs/rest",
              exported: "REST makeRequest",
            });
          }
        });
    },
  };
}

/**
 * SDK declaration selection and REST transport semantics remain outside the core analyzer.
 */
export function createDiscordAdapter(dependencyRoot?: string) {
  return {
    ...createNpmTypesAdapter(["@discordjs/rest"], dependencyRoot, [discordRules]),
    id: "discord",
  };
}
