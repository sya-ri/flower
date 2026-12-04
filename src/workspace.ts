import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, matchesGlob, relative, resolve, sep } from "node:path";
import type { Diagnostic, GraphLayer, Layer, NodeKind, Project, Service } from "./model.ts";
import { nodeKinds } from "./model.ts";
import type { AnalysisContext, SourceFile } from "./analysis-types.ts";

/**
 * Add-ons are explicit executable arrays, never shell strings.
 */
export interface AddonConfig {
  /**
   * Analyzer namespace also used to disable the configured add-on.
   */
  id: string;

  /**
   * Executable followed by literal arguments, never interpreted by a shell.
   */
  command: string[];

  /**
   * File extensions, including their leading dots, assigned to the analyzer.
   */
  extensions: string[];

  /**
   * Request optional ownership and exclusion hints from the add-on before discovery.
   */
  discovery?: boolean;

  /**
   * Time limit in milliseconds for each executable discovery or analysis request.
   */
  timeoutMs?: number;

  /**
   * Maximum encoded response size for discovery and analysis.
   */
  maxResponseBytes?: number;
}

/**
 * Roots and identities are declarative; no analyzed project configuration is executed.
 */
export interface ResolverConfig {
  /**
   * Protocol claimed by this resolver executable.
   */
  protocol: string;
  /**
   * Trusted executable and literal arguments for batch destination resolution.
   */
  command: string[];
}

/**
 * Declarative source ownership, add-ons, and input selection independent of language.
 */
export interface FlowerConfig {
  /**
   * Architectural lane names and horizontal depths, independent of runtime and protocol.
   */
  layers?: GraphLayer[];

  /**
   * Ordered placement overrides; the last matching rule wins after project placement.
   */
  layerRules?: {
    /**
     * Destination layer defined in the same configuration.
     */
    layer: string;

    /**
     * Optional source-project root restricting this placement rule.
     */
    project?: string;

    /**
     * Optional graph role, allowing resources to occupy independently chosen lanes.
     */
    kind?: NodeKind;

    /**
     * Optional node properties that must all be equal, such as the `database` of a store.
     */
    properties?: Record<string, string | number | boolean>;
  }[];
  /**
   * Protocol resolvers executed after every analyzer has contributed its evidence.
   */
  resolvers?: ResolverConfig[];
  /**
   * Human-readable name used to identify this source or deployment scope.
   */
  name?: string;

  /**
   * Additional workspace-relative glob patterns excluded from discovery.
   */
  exclude?: string[];

  /**
   * Exact workspace-relative source files to include even when Git ignores generated inputs.
   */
  includeFiles?: string[];

  /**
   * Include test inputs normally excluded during discovery.
   */
  includeTests?: boolean;

  /**
   * Largest source file read during discovery, in bytes; large generated contracts can raise it.
   */
  maxFileBytes?: number;

  /**
   * Additional workspace-relative globs for test sources, ignored when tests are included.
   */
  testPatterns?: string[];

  /**
   * Add the project roots analyzers discover, such as package manifests, to the configured ones.
   * False keeps only the configured projects; discovered sources still belong to the deepest one.
   */
  discoverProjects?: boolean;

  /**
   * Explicit project roots and optional execution metadata.
   */
  projects?: {
    /**
     * Ownership scope relative to the analyzed workspace root.
     */
    root: string;

    /**
     * Human-readable name used to identify this source or deployment scope.
     */
    name?: string;

    /**
     * Execution-environment label supplied by discovery or the analyzer.
     */
    runtime?: string;

    /**
     * Architectural placement independent of the runtime's display name.
     */
    layer?: Layer;
  }[];

  /**
   * Deployment roots, protocol addresses, and dependency bindings.
   */
  services?: {
    /**
     * Ownership scope relative to the analyzed workspace root.
     */
    root: string;

    /**
     * Human-readable name used to identify this source or deployment scope.
     */
    name: string;

    /**
     * Known entry addresses grouped by protocol for destination matching.
     */
    addresses?: Record<string, string[]>;

    /**
     * Dependency binding names that identify this service at a call site.
     */
    bindings?: string[];
  }[];

  /**
   * Workspace-relative globs of files a code generator writes but that stay analyzed, such as
   * GraphQL operation bindings; their nodes carry `generatedSource: true`.
   */
  generated?: string[];

  /**
   * Callers outside the analyzed sources, such as a native app or a payment provider's callback,
   * and the routes they request, as `METHOD /path/**` or `/path/**` globs.
   */
  externalCallers?: {
    /**
     * Name of the outside caller recorded on each route it requests.
     */
    name: string;

    /**
     * Route globs matched against `METHOD path`, or against the path alone when no method is given.
     */
    routes: string[];
  }[];

  /**
   * Configured executable analyzers that run only when explicitly allowed.
   */
  addons?: AddonConfig[];

  /**
   * Analyzer identifiers to suppress while composing the analysis pipeline.
   */
  disabledAnalyzers?: string[];
}

/**
 * The scanner reports limitations alongside the exact source inputs.
 */
export interface Workspace extends AnalysisContext {
  /**
   * Display name selected from configuration or the analyzed directory.
   */
  name: string;

  /**
   * Discovery, parsing, and coverage limitations needed to interpret results.
   */
  diagnostics: Diagnostic[];

  /**
   * Validated discovery and analyzer configuration loaded for this workspace.
   */
  config: FlowerConfig;
}

/**
 * Normalize identities once for Windows and POSIX consumers.
 */
export function portable(path: string): string {
  return path.split(sep).join("/");
}

/**
 * Match ownership by path segments rather than similarly named prefixes.
 */
export function within(path: string, root: string): boolean {
  return root === "." || path === root || path.startsWith(`${root}/`);
}

/**
 * Refuse roots escaping the analyzed checkout, including absolute config paths.
 */
function configRoot(root: string): string {
  const value = root.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "") || ".";
  if (isAbsolute(root) || /^[A-Za-z]:/.test(root) || value.split("/").includes(".."))
    throw new Error(`Root must stay inside the workspace: ${root}`);
  return value;
}

/**
 * Runtime validation keeps malformed repository configuration out of discovery.
 */
export function parseConfig(input: unknown): FlowerConfig {
  /**
   * Guard decoded configuration before accessing any options.
   */
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

  /**
   * Accept nonempty strings for command arguments, globs, and configuration identifiers.
   */
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
  if (!object(input)) throw new Error("flower.config.json must be an object");
  if (
    (input.name !== undefined && typeof input.name !== "string") ||
    (input.exclude !== undefined && !strings(input.exclude)) ||
    (input.generated !== undefined && !strings(input.generated)) ||
    (input.testPatterns !== undefined && !strings(input.testPatterns)) ||
    (input.includeFiles !== undefined && !strings(input.includeFiles)) ||
    (input.includeTests !== undefined && typeof input.includeTests !== "boolean") ||
    (input.discoverProjects !== undefined && typeof input.discoverProjects !== "boolean") ||
    (input.externalCallers !== undefined &&
      (!Array.isArray(input.externalCallers) ||
        !input.externalCallers.every(
          (item) =>
            object(item) &&
            typeof item.name === "string" &&
            item.name.length > 0 &&
            strings(item.routes) &&
            item.routes.length > 0,
        ))) ||
    (input.maxFileBytes !== undefined &&
      (!Number.isSafeInteger(input.maxFileBytes) || (input.maxFileBytes as number) <= 0))
  )
    throw new Error("Invalid FLOWer config");
  if (
    input.projects !== undefined &&
    (!Array.isArray(input.projects) ||
      !input.projects.every(
        (item) =>
          object(item) &&
          typeof item.root === "string" &&
          (item.name === undefined || typeof item.name === "string") &&
          (item.runtime === undefined || typeof item.runtime === "string") &&
          (item.layer === undefined || (typeof item.layer === "string" && item.layer.length > 0)),
      ))
  )
    throw new Error("Invalid project configuration");
  if (
    input.services !== undefined &&
    (!Array.isArray(input.services) ||
      !input.services.every(
        (item) =>
          object(item) &&
          typeof item.root === "string" &&
          typeof item.name === "string" &&
          item.name.length > 0 &&
          (item.addresses === undefined ||
            (object(item.addresses) && Object.values(item.addresses).every(strings))) &&
          (item.bindings === undefined || strings(item.bindings)),
      ))
  )
    throw new Error("Invalid service configuration");
  if (
    input.addons !== undefined &&
    (!Array.isArray(input.addons) ||
      !input.addons.every(
        (item) =>
          object(item) &&
          typeof item.id === "string" &&
          strings(item.command) &&
          item.command.length > 0 &&
          strings(item.extensions) &&
          (item.discovery === undefined || typeof item.discovery === "boolean") &&
          (item.timeoutMs === undefined ||
            (typeof item.timeoutMs === "number" &&
              Number.isInteger(item.timeoutMs) &&
              item.timeoutMs > 0 &&
              item.timeoutMs <= 2_147_483_647)) &&
          (item.maxResponseBytes === undefined ||
            (typeof item.maxResponseBytes === "number" &&
              Number.isSafeInteger(item.maxResponseBytes) &&
              item.maxResponseBytes > 0)) &&
          item.extensions.every((extension) => /^\.[\w]+$/.test(extension)),
      ))
  )
    throw new Error("Invalid add-on configuration");
  if (input.disabledAnalyzers !== undefined && !strings(input.disabledAnalyzers))
    throw new Error("Invalid disabledAnalyzers");
  if (
    input.resolvers !== undefined &&
    (!Array.isArray(input.resolvers) ||
      !input.resolvers.every(
        (item) =>
          object(item) &&
          typeof item.protocol === "string" &&
          strings(item.command) &&
          item.command.length > 0,
      ))
  )
    throw new Error("Invalid resolver configuration");
  const config = input as FlowerConfig;
  if (config.includeFiles) config.includeFiles = config.includeFiles.map(configRoot);
  if (
    input.layers !== undefined &&
    (!Array.isArray(input.layers) ||
      !input.layers.every(
        (item) =>
          object(item) &&
          typeof item.id === "string" &&
          item.id.length > 0 &&
          typeof item.name === "string" &&
          Number.isSafeInteger(item.depth) &&
          (item.depth as number) >= 0,
      ) ||
      new Set(input.layers.map((item) => item.id)).size !== input.layers.length)
  )
    throw new Error("Invalid layer configuration");
  const layerIds = new Set(config.layers?.map((item) => item.id));
  if (
    input.layerRules !== undefined &&
    (!Array.isArray(input.layerRules) ||
      !input.layerRules.every(
        (item) =>
          object(item) &&
          layerIds.has(item.layer as string) &&
          (item.project === undefined || typeof item.project === "string") &&
          (item.kind === undefined || nodeKinds.includes(item.kind as NodeKind)) &&
          (item.properties === undefined ||
            (object(item.properties) &&
              Object.values(item.properties).every((value) =>
                ["string", "number", "boolean"].includes(typeof value),
              ))),
      ))
  )
    throw new Error("Invalid layer placement rules");
  if (
    config.layers?.length &&
    config.projects?.some((item) => item.layer && !layerIds.has(item.layer))
  )
    throw new Error("Project refers to an undefined layer");
  for (const rule of config.layerRules ?? [])
    if (rule.project !== undefined) rule.project = configRoot(rule.project);
  for (const item of [...(config.projects ?? []), ...(config.services ?? [])])
    item.root = configRoot(item.root);
  for (const [label, values] of [
    ["project roots", config.projects?.map((item) => item.root)],
    ["service roots", config.services?.map((item) => item.root)],
    ["service names", config.services?.map((item) => item.name)],
    ["add-on IDs", config.addons?.map((item) => item.id)],
  ] as const) {
    if (values && new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`);
  }
  return config;
}

/**
 * Apply repository exclusions to both discovered paths and explicitly included files.
 */
export function workspacePathExcluded(path: string, exclude: readonly string[]): boolean {
  if (path.split("/").includes(".git")) return true;
  for (let candidate = path; candidate;) {
    if (exclude.some((pattern) => matchesGlob(candidate, pattern))) return true;
    const parent = candidate.lastIndexOf("/");
    candidate = parent < 0 ? "" : candidate.slice(0, parent);
  }
  return false;
}

/**
 * Prefer Git's own ignore handling; directory fallback never follows symlinks.
 */
export async function listWorkspacePaths(
  root: string,
  diagnostics: Diagnostic[] = [],
  exclude: readonly string[] = [],
): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { maxBuffer: 32 * 1024 * 1024, windowsHide: true },
    );
    return [...new Set(stdout.split("\0").filter(Boolean))]
      .filter((path) => !workspacePathExcluded(path, exclude))
      .sort();
  } catch {
    diagnostics.push({
      code: "NO_GIT_INDEX",
      message: "Not a Git worktree; using directory discovery.",
    });
    const paths: string[] = [];
    const pending = [""];
    const excludedDirectories = new Set([".git"]);
    const patterns: string[] = [];
    for (const pattern of exclude) {
      const directory = /^\*\*\/([\w.-]+)\/\*\*$/.exec(pattern)?.[1];
      if (directory) excludedDirectories.add(directory);
      else patterns.push(pattern);
    }
    const directoryPatterns = patterns
      .filter((pattern) => pattern.endsWith("/**"))
      .map((pattern) => pattern.slice(0, -3));
    while (pending.length) {
      const path = pending.pop()!;
      for (const entry of await readdir(resolve(root, path), { withFileTypes: true })) {
        const child = path ? `${path}/${entry.name}` : entry.name;
        if (excludedDirectories.has(entry.name) && (entry.isDirectory() || entry.name === ".git"))
          continue;
        if (patterns.some((pattern) => matchesGlob(child, pattern))) continue;
        if (entry.isDirectory() && directoryPatterns.some((pattern) => matchesGlob(child, pattern)))
          continue;
        if (entry.isDirectory()) pending.push(child);
        else if (entry.isFile()) paths.push(child);
      }
    }
    return paths.sort();
  }
}

/**
 * Read only the tool's declarative configuration; never execute target configuration.
 */
export async function loadConfig(root: string): Promise<FlowerConfig> {
  try {
    return parseConfig(JSON.parse(await readFile(resolve(root, "flower.config.json"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/**
 * Capture explicitly selected source inputs and assign configured ownership scopes.
 */
export async function discover(
  rootPath: string,
  configInput?: FlowerConfig,
  extensions?: readonly string[],
): Promise<Workspace> {
  const root = await realpath(resolve(rootPath));
  const diagnostics: Diagnostic[] = [];
  const config = parseConfig(configInput ?? (await loadConfig(root)));
  const patterns = [...(config.exclude ?? [])];
  const maxFileBytes = config.maxFileBytes ?? 1024 * 1024;
  if (!config.includeTests)
    patterns.push(
      "**/*.test.*",
      "**/*.spec.*",
      "**/test/**",
      "**/tests/**",
      "**/*-tests/**",
      "**/__tests__/**",
      "**/e2e/**",
      "**/fixtures/**",
      ...(config.testPatterns ?? []),
    );
  const paths = [
    ...new Set([
      ...(await listWorkspacePaths(root, diagnostics, patterns)).filter(
        (path) => !path.split("/").some((part) => part.startsWith(".")),
      ),
      ...(config.includeFiles ?? []).filter((path) => !workspacePathExcluded(path, patterns)),
    ]),
  ]
    .map(portable)
    .sort();
  const scopes = new Map((config.projects ?? []).map((project) => [project.root, project]));
  if (!scopes.has(".")) scopes.set(".", { root: "." });
  const projects: Project[] = [...scopes.values()].map((scope) => ({
    id: "project:" + scope.root,
    name: scope.name ?? basename(scope.root === "." ? root : scope.root),
    root: scope.root,
    runtime: scope.runtime ?? "unknown",
    layer: scope.layer ?? "unknown",
  }));
  /**
   * Rank the workspace root below every nested ownership scope.
   */
  const scopeSize = (path: string) => (path === "." ? 0 : path.length);

  /**
   * Assign a path to the deepest matching source-project root.
   */
  const owner = (path: string) =>
    projects
      .filter((item) => within(path, item.root))
      .sort((a, b) => scopeSize(b.root) - scopeSize(a.root))[0]!;
  const configuredServices: Service[] = (config.services ?? []).map((item) => ({
    id: `service:${item.name}`,
    name: item.name,
    root: item.root,
    projectId: owner(item.root).id,
    addresses: item.addresses ?? {},
    bindings: item.bindings ?? [],
  }));
  const services = [...configuredServices];
  for (const project of projects)
    if (!configuredServices.some((service) => within(project.root, service.root)))
      services.push({
        id: `service:default:${project.root}`,
        name: project.name,
        root: project.root,
        projectId: project.id,
        addresses: {},
        bindings: [],
      });
  const files: SourceFile[] = [];
  for (const path of paths) {
    if (extensions?.length && !extensions.includes(extname(path).toLowerCase())) continue;
    const absolute = resolve(root, path);
    try {
      const actual = await realpath(absolute);
      const local = portable(relative(root, actual));
      if (local.startsWith("../") || isAbsolute(local)) {
        diagnostics.push({
          code: "OUTSIDE_ROOT",
          message: "Skipped source outside the analyzed root",
          file: path,
        });
        continue;
      }
      if ((await stat(absolute)).size > maxFileBytes) {
        diagnostics.push({
          code: "FILE_TOO_LARGE",
          message: `Skipped source larger than ${maxFileBytes} bytes; raise maxFileBytes to include it`,
          file: path,
        });
        continue;
      }
      const contents = await readFile(absolute, "utf8");
      if (contents.includes("\0")) continue;
      const project = owner(path);
      const service = services
        .filter((item) => within(path, item.root))
        .sort((a, b) => scopeSize(b.root) - scopeSize(a.root))[0]!;
      files.push({
        path,
        absolute,
        text: contents,
        projectId: project.id,
        serviceId: service.id,
      });
    } catch (error) {
      diagnostics.push({
        code: "SOURCE_READ",
        message: (error as NodeJS.ErrnoException).code ?? "Source read failed",
        file: path,
      });
    }
  }
  return {
    root,
    name: config.name ?? basename(root),
    files,
    projects,
    services,
    diagnostics,
    config,
  };
}
