import { extname, posix } from "node:path";
import { discover, loadConfig, parseConfig, type FlowerConfig } from "./workspace.ts";
import { executableAddon } from "./addon.ts";
import { configuredResolvers } from "./addon-runtime.ts";
import { applyNodeContexts, propagateExecutionContexts } from "./execution.ts";
import { linkRequests, type RequestResolver } from "./link.ts";
import { parseSnapshot, type Snapshot } from "./model.ts";
import type { BoundaryRequest, LanguageAdapter } from "./analysis-types.ts";
import { captureProvenance, mergeCapturedInputs, verifyCapturedInputs } from "./provenance.ts";
import { validCapturedInput } from "./provenance-model.ts";

/**
 * Applications may supply in-process adapters or trust explicit executable add-ons.
 */
export interface AnalyzeOptions {
  /**
   * Optional declarative discovery settings supplied instead of loading the root configuration.
   */
  config?: FlowerConfig;

  /**
   * Language analyzers supplied by the caller and executed before configured add-ons.
   */
  adapters?: LanguageAdapter[];

  /**
   * Protocol-specific rules used after language analyzers have contributed their facts.
   */
  resolvers?: RequestResolver[];

  /**
   * Explicit permission to execute commands declared in repository configuration.
   */
  allowAddons?: boolean;

  /**
   * Include captured source bodies in the returned snapshot when explicitly requested.
   */
  details?: boolean;

  /**
   * Receives discovery and analyzer milestones without altering the resulting snapshot.
   */
  onProgress?: (message: string) => void;
}

/**
 * Append without spreading, since a large fragment exceeds the engine's argument limit.
 */
function append<T>(target: T[], items: readonly T[]) {
  for (const item of items) target.push(item);
}

/**
 * Coordinate discovery, language adapters and protocol resolvers without web assumptions.
 */
export async function analyze(root: string, options: AnalyzeOptions = {}): Promise<Snapshot> {
  const config = parseConfig(options.config ?? (await loadConfig(root)));
  if ((config.addons?.length || config.resolvers?.length) && !options.allowAddons)
    throw new Error("Executable add-ons require --allow-addons (review flower.config.json first)");
  const adapters = [
    ...(options.adapters ?? []),
    ...(config.addons ?? []).map(executableAddon),
  ].filter((adapter) => !config.disabledAnalyzers?.includes(adapter.id));
  if (new Set(adapters.map((adapter) => adapter.id)).size !== adapters.length)
    throw new Error("Duplicate analyzer ID");
  options.onProgress?.("Discovering workspace inputs");
  const hints = await Promise.all(
    adapters.map((adapter) => adapter.discover?.(root, config.exclude)),
  );
  const scopes = new Map(
    (config.discoverProjects === false ? [] : hints.flatMap((hint) => hint?.projects ?? [])).map(
      (project) => [project.root, project],
    ),
  );
  for (const project of config.projects ?? []) scopes.set(project.root, project);
  const extensions = [...new Set(adapters.flatMap((adapter) => [...adapter.extensions]))].sort();
  const exclude = [...hints.flatMap((hint) => hint?.exclude ?? []), ...(config.exclude ?? [])];
  const testPatterns = [
    ...hints.flatMap((hint) => hint?.testPatterns ?? []),
    ...(config.testPatterns ?? []),
  ];
  const workspace = await discover(
    root,
    {
      ...config,
      projects: [...scopes.values()],
      exclude,
      testPatterns,
    },
    extensions,
  );
  const snapshot: Snapshot = {
    provenance: await captureProvenance(
      workspace,
      config,
      {
        extensions,
        exclude: config.includeTests ? exclude : [...exclude, ...testPatterns],
        includeFiles: config.includeFiles ?? [],
        includeTests: config.includeTests ?? false,
        ...(config.maxFileBytes !== undefined ? { maxFileBytes: config.maxFileBytes } : {}),
      },
      adapters,
    ),
    schemaVersion: 1,
    project: workspace.name,
    projects: workspace.projects,
    ...(config.layers ? { layers: config.layers } : {}),
    services: workspace.services,
    nodes: [],
    edges: [],
    diagnostics: [...workspace.diagnostics],
    unresolved: [],
    callBoundaries: [],
    coverage: { files: workspace.files.length, analyzed: 0, languages: {} },
  };
  const requests: BoundaryRequest[] = [];
  const analyzed = new Set<string>();
  const claimed = new Set<string>();
  for (const adapter of adapters) {
    const files = workspace.files.filter((file) =>
      adapter.extensions.includes(extname(file.path).toLowerCase()),
    );
    if (!files.length) continue;
    for (const file of files) claimed.add(file.path);
    options.onProgress?.(`Analyzing ${files.length} file(s) with ${adapter.id}`);
    const fragment = await adapter.analyze({
      exclude: config.exclude,
      onProgress: options.onProgress,
      root: workspace.root,
      files,
      projects: workspace.projects,
      services: workspace.services,
      previous: { nodes: [...snapshot.nodes], edges: [...snapshot.edges] },
    });
    append(snapshot.nodes, fragment.nodes);
    applyNodeContexts(snapshot.nodes, fragment.nodeContexts);
    if (fragment.inputs) {
      if (!Array.isArray(fragment.inputs) || !fragment.inputs.every(validCapturedInput))
        throw new Error("Invalid analyzer input fingerprints");
      mergeCapturedInputs(snapshot.provenance!, fragment.inputs);
    }
    append(snapshot.edges, fragment.edges);
    append(snapshot.diagnostics, fragment.diagnostics);
    append(snapshot.unresolved, fragment.unresolved);
    if (fragment.callBoundaries) append(snapshot.callBoundaries!, fragment.callBoundaries);
    append(requests, fragment.requests);
    for (const file of fragment.analyzedFiles) analyzed.add(file);
  }
  for (const file of workspace.files) {
    if (!analyzed.has(file.path))
      snapshot.diagnostics.push({
        code: claimed.has(file.path) ? "NOT_ANALYZED" : "NO_ANALYZER",
        message: claimed.has(file.path)
          ? "Analyzer did not return analysis for this file"
          : `No analyzer claimed ${extname(file.path)}`,
        file: file.path,
      });
    else {
      const language = extname(file.path).toLowerCase();
      snapshot.coverage.languages[language] = (snapshot.coverage.languages[language] ?? 0) + 1;
    }
  }
  snapshot.coverage.analyzed = analyzed.size;
  options.onProgress?.(`Linking ${requests.length} boundary request(s)`);
  linkRequests(snapshot, requests, [
    ...(options.resolvers ?? []),
    ...(await configuredResolvers(config.resolvers ?? [], root, snapshot, requests)),
  ]);
  // Routes that outside callers request are entry points even without a caller in the sources.
  for (const node of snapshot.nodes) {
    if (node.kind !== "api" || !node.endpoint?.path) continue;
    const route = `${node.endpoint.method ?? ""} ${node.endpoint.path}`.trim();
    const callers = (config.externalCallers ?? [])
      .filter((caller) =>
        caller.routes.some((pattern) =>
          /^[A-Z]+ /.test(pattern)
            ? posix.matchesGlob(route, pattern)
            : posix.matchesGlob(node.endpoint!.path, pattern),
        ),
      )
      .map((caller) => caller.name);
    if (callers.length)
      node.properties = { ...node.properties, externalCallers: callers.join(", ") };
  }
  // Files a code generator writes stay analyzed; their nodes say so.
  for (const node of snapshot.nodes)
    if (node.file && config.generated?.some((pattern) => posix.matchesGlob(node.file!, pattern)))
      node.properties = { ...node.properties, generatedSource: true };
  snapshot.nodes.sort((a, b) => a.id.localeCompare(b.id));
  const owners = new Map(snapshot.projects.map((item) => [item.id, item]));
  const definedLayers = new Set(config.layers?.map((item) => item.id));
  for (const node of snapshot.nodes) {
    const owner = owners.get(node.projectId);
    if (
      owner?.layer &&
      definedLayers.has(owner.layer) &&
      node.properties?.sourceRole !== "reference"
    )
      node.layer = owner.layer;
    for (const rule of config.layerRules ?? [])
      if (
        (!rule.project || rule.project === owner?.root) &&
        (!rule.kind || rule.kind === node.kind) &&
        Object.entries(rule.properties ?? {}).every(
          ([key, value]) => node.properties?.[key] === value,
        )
      )
        node.layer = rule.layer;
  }
  const edges = new Map<string, Snapshot["edges"][number]>();
  for (const edge of snapshot.edges) {
    const previous = edges.get(edge.id);
    if (
      previous &&
      [
        "from",
        "to",
        "kind",
        "file",
        "line",
        "column",
        "endLine",
        "endColumn",
        "confidence",
        "evidence",
      ].some((key) => previous[key as keyof typeof previous] !== edge[key as keyof typeof edge])
    )
      throw new Error(`Conflicting edge identity: ${edge.id}`);
    if (
      previous &&
      ["protocol", "relation", "executes", "executionContexts", "invocation"].some(
        (key) =>
          previous[key as keyof typeof previous] !== undefined &&
          edge[key as keyof typeof edge] !== undefined &&
          JSON.stringify(previous[key as keyof typeof previous]) !==
            JSON.stringify(edge[key as keyof typeof edge]),
      )
    )
      throw new Error(`Conflicting edge metadata: ${edge.id}`);
    edges.set(edge.id, {
      ...previous,
      ...edge,
      protocol: edge.protocol ?? previous?.protocol,
      relation: edge.relation ?? previous?.relation,
      executes: edge.executes ?? previous?.executes,
      invocation: edge.invocation ?? previous?.invocation,
      executionContexts: edge.executionContexts ?? previous?.executionContexts,
    });
  }
  const occurrences = new Set(
    [...snapshot.edges, ...requests, ...snapshot.callBoundaries!].map((item) =>
      [
        item.from,
        item.file,
        item.line,
        item.column ?? 0,
        item.endLine ?? item.line,
        item.endColumn ?? 0,
      ].join(":"),
    ),
  );
  const unresolved = new Map(
    snapshot.unresolved
      .filter(
        (item) =>
          !item.fallback ||
          !occurrences.has(
            [
              item.from,
              item.file,
              item.line,
              item.column ?? 0,
              item.endLine ?? item.line,
              item.endColumn ?? 0,
            ].join(":"),
          ),
      )
      .map((item) => [
        [item.from, item.file, item.line, item.column ?? 0, item.expression, item.reason].join(":"),
        item,
      ]),
  );
  snapshot.unresolved = [...unresolved.values()];
  snapshot.callBoundaries = [
    ...new Map(snapshot.callBoundaries!.map((item) => [JSON.stringify(item), item])).values(),
  ];
  snapshot.diagnostics = [
    ...new Map(snapshot.diagnostics.map((item) => [JSON.stringify(item), item])).values(),
  ];
  snapshot.edges = [...edges.values()].sort((a, b) => a.id.localeCompare(b.id));
  propagateExecutionContexts(snapshot);
  if (options.details)
    snapshot.sources = Object.fromEntries(
      workspace.files
        .filter((file) => analyzed.has(file.path))
        .map((file) => [file.path, file.text]),
    );
  await verifyCapturedInputs(workspace.root, snapshot.provenance!);
  return parseSnapshot(snapshot);
}
