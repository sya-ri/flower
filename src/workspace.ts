import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  matchesGlob,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Diagnostic, Layer, Project, Service } from "./model.ts";
import type { AnalysisContext, SourceFile } from "./adapters/types.ts";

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
}

/**
 * Roots and identities are declarative; no analyzed project configuration is executed.
 */
export interface FlowerConfig {
  /**
   * Human-readable name used to identify this source or deployment scope.
   */
  name?: string;

  /**
   * Additional workspace-relative glob patterns excluded from discovery.
   */
  exclude?: string[];

  /**
   * Include test and Storybook sources normally excluded during discovery.
   */
  includeTests?: boolean;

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
    (input.includeTests !== undefined && typeof input.includeTests !== "boolean")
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
          (item.layer === undefined ||
            ["client", "service", "data", "external", "local", "unknown"].includes(
              item.layer as string,
            )),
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
          item.extensions.every((extension) => /^\.[\w]+$/.test(extension)),
      ))
  )
    throw new Error("Invalid add-on configuration");
  if (input.disabledAnalyzers !== undefined && !strings(input.disabledAnalyzers))
    throw new Error("Invalid disabledAnalyzers");
  const config = input as FlowerConfig;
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
 * Prefer Git's own ignore handling; directory fallback never follows symlinks.
 */
async function listFiles(root: string, diagnostics: Diagnostic[]): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { maxBuffer: 32 * 1024 * 1024, windowsHide: true },
    );
    return [...new Set(stdout.split("\0").filter(Boolean))].sort();
  } catch {
    diagnostics.push({
      code: "NO_GIT_INDEX",
      message: "Not a Git worktree; using directory discovery with built-in excludes.",
    });
    const paths: string[] = [];
    const pending = [""];
    while (pending.length) {
      const path = pending.pop()!;
      for (const entry of await readdir(resolve(root, path), { withFileTypes: true })) {
        if (
          entry.name.startsWith(".") ||
          [
            "node_modules",
            "dist",
            "build",
            "vendor",
            "target",
            "__pycache__",
            "prototype",
          ].includes(entry.name)
        )
          continue;
        const child = path ? `${path}/${entry.name}` : entry.name;
        if (entry.isDirectory()) pending.push(child);
        else if (entry.isFile()) paths.push(child);
      }
    }
    return paths.sort();
  }
}

/**
 * Discover project and deployment scopes before handing source to any parser.
 */
export async function discover(rootPath: string, configInput?: FlowerConfig): Promise<Workspace> {
  const root = await realpath(resolve(rootPath));
  const diagnostics: Diagnostic[] = [];
  let config = configInput;
  if (!config) {
    try {
      config = parseConfig(JSON.parse(await readFile(resolve(root, "flower.config.json"), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") config = {};
      else throw error;
    }
  } else config = parseConfig(config);
  const patterns = [
    "**/node_modules/**",
    "**/dist/**",
    "**/build/**",
    "**/vendor/**",
    "**/target/**",
    "**/prototype/**",
    ...(config.exclude ?? []),
  ];
  if (!config.includeTests)
    patterns.push(
      "**/*.test.*",
      "**/*.spec.*",
      "**/*.stories.*",
      "**/*.story.*",
      "**/test/**",
      "**/tests/**",
      "**/*-tests/**",
      "**/__tests__/**",
      "**/e2e/**",
      "**/fixtures/**",
    );
  const paths = (await listFiles(root, diagnostics))
    .map(portable)
    .filter(
      (path) =>
        !path.split("/").some((part) => part.startsWith(".")) &&
        !patterns.some((pattern) => matchesGlob(path, pattern)),
    );
  const manifests = paths.filter((path) =>
    [
      "package.json",
      "pyproject.toml",
      "build.gradle",
      "build.gradle.kts",
      "pom.xml",
      "Cargo.toml",
      "go.mod",
      "Package.swift",
      "project.pbxproj",
    ].includes(basename(path)),
  );
  const roots = new Set([
    ".",
    ...manifests.map((path) => portable(dirname(path))),
    ...(config.projects?.map((item) => item.root) ?? []),
  ]);
  const projects: Project[] = [];
  for (const projectRoot of [...roots].sort()) {
    const explicit = config.projects?.find((item) => item.root === projectRoot);
    let name = explicit?.name ?? basename(projectRoot === "." ? root : projectRoot);
    let runtime = explicit?.runtime ?? "unknown";
    let layer: Layer = explicit?.layer ?? "unknown";
    if (paths.includes(projectRoot === "." ? "package.json" : `${projectRoot}/package.json`)) {
      try {
        const manifest = JSON.parse(
          await readFile(resolve(root, projectRoot, "package.json"), "utf8"),
        );
        name = explicit?.name ?? (typeof manifest.name === "string" ? manifest.name : name);
        if (!explicit?.runtime) {
          const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
          runtime = ["react", "vue", "svelte", "@angular/core"].some((key) => dependencies[key])
            ? "browser-ssr"
            : "node";
          layer = explicit?.layer ?? (runtime === "browser-ssr" ? "client" : "service");
        }
      } catch {
        diagnostics.push({
          code: "MANIFEST_PARSE",
          message: "Could not read package metadata",
          file: projectRoot === "." ? "package.json" : `${projectRoot}/package.json`,
        });
      }
    }
    projects.push({ id: `project:${projectRoot}`, name, root: projectRoot, runtime, layer });
  }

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
  const services: Service[] = (config.services ?? []).map((item) => ({
    id: `service:${item.name}`,
    name: item.name,
    root: item.root,
    projectId: owner(item.root).id,
    addresses: item.addresses ?? {},
    bindings: item.bindings ?? [],
  }));
  for (const project of projects)
    if (!services.some((service) => service.root === project.root))
      services.push({
        id: `service:default:${project.root}`,
        name: project.name,
        root: project.root,
        projectId: project.id,
        addresses: {},
        bindings: [],
      });
  const files: SourceFile[] = [];
  const sourceExtensions = new Set([
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".java",
    ".kt",
    ".swift",
    ".m",
    ".mm",
    ".cs",
    ".go",
    ".rs",
    ".c",
    ".cpp",
    ".h",
    ".rb",
    ".php",
    ".vue",
    ".svelte",
    ...(config.addons?.flatMap((addon) => addon.extensions) ?? []),
  ]);
  for (const path of paths) {
    if (
      !sourceExtensions.has(extname(path).toLowerCase()) ||
      /\.d\.[cm]?ts$/.test(path) ||
      /(?:routeTree\.gen|\.generated)\.[cm]?[jt]sx?$/.test(path)
    )
      continue;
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
      if ((await stat(absolute)).size > 1024 * 1024) {
        diagnostics.push({
          code: "FILE_TOO_LARGE",
          message: "Skipped source larger than 1 MiB",
          file: path,
        });
        continue;
      }
      const project = owner(path);
      const service = services
        .filter((item) => within(path, item.root))
        .sort((a, b) => scopeSize(b.root) - scopeSize(a.root))[0]!;
      files.push({
        path,
        absolute,
        text: await readFile(absolute, "utf8"),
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
