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
import { posix } from "node:path";
import { parse as parseYaml } from "yaml";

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
 * A value read from one of the captured documents, with the document it came from.
 */
interface Located {
  /**
   * The value.
   */
  value: unknown;
  /**
   * Workspace path of the document containing the value, against which references resolve.
   */
  file: string;
  /**
   * JSON Pointer segments leading to the value inside its document.
   */
  pointer: string[];
}

/**
 * Parsed documents by workspace path, with the paths a reference reached.
 */
interface Documents {
  /**
   * Parsed documents by workspace path.
   */
  parsed: Map<string, unknown>;
  /**
   * Documents read through a reference.
   */
  referenced: Set<string>;
}

/**
 * Follow a reference to a pointer in the same document or in another captured document.
 */
function dereference(
  documents: Documents,
  located: Located,
  seen = new Set<string>(),
): Located | undefined {
  const { value } = located;
  if (!record(value) || typeof value.$ref !== "string") return located;
  const [target, fragment = ""] = value.$ref.split("#", 2);
  const file = target
    ? posix.normalize(posix.join(posix.dirname(located.file), target))
    : located.file;
  const key = `${file}#${fragment}`;
  if (seen.has(key) || !documents.parsed.has(file)) return undefined;
  seen.add(key);
  if (file !== located.file) documents.referenced.add(file);
  if (fragment && !fragment.startsWith("/")) return undefined;
  const pointer = fragment
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = documents.parsed.get(file);
  for (const segment of pointer) {
    if (!record(current)) return undefined;
    current = current[segment];
  }
  return dereference(documents, { value: current, file, pointer }, seen);
}

/**
 * Collect declared body members; alternatives contribute every member they may carry.
 */
function schemaMembers(
  documents: Documents,
  value: Located,
  prefix: string,
  required: boolean,
  depth: number,
  seen: Set<unknown>,
  output: Map<string, ProtocolInput>,
): void {
  const resolved = dereference(documents, value);
  const schema = resolved?.value;
  if (!resolved || !record(schema) || depth > maxDepth || seen.has(schema)) return;
  const path = new Set(seen).add(schema);
  /**
   * A nested value of the schema, resolved against the same document.
   */
  const child = (member: unknown) => ({ ...resolved, value: member });
  for (const key of ["allOf", "oneOf", "anyOf"])
    if (Array.isArray(schema[key]))
      for (const item of schema[key] as unknown[])
        schemaMembers(
          documents,
          child(item),
          prefix,
          required && key === "allOf",
          depth,
          path,
          output,
        );
  if (schema.items !== undefined)
    schemaMembers(documents, child(schema.items), prefix, required, depth, path, output);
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
    schemaMembers(documents, child(member), `${full}.`, isRequired, depth + 1, path, output);
  }
}

/**
 * Declared inputs of one operation, merging path-level and operation-level parameters.
 */
function declaredInputs(
  documents: Documents,
  pathItem: Located,
  operation: Located,
): ProtocolInput[] {
  const parameters = new Map<string, ProtocolInput>();
  const swaggerBody = new Map<string, ProtocolInput>();
  for (const owner of [pathItem, operation]) {
    const list = record(owner.value) ? owner.value.parameters : undefined;
    for (const item of Array.isArray(list) ? list : []) {
      const resolved = dereference(documents, { ...owner, value: item });
      const parameter = resolved?.value;
      if (!resolved || !record(parameter) || typeof parameter.name !== "string") continue;
      if (parameter.in === "body") {
        // Swagger 2.0 declares the request body as a parameter with a schema.
        schemaMembers(
          documents,
          { ...resolved, value: parameter.schema },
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
  }
  const body = new Map<string, ProtocolInput>();
  const requestBody = record(operation.value)
    ? dereference(documents, { ...operation, value: operation.value.requestBody })
    : undefined;
  if (requestBody && record(requestBody.value) && record(requestBody.value.content))
    for (const [mediaType, media] of Object.entries(requestBody.value.content))
      if (/[/+]json(?:;|$)/.test(mediaType) && record(media))
        schemaMembers(
          documents,
          { ...requestBody, value: media.schema },
          "",
          requestBody.value.required === true,
          0,
          new Set(),
          body,
        );
  return [...parameters.values(), ...swaggerBody.values(), ...body.values()];
}

/**
 * A key occurrence in the document text.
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
 * Escape text for use inside a regular expression.
 */
function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Locate a key's line in JSON or YAML text so contract nodes link back to their declaration.
 */
function keyLine(text: string, key: string, from: number): KeyPosition {
  const quoted = `(?:"${escape(key)}"|'${escape(key)}'|${escape(key)})`;
  const pattern = new RegExp(`(?:^|[\\s{,])${quoted}\\s*:`, "gm");
  pattern.lastIndex = from;
  const match = pattern.exec(text);
  const position = match ? match.index + match[0].search(/\S/) : from;
  return { line: text.slice(0, position).split("\n").length, offset: position };
}

/**
 * Locate the value a pointer reaches by searching each key after the previous one.
 */
function pointerOffset(text: string, pointer: string[]): number {
  let offset = 0;
  for (const segment of pointer) offset = keyLine(text, segment, offset).offset;
  return offset;
}

/**
 * Convert one OpenAPI document into contract-backed endpoint nodes.
 */
function analyzeDocument(
  file: SourceFile,
  document: Json,
  documents: Documents,
  texts: Map<string, SourceFile>,
  project: Pick<Project, "runtime" | "layer"> | undefined,
  fragment: AnalysisFragment,
): void {
  const paths = record(document.paths) ? document.paths : {};
  let cursor = keyLine(file.text, "paths", 0).offset;
  for (const [path, value] of Object.entries(paths)) {
    if (!path.startsWith("/")) continue;
    const pathLocation = keyLine(file.text, path, cursor);
    cursor = pathLocation.offset;
    const pathItem = dereference(documents, {
      value,
      file: file.path,
      pointer: ["paths", path],
    });
    if (!pathItem || !record(pathItem.value)) continue;
    // A path item in another document declares its operations there.
    const source = pathItem.file === file.path ? file : texts.get(pathItem.file)!;
    const itemOffset =
      pathItem.file === file.path
        ? pathLocation.offset
        : pointerOffset(source.text, pathItem.pointer);
    for (const method of operations) {
      // An operation may be a reference to its declaration, also in another document.
      const declared = dereference(documents, {
        ...pathItem,
        value: pathItem.value[method],
        pointer: [...pathItem.pointer, method],
      });
      const operation = declared?.value;
      if (!declared || !record(operation)) continue;
      const location = keyLine(source.text, method, itemOffset);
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
        file: source.path,
        line: location.line,
        endpoint: {
          protocol: "http",
          method: method.toUpperCase(),
          path,
          inputs: declaredInputs(documents, pathItem, declared),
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
 * Record every captured document a document reaches through references anywhere in it, such as
 * response schemas, so the files that make up one contract count as read.
 */
function collectReferences(documents: Documents, file: string): void {
  const pending = [file];
  const visited = new Set(pending);
  while (pending.length) {
    const current = pending.pop()!;
    const values = [documents.parsed.get(current)];
    while (values.length) {
      const value = values.pop();
      if (Array.isArray(value)) values.push(...value);
      else if (record(value)) {
        if (typeof value.$ref === "string") {
          const target = value.$ref.split("#", 1)[0];
          const path = target && posix.normalize(posix.join(posix.dirname(current), target));
          if (path && documents.parsed.has(path) && !visited.has(path)) {
            visited.add(path);
            documents.referenced.add(path);
            pending.push(path);
          }
        }
        values.push(...Object.values(value));
      }
    }
  }
}

/**
 * Parse a JSON or YAML document, or nothing when the text is not one.
 */
function parseDocument(file: SourceFile): unknown {
  try {
    return /\.ya?ml$/i.test(file.path) ? parseYaml(file.text) : JSON.parse(file.text);
  } catch {
    return undefined;
  }
}

/**
 * OpenAPI documents are read as data; servers and clients are never contacted or executed.
 */
export const openapiAdapter: LanguageAdapter = {
  id: "openapi",
  extensions: [".json", ".yaml", ".yml"],

  /**
   * Claim the JSON and YAML files that declare an OpenAPI or Swagger document with paths, and the
   * captured documents their references read.
   */
  async analyze(context) {
    const fragment = emptyFragment();
    const texts = new Map(context.files.map((file) => [file.path, file]));
    const documents: Documents = { parsed: new Map(), referenced: new Set() };
    for (const file of context.files) {
      const document = parseDocument(file);
      if (document !== undefined) documents.parsed.set(file.path, document);
    }
    for (const file of context.files) {
      const document = documents.parsed.get(file.path);
      if (
        !record(document) ||
        !record(document.paths) ||
        !(typeof document.openapi === "string" || document.swagger === "2.0")
      )
        continue;
      const project = context.projects.find((item) => item.id === file.projectId);
      analyzeDocument(file, document, documents, texts, project, fragment);
      collectReferences(documents, file.path);
      fragment.analyzedFiles.push(file.path);
    }
    for (const file of documents.referenced)
      if (!fragment.analyzedFiles.includes(file)) fragment.analyzedFiles.push(file);
    return fragment;
  },
};
