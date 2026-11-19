import {
  emptyFragment,
  nodeId,
  type AnalysisFragment,
  type GraphNode,
  type LanguageAdapter,
  type Project,
  type ProtocolInput,
  type SourceFile,
} from "flower-code-analysis";

/**
 * HTTP operations an OpenAPI path item can declare.
 */
const operations = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/**
 * Parameter locations OpenAPI declares outside the request body.
 */
const parameterLocations = new Set(["query", "path", "header", "cookie"]);

/**
 * Bound recursion through nested and recursive schemas.
 */
const maxDepth = 8;

/**
 * Decoded JSON object.
 */
type Json = Record<string, unknown>;

/**
 * Guard decoded JSON objects before reading contract members.
 */
function record(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Follow a local JSON Pointer reference inside the same document.
 */
function dereference(document: Json, value: unknown, seen = new Set<string>()): unknown {
  if (!record(value) || typeof value.$ref !== "string") return value;
  const pointer = value.$ref;
  if (!pointer.startsWith("#/") || seen.has(pointer)) return undefined;
  seen.add(pointer);
  let current: unknown = document;
  for (const segment of pointer.slice(2).split("/")) {
    if (!record(current)) return undefined;
    current = current[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return dereference(document, current, seen);
}

/**
 * Collect declared body members; alternatives contribute every member they may carry.
 */
function schemaMembers(
  document: Json,
  value: unknown,
  prefix: string,
  required: boolean,
  depth: number,
  seen: Set<unknown>,
  output: Map<string, ProtocolInput>,
): void {
  const schema = dereference(document, value);
  if (!record(schema) || depth > maxDepth || seen.has(schema)) return;
  const path = new Set(seen).add(schema);
  for (const key of ["allOf", "oneOf", "anyOf"])
    if (Array.isArray(schema[key]))
      for (const item of schema[key] as unknown[])
        schemaMembers(document, item, prefix, required && key === "allOf", depth, path, output);
  if (schema.items !== undefined)
    schemaMembers(document, schema.items, prefix, required, depth, path, output);
  if (!record(schema.properties)) return;
  const requiredNames = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [name, member] of Object.entries(schema.properties)) {
    const full = `${prefix}${name}`;
    const isRequired = required && requiredNames.has(name);
    const previous = output.get(full);
    output.set(full, {
      location: "body",
      name: full,
      required: (previous?.required ?? true) && isRequired,
    });
    schemaMembers(document, member, `${full}.`, isRequired, depth + 1, path, output);
  }
}

/**
 * Declared inputs of one operation, merging path-level and operation-level parameters.
 */
function declaredInputs(document: Json, pathItem: Json, operation: Json): ProtocolInput[] {
  const parameters = new Map<string, ProtocolInput>();
  const swaggerBody = new Map<string, ProtocolInput>();
  for (const list of [pathItem.parameters, operation.parameters])
    for (const item of Array.isArray(list) ? list : []) {
      const parameter = dereference(document, item);
      if (!record(parameter) || typeof parameter.name !== "string") continue;
      if (parameter.in === "body") {
        // Swagger 2.0 declares the request body as a parameter with a schema.
        schemaMembers(
          document,
          parameter.schema,
          "",
          parameter.required === true,
          0,
          new Set(),
          swaggerBody,
        );
        continue;
      }
      if (typeof parameter.in !== "string" || !parameterLocations.has(parameter.in)) continue;
      parameters.set(`${parameter.in}\u0000${parameter.name}`, {
        location: parameter.in,
        name: parameter.name,
        required: parameter.required === true || parameter.in === "path",
      });
    }
  const body = new Map<string, ProtocolInput>();
  const requestBody = dereference(document, operation.requestBody);
  if (record(requestBody) && record(requestBody.content))
    for (const [mediaType, media] of Object.entries(requestBody.content))
      if (/[/+]json(?:;|$)/.test(mediaType) && record(media))
        schemaMembers(
          document,
          media.schema,
          "",
          requestBody.required === true,
          0,
          new Set(),
          body,
        );
  return [...parameters.values(), ...swaggerBody.values(), ...body.values()];
}

/**
 * A JSON key occurrence in the document text.
 */
interface KeyPosition {
  /**
   * One-based line of the key.
   */
  line: number;

  /**
   * UTF-16 offset of the key, used to search nested keys after it.
   */
  offset: number;
}

/**
 * Locate a JSON key's line so contract nodes link back to their declaration.
 */
function keyLine(text: string, key: string, from: number): KeyPosition {
  const offset = text.indexOf(`${JSON.stringify(key)}`, from);
  const position = offset < 0 ? from : offset;
  return { line: text.slice(0, position).split("\n").length, offset: position };
}

/**
 * Convert one OpenAPI document into contract-backed endpoint nodes.
 */
function analyzeDocument(
  file: SourceFile,
  document: Json,
  project: Pick<Project, "runtime" | "layer"> | undefined,
  fragment: AnalysisFragment,
): void {
  const paths = record(document.paths) ? document.paths : {};
  let cursor = keyLine(file.text, "paths", 0).offset;
  for (const [path, value] of Object.entries(paths)) {
    const pathItem = dereference(document, value);
    if (!record(pathItem) || !path.startsWith("/")) continue;
    const pathLocation = keyLine(file.text, path, cursor);
    cursor = pathLocation.offset;
    for (const method of operations) {
      const operation = pathItem[method];
      if (!record(operation)) continue;
      const location = keyLine(file.text, method, pathLocation.offset);
      const label = `${method.toUpperCase()} ${path}`;
      const node: GraphNode = {
        id: nodeId("api", file.path, location.line, label),
        kind: "api",
        label,
        projectId: file.projectId,
        serviceId: file.serviceId,
        language: "openapi",
        runtime: project?.runtime ?? "http",
        layer: project?.layer ?? "service",
        file: file.path,
        line: location.line,
        endpoint: {
          protocol: "http",
          method: method.toUpperCase(),
          path,
          inputs: declaredInputs(document, pathItem, operation),
        },
        properties: {
          sourceRole: "contract",
          implementationCaptured: false,
          ...(typeof operation.operationId === "string"
            ? { operationId: operation.operationId }
            : {}),
          ...(operation.deprecated === true ? { deprecated: true } : {}),
        },
      };
      fragment.nodes.push(node);
    }
  }
}

/**
 * OpenAPI documents are read as data; servers and clients are never contacted or executed.
 */
export const openapiAdapter: LanguageAdapter = {
  id: "openapi",
  extensions: [".json"],

  /**
   * Claim only JSON files that declare an OpenAPI or Swagger document with paths.
   */
  async analyze(context) {
    const fragment = emptyFragment();
    for (const file of context.files) {
      let document: unknown;
      try {
        document = JSON.parse(file.text);
      } catch {
        continue;
      }
      if (
        !record(document) ||
        !record(document.paths) ||
        !(typeof document.openapi === "string" || document.swagger === "2.0")
      )
        continue;
      const project = context.projects.find((item) => item.id === file.projectId);
      analyzeDocument(file, document, project, fragment);
      fragment.analyzedFiles.push(file.path);
    }
    return fragment;
  },
};
