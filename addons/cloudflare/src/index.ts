import ts from "typescript";
import { addExecutionContext, type GraphNode } from "flower-code-analysis";
import {
  walk,
  type TypeScriptContext,
  type TypeScriptRule,
} from "@flower-code-analysis/typescript";
import { addFetchRequest, requestExpression } from "@flower-code-analysis/fetch/request";
import { cloudflareConfigurations, type CloudflareBinding } from "./config.ts";
import { cloudflareEnvironment } from "./environment.ts";
import { cloudflareStorage } from "./storage.ts";
import { connectHandlers } from "@flower-code-analysis/typescript/rules";
export { cloudflareEnvironment } from "./environment.ts";
export { cloudflareDeclarations, cloudflareBindingDeclarations } from "./declarations.ts";

/**
 * Addressable prototype methods are scoped by deployed Worker and exported entrypoint.
 */
interface CloudflareEntry {
  /**
   * Worker name declared by its own configuration.
   */
  deployment: string;
  /**
   * Named export selected by the caller's binding.
   */
  entrypoint: string;
  /**
   * Public prototype method exposed through this entrypoint.
   */
  method: string;
  /**
   * Service or Durable Object namespace supplying the method.
   */
  kind: CloudflareBinding["kind"];
  /**
   * Source-backed API node connected to the method implementation.
   */
  node: GraphNode;
}

/**
 * A binding reference retains whether a Durable Object namespace has produced a stub.
 */
interface BindingReference {
  /**
   * Caller-local binding name used in source evidence.
   */
  name: string;
  /**
   * Missing metadata remains unknown; null denotes a duplicate binding declaration.
   */
  target?: CloudflareBinding | null;
  /**
   * Namespace acquisition has established a Durable Object stub.
   */
  stub: boolean;
}

/**
 * Trace configured service bindings and Durable Object stubs without depending on an HTTP framework.
 */
export function cloudflareRules(c: TypeScriptContext): TypeScriptRule {
  const configurations = cloudflareConfigurations(c);
  const environmentSources = cloudflareEnvironment(c, configurations);
  const storage = cloudflareStorage(c, configurations, environmentSources);
  let valuesPublished = false;

  /**
   * Captured runtime inputs can select only matching, public deployment constants.
   */
  function configuredValue(node: ts.Node): string | undefined {
    if (!ts.isPropertyAccessExpression(node)) return;
    const sources = environmentSources(node.expression);
    const values = sources?.map((source) => source.vars?.get(node.name.text));
    return values?.length && values.every((value) => value !== undefined && value === values[0])
      ? values[0]
      : undefined;
  }
  const deployments = [...new Set(configurations.values())];
  const entries = new Map<string, CloudflareEntry[]>();
  const boundTransports = new Set<ts.CallExpression>();
  const reserved = new Set([
    "constructor",
    "dup",
    "connect",
    "alarm",
    "webSocketMessage",
    "webSocketClose",
    "webSocketError",
  ]);

  /**
   * Follow exported class aliases while keeping ordinary objects and uncaptured dependencies out.
   */
  function classDefinition(
    node: ts.Node,
    seen = new Set<ts.Node>(),
  ): ts.ClassLikeDeclaration | undefined {
    if (seen.has(node)) return;
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return node;
    const visited = new Set([...seen, node]);
    if (ts.isVariableDeclaration(node) && node.initializer)
      return classDefinition(node.initializer, visited);
    if (ts.isExpression(node)) {
      const expression = requestExpression(c, node);
      if (expression !== node) return classDefinition(expression, visited);
    }
    const declaration = c.declaration(node);
    return declaration && c.files.includes(declaration.getSourceFile())
      ? classDefinition(declaration, visited)
      : undefined;
  }

  /**
   * Only known platform base imports establish public RPC prototype methods.
   */
  function classKind(node: ts.ClassLikeDeclaration): CloudflareBinding["kind"] | undefined {
    const base = node.heritageClauses?.find(
      (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
    )?.types[0];
    const imported = base && c.imported(base.expression);
    if (imported?.module !== "cloudflare:workers") return;
    return imported.name === "WorkerEntrypoint"
      ? "service"
      : imported.name === "DurableObject"
        ? "durable"
        : undefined;
  }

  /**
   * An environment receiver is structural evidence; a source-defined value or method takes precedence.
   */
  function environment(node: ts.Expression): boolean {
    const value = requestExpression(c, node);
    if (ts.isIdentifier(value) && value.text === "env") {
      const declaration = c.declaration(value);
      return (
        !declaration ||
        ts.isParameter(declaration) ||
        c.imported(value)?.module === "cloudflare:workers"
      );
    }
    return ts.isPropertyAccessExpression(value) && value.name.text === "env" && !c.target(value);
  }

  /**
   * Resolve immutable binding and stub aliases, requiring namespace acquisition for Durable Objects.
   */
  function binding(
    input: ts.Expression,
    call: ts.Node,
    seen = new Set<ts.Node>(),
  ): BindingReference | undefined {
    if (seen.has(input)) return;
    const node = requestExpression(c, input);
    const visited = new Set([...seen, input, node]);
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ["get", "getByName"].includes(node.expression.name.text)
    ) {
      const namespace = binding(node.expression.expression, call, visited);
      if (namespace?.target?.kind === "durable") return { ...namespace, stub: true };
    }
    if (!ts.isPropertyAccessExpression(node) || !environment(node.expression)) return;
    const owner = configurations.get(call.getSourceFile());
    const name = node.name.text;
    if (owner && !owner.bindings.has(name)) return;
    if (!owner && !c.workspace.services.some((service) => service.bindings.includes(name))) return;
    return { name, target: owner?.bindings.get(name), stub: false };
  }

  /**
   * Missing configured RPC destinations remain explicit source-backed boundaries.
   */
  function unresolved(node: ts.CallExpression, label: string, reason: string) {
    const transport =
      ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "fetch"
        ? "http"
        : "rpc";
    const target = c.addNode("boundary", label, node, {
      layer: "unknown",
      runtime: "cloudflare",
      properties: { sourceRole: "reference", protocol: `cloudflare-${transport}`, reason },
    });
    c.addEdge(c.owner(node), target, node, transport, "inferred", "cloudflare-binding", transport);
    c.fragment.unresolved.push({
      from: c.owner(node).id,
      expression: label,
      reason,
      ...c.location(node),
    });
  }

  /**
   * Select HTTP services from caller-owned configuration before considering legacy binding hints.
   */
  function fetchServices(receiver: BindingReference, node: ts.Node) {
    const owner = configurations.get(node.getSourceFile());
    const target = receiver.target;
    return target && !target.environment
      ? c.workspace.services.filter(
          (service) =>
            deployments.some(
              (deployment) =>
                deployment.name === target.service && deployment.root === service.root,
            ) || service.name === target.service,
        )
      : !owner
        ? c.workspace.services.filter((service) => service.bindings.includes(receiver.name))
        : [];
  }

  return {
    id: "cloudflare",
    /**
     * Only configured public strings with runtime environment provenance become static values.
     */
    value: configuredValue,
    /**
     * Exported platform prototype methods expose APIs whose implementations retain source identity.
     */
    prepare() {
      for (const deployment of deployments) {
        if (!deployment.main) continue;
        for (const statement of deployment.main.statements) {
          if (!ts.isExportAssignment(statement) || statement.isExportEquals) continue;
          let value: ts.Expression = statement.expression;
          while (
            ts.isSatisfiesExpression(value) ||
            ts.isAsExpression(value) ||
            ts.isParenthesizedExpression(value)
          )
            value = value.expression;
          const handlers = c.values(value, ["fetch"]);
          for (const event of ["fetch", "scheduled", "queue", "email", "tail", "trace"])
            for (const handler of c.values(value, [event]) ?? []) {
              const target = handler.target ?? c.target(handler.node);
              if (target?.kind === "function")
                addExecutionContext(target, {
                  name: "server",
                  confidence: "resolved",
                  evidence: "cloudflare-event-handler",
                  ...c.location(statement),
                });
            }
          const captured = handlers?.filter(
            (handler) =>
              !handler.absent && (handler.target ?? c.target(handler.node))?.kind === "function",
          );
          const sdk = ts.isCallExpression(value) ? c.dependency(value.expression) : undefined;
          if (!captured?.length && !sdk) continue;
          const api = c.addNode("api", `${deployment.name}.fetch`, statement, {
            id: `cloudflare-http-dispatch:${deployment.root}:${deployment.name}`,
            runtime: "cloudflare",
            layer: "service",
            endpoint: { protocol: "http", method: "ANY", path: "*" },
            properties: {
              sourceRole: "reference",
              display: "detail",
              httpDispatchBoundary: true,
              endpointSelectionKnown: false,
              deployment: deployment.name,
            },
          });
          if (captured?.length)
            for (const handler of captured) {
              for (const target of [api, (handler.target ?? c.target(handler.node))!])
                addExecutionContext(target, {
                  name: "server",
                  confidence: "resolved",
                  evidence: "cloudflare-http-dispatch",
                  ...c.location(statement),
                });
              c.addEdge(
                api,
                (handler.target ?? c.target(handler.node))!,
                statement,
                "call",
                "resolved",
                "cloudflare-http-dispatch",
              );
            }
          else connectHandlers(c, api, [value], "cloudflare-http-dispatch");
        }
        const exports = new Map<string, ts.ClassLikeDeclaration>();
        for (const statement of deployment.main.statements) {
          if (
            ts.isClassDeclaration(statement) &&
            statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
          ) {
            const name = statement.modifiers.some(
              (modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
            )
              ? "default"
              : statement.name?.text;
            if (name) exports.set(name, statement);
          } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
            const definition = classDefinition(statement.expression);
            if (definition) exports.set("default", definition);
          } else if (
            ts.isExportDeclaration(statement) &&
            statement.exportClause &&
            ts.isNamedExports(statement.exportClause)
          )
            for (const item of statement.exportClause.elements) {
              const definition = classDefinition(item.name);
              if (definition) exports.set(item.name.text, definition);
            }
        }
        for (const [entrypoint, definition] of exports) {
          const kind = classKind(definition);
          if (!kind) continue;
          for (const member of definition.members) {
            if (
              !ts.isMethodDeclaration(member) ||
              !member.body ||
              ts.isPrivateIdentifier(member.name) ||
              member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
            )
              continue;
            const method =
              ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
                ? member.name.text
                : undefined;
            if (!method || reserved.has(method)) continue;
            if (
              member.modifiers?.some((modifier) =>
                [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword].includes(
                  modifier.kind,
                ),
              )
            )
              c.fragment.diagnostics.push({
                code: "CLOUDFLARE_TYPE_ONLY_VISIBILITY",
                ...c.location(member),
                message:
                  "TypeScript visibility modifiers do not remove this emitted prototype method; verify runtime RPC visibility.",
              });
            const handler = c.target(member);
            if (!handler) continue;
            addExecutionContext(handler, {
              name: "server",
              confidence: "resolved",
              evidence: "cloudflare-entrypoint",
              ...c.location(member),
            });
            const protocol = method === "fetch" ? "cloudflare-http" : "cloudflare-rpc";
            const node = c.addNode("api", `${entrypoint}.${method}`, member, {
              runtime: "cloudflare",
              layer: "service",
              endpoint: { protocol, method, path: entrypoint },
              properties: {
                extractor: "cloudflare-entrypoint",
                deployment: deployment.name,
                entrypoint,
              },
            });
            c.addEdge(node, handler, member, "call", "resolved", "cloudflare-entrypoint-handler");
            const methods = entries.get(method) ?? [];
            methods.push({ deployment: deployment.name, entrypoint, method, kind, node });
            entries.set(method, methods);
          }
        }
      }
      for (const file of c.files)
        walk(file, (node) => {
          if (
            !ts.isCallExpression(node) ||
            node.arguments.length !== 1 ||
            !ts.isPropertyAccessExpression(node.expression) ||
            node.expression.name.text !== "bind" ||
            c.target(node.expression)
          )
            return;
          const fetch = node.expression.expression;
          if (!ts.isPropertyAccessExpression(fetch) || fetch.name.text !== "fetch") return;
          const receiver = binding(fetch.expression, node);
          const context = binding(node.arguments[0], node);
          if (
            !receiver ||
            !context ||
            receiver.name !== context.name ||
            receiver.stub ||
            receiver.target?.kind === "durable"
          )
            return;
          const services = fetchServices(receiver, node);
          const transport = c.addNode("function", `${receiver.name}.fetch (bound)`, node, {
            runtime: "cloudflare",
            properties: {
              display: "detail",
              sourceRole: "transport",
              transportProtocol: "http",
              ...(services.length === 1 ? { targetServiceId: services[0].id } : {}),
            },
          });
          c.addEdge(
            c.owner(node),
            transport,
            node,
            "reference",
            "inferred",
            "cloudflare-bound-transport",
          );
          boundTransports.add(node);
        });
    },
    /**
     * Caller configuration outranks global binding-name hints and URL-based guesses.
     */
    call(node) {
      if (storage.call(node)) return true;
      if (!valuesPublished) {
        valuesPublished = true;
        for (const file of c.files)
          walk(file, (value) => {
            if (!ts.isPropertyAccessExpression(value)) return;
            const text = configuredValue(value);
            if (text === undefined) return;
            const location = c.location(value);
            c.addNode("function", "Cloudflare public variable", value, {
              id: `cloudflare-value:${location.file}:${location.line}:${location.column}`,
              properties: {
                sourceRole: "reference",
                display: "detail",
                valueType: "string",
                stringValue: text,
                runtimeProvidedInput: true,
              },
            });
          });
      }
      if (boundTransports.has(node)) return true;
      const expression = node.expression;
      if (
        (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) ||
        c.target(expression)
      )
        return;
      const receiver = binding(expression.expression, node);
      if (!receiver) return;
      const key = ts.isElementAccessExpression(expression)
        ? expression.argumentExpression
        : undefined;
      const literal = key && c.value(key);
      const type = key && c.type(key);
      const members = type?.isUnion() ? type.types : type ? [type] : [];
      const methods = ts.isPropertyAccessExpression(expression)
        ? [expression.name.text]
        : literal !== undefined
          ? [literal]
          : members.length && members.every((member) => member.isStringLiteral())
            ? members.map((member) => (member as ts.StringLiteralType).value)
            : [];
      if (!methods.length || methods.length > 16) return;
      return methods
        .map((method) => {
          const target = receiver.target;
          if (target?.kind === "durable" && !receiver.stub) {
            if (["get", "getByName", "idFromName", "idFromString", "newUniqueId"].includes(method))
              return true;
            return;
          }
          const candidates =
            target && !target.environment
              ? (entries.get(method) ?? []).filter(
                  (entry) =>
                    entry.deployment === target.service &&
                    entry.entrypoint === target.entrypoint &&
                    entry.kind === target.kind,
                )
              : [];
          if (candidates.length === 1) {
            c.addEdge(
              c.owner(node),
              candidates[0].node,
              node,
              method === "fetch" ? "http" : "rpc",
              "inferred",
              receiver.stub
                ? method === "fetch"
                  ? "durable-object-fetch"
                  : "durable-object-rpc"
                : method === "fetch"
                  ? "service-binding-fetch"
                  : "service-binding-rpc",
              candidates[0].node.endpoint!.protocol,
            );
            return true;
          }
          if (method === "fetch" && target?.kind !== "durable") {
            const services = fetchServices(receiver, node);
            return addFetchRequest(
              c,
              node,
              "service-binding-fetch",
              services.length === 1 ? services[0].id : undefined,
              services.length === 1 ? undefined : [],
            );
          }
          unresolved(
            node,
            `${receiver.name}.${method}`,
            target?.environment
              ? "cloudflare-environment-not-selected"
              : target === null
                ? "ambiguous-cloudflare-binding"
                : candidates.length > 1
                  ? "ambiguous-cloudflare-entrypoint"
                  : "cloudflare-entrypoint-not-found",
          );
          return true;
        })
        .every(Boolean);
    },
  };
}
