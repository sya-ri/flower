import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  emptyFragment,
  type AnalysisContext,
  type AnalysisFragment,
  type GraphEdge,
  type GraphNode,
  type Invocation,
  type LanguageAdapter,
  type NodeKind,
  type SourceLocation,
} from "flower-code-analysis";
import {
  readEvidence,
  type DartAnnotation,
  type DartArgument,
  type DartCall,
  type DartClass,
  type DartDeclaration,
  type DartEvidence,
  type DartSpan,
} from "./evidence.ts";

export type * from "./evidence.ts";

/**
 * Where to find analyzer evidence and which workspace directory its paths are relative to.
 */
export interface DartIndex {
  /**
   * Workspace-relative directory that the recorded root corresponds to, such as `.` or `app`.
   */
  root: string;

  /**
   * Evidence file, or a directory of evidence files, written by the recorder.
   */
  path: string;
}

/**
 * What rules see of the analyzer evidence and the graph under construction.
 */
export interface DartContext {
  /**
   * The analysis request.
   */
  workspace: AnalysisContext;

  /**
   * Declarations from every evidence file, by identity.
   */
  declarations: Map<string, DartDeclaration>;

  /**
   * Classes from every evidence file, by identity.
   */
  classes: Map<string, DartClass>;

  /**
   * Every recorded call, with its workspace path.
   */
  calls: DartCall[];

  /**
   * Closures passed to a call.
   */
  closures(call: DartCall): DartDeclaration[];

  /**
   * The recorded call that an argument of a call is, such as `Uri.parse(…)` given to a request.
   */
  argumentCall(call: DartCall, argument: DartArgument): DartCall | undefined;

  /**
   * Whether a workspace path belongs to the captured sources.
   */
  captured(file: string): boolean;

  /**
   * Give a declaration a node of its own, such as a closure or a constant without calls. Call it
   * from `prepare`.
   */
  promote(declaration: DartDeclaration, label: string, kind?: NodeKind): void;

  /**
   * The graph node that owns the calls of a declaration: the nearest enclosing declaration that
   * has a node.
   */
  owner(declaration: string): GraphNode | undefined;

  /**
   * The graph node of a declaration, when it has one.
   */
  node(declaration: string): GraphNode | undefined;

  /**
   * Register a node at a source location of the workspace.
   */
  addNode(
    kind: NodeKind,
    label: string,
    location: SourceLocation,
    overrides?: Partial<GraphNode>,
  ): GraphNode;

  /**
   * Register an edge at a source location of the workspace.
   */
  addEdge(
    from: GraphNode,
    to: GraphNode,
    location: SourceLocation,
    kind: string,
    confidence: GraphEdge["confidence"],
    evidence: string,
    extra?: Partial<GraphEdge>,
  ): GraphEdge;

  /**
   * Source location of a recorded span, as a workspace path.
   */
  location(span: DartSpan): SourceLocation;

  /**
   * The fragment being built, for diagnostics, requests, and unresolved records.
   */
  fragment: AnalysisFragment;
}

/**
 * Framework knowledge applied to the analyzer evidence.
 */
export interface DartRule {
  /**
   * Rule identity for diagnostics.
   */
  id: string;

  /**
   * Inspect the evidence before nodes exist, such as to promote declarations.
   */
  prepare?(): void;

  /**
   * Claim a call to add framework evidence; returning true suppresses the default edges.
   */
  call?(call: DartCall, owner: GraphNode): boolean | void;

  /**
   * Add evidence after every call was visited.
   */
  finish?(): void;
}

/**
 * Create a rule for one analysis; options come from the rule options file.
 */
export type DartRuleFactory = (context: DartContext, options?: unknown) => DartRule;

/**
 * Join a workspace root with a recorded relative path.
 */
function workspacePath(root: string, file: string): string {
  return root === "." || root === "" ? file : posix.join(root, file);
}

/**
 * The name after the library part of an identity, such as `Client` in `package:a/b.dart#Client`.
 */
export function simpleName(id: string): string {
  return id.slice(id.lastIndexOf("#") + 1).split(".")[0]!;
}

/**
 * Display name of a declaration: its class and name, or its name alone at the top level.
 */
function labelOf(declaration: DartDeclaration): string {
  const owner = declaration.owner && simpleName(declaration.owner);
  const name =
    declaration.kind === "constructor"
      ? declaration.name || "new"
      : declaration.kind === "getter"
        ? `${declaration.name} (get)`
        : declaration.kind === "setter"
          ? `${declaration.name} (set)`
          : declaration.name;
  return owner ? `${owner}.${name}` : name;
}

/**
 * The package a library URI belongs to: `foo` for `package:foo/…`, the URI itself otherwise.
 */
function packageOf(library: string | undefined): string {
  return /^package:([^/]+)\//.exec(library ?? "")?.[1] ?? library ?? "";
}

/**
 * Read Dart through evidence the Dart analyzer recorded with the project's own package
 * configuration. FLOWer never runs the project; the evidence must come from the same sources.
 */
export function createDartAdapter(
  indexes: readonly DartIndex[],
  rules: readonly ((context: DartContext) => DartRule)[] = [],
  extensions: readonly string[] = [".dart"],
): LanguageAdapter {
  return {
    id: "dart",
    extensions,

    /**
     * Report tool output that analysis should skip.
     */
    async discover() {
      return {
        exclude: ["**/.dart_tool/**", "**/build/**"],
        testPatterns: ["**/test/**", "**/integration_test/**", "**/*_test.dart"],
      };
    },

    /**
     * Turn analyzer evidence into graph nodes and edges for the captured sources.
     */
    async analyze(workspace) {
      const fragment = emptyFragment();
      const files = new Map(workspace.files.map((file) => [file.path, file]));
      const recorded: {
        /** Workspace directory the evidence paths are relative to. */
        root: string;
        /** One evidence file. */
        evidence: DartEvidence;
      }[] = [];
      for (const index of indexes) {
        const read = await readEvidence(index.path);
        if (!read.length)
          fragment.diagnostics.push({
            code: "DART_EVIDENCE_MISSING",
            message: `No Dart analyzer evidence in ${index.path}`,
          });
        for (const evidence of read) recorded.push({ root: index.root, evidence });
      }

      // Rewrite recorded paths to workspace paths and check that the sources match.
      const digests = new Map<string, string>();
      const stale = new Set<string>();
      // Files a code generator wrote, such as build_runner output.
      const generated = new Set<string>();
      for (const { root, evidence } of recorded) {
        /**
         * Rewrite a recorded relative path to a workspace path.
         */
        const map = (span: { /** Recorded path. */ file: string }) => {
          if (!posix.isAbsolute(span.file)) span.file = workspacePath(root, span.file);
        };
        for (const file of evidence.files) {
          const path = posix.isAbsolute(file.path) ? file.path : workspacePath(root, file.path);
          digests.set(path, file.sha256);
          if (file.generated) generated.add(path);
          const source = files.get(path);
          if (source && createHash("sha256").update(source.text).digest("hex") !== file.sha256)
            stale.add(path);
        }
        evidence.classes.forEach(map);
        for (const declaration of evidence.declarations) {
          map(declaration);
          declaration.conditions?.forEach(map);
        }
        for (const call of evidence.calls) {
          map(call);
          call.conditions?.forEach(map);
          if (call.targetFile && !posix.isAbsolute(call.targetFile))
            call.targetFile = workspacePath(root, call.targetFile);
        }
      }
      for (const path of stale)
        fragment.diagnostics.push({
          code: "DART_EVIDENCE_STALE",
          message: "The source differs from the analyzed file; its evidence is ignored",
          file: path,
        });
      for (const file of workspace.files)
        if (file.path.endsWith(".dart") && !digests.has(file.path))
          fragment.diagnostics.push({
            code: "DART_EVIDENCE_MISSING",
            message: "No analyzer evidence covers this file",
            file: file.path,
          });

      /**
       * Whether a file is captured and covered by current evidence.
       */
      const usable = (file: string) => files.has(file) && digests.has(file) && !stale.has(file);
      const declarations = new Map<string, DartDeclaration>();
      const classes = new Map<string, DartClass>();
      const calls: DartCall[] = [];
      const closures = new Map<DartCall, DartDeclaration[]>();
      // Calls of the same evidence file, by their position, for each call.
      const siblings = new Map<DartCall, Map<number, DartCall>>();
      for (const { evidence } of recorded) {
        const local = new Map<number, DartCall>();
        for (const item of evidence.classes) if (!classes.has(item.id)) classes.set(item.id, item);
        for (const item of evidence.declarations)
          if (!declarations.has(item.id)) declarations.set(item.id, item);
        for (const call of evidence.calls) {
          local.set(call.id, call);
          siblings.set(call, local);
          calls.push(call);
        }
        for (const item of evidence.declarations) {
          const call = item.call === undefined ? undefined : local.get(item.call);
          if (call) closures.set(call, [...(closures.get(call) ?? []), item]);
        }
      }

      const nodes = new Map<string, GraphNode>();
      const byDeclaration = new Map<string, GraphNode>();
      const promoted = new Map<DartDeclaration, [string, NodeKind]>();
      const edgeIds = new Set<string>();
      /**
       * Source project owning a workspace file.
       */
      const projectOf = (file: string) =>
        workspace.projects.find((project) => project.id === files.get(file)?.projectId);

      /**
       * Portable location of a recorded span.
       */
      const location = (span: DartSpan): SourceLocation => ({
        file: span.file,
        line: span.line ?? 1,
        ...(span.column ? { column: span.column } : {}),
        ...(span.endLine ? { endLine: span.endLine } : {}),
        ...(span.endColumn ? { endColumn: span.endColumn } : {}),
      });

      /**
       * The call being linked, whose use and guards each edge from its source position carries.
       */
      let current:
        | {
            /** Source position of the call. */
            at: SourceLocation;
            /** Use of the call's value and the guards around it. */
            invocation: Invocation;
          }
        | undefined;
      const context: DartContext = {
        workspace,
        declarations,
        classes,
        calls,
        fragment,
        closures: (call) => closures.get(call) ?? [],
        argumentCall: (call, argument) =>
          argument.call === undefined ? undefined : siblings.get(call)?.get(argument.call),
        captured: usable,
        /**
         * Give a declaration a node of its own.
         */
        promote(declaration, label, kind = "function") {
          promoted.set(declaration, [label, kind]);
        },
        /**
         * Nearest enclosing declaration with a node.
         */
        owner(id) {
          let current = declarations.get(id);
          const seen = new Set<string>();
          while (current && !seen.has(current.id)) {
            seen.add(current.id);
            const node = byDeclaration.get(current.id);
            if (node) return node;
            if (!current.parent) return undefined;
            current = declarations.get(current.parent);
          }
          return undefined;
        },
        node: (id) => byDeclaration.get(id),
        location,
        /**
         * Register a node once by identity.
         */
        addNode(kind, label, at, overrides = {}) {
          const source = files.get(at.file);
          const project = projectOf(at.file);
          const id = overrides.id ?? `${kind}:${at.file}:${at.line}:${label}#${at.column ?? 1}`;
          const existing = nodes.get(id);
          if (existing) return existing;
          const node: GraphNode = {
            id,
            kind,
            label,
            language: "dart",
            projectId: source?.projectId ?? workspace.projects[0]?.id ?? "default",
            serviceId: source?.serviceId ?? workspace.services[0]?.id ?? "default",
            runtime: project?.runtime ?? "dart",
            layer: project?.layer ?? "unknown",
            ...at,
            ...overrides,
          };
          if (node.runtime === "unknown") node.runtime = "dart";
          nodes.set(id, node);
          fragment.nodes.push(node);
          return node;
        },
        /**
         * Register an edge once by identity.
         */
        addEdge(from, to, at, kind, confidence, evidence, extra = {}) {
          const edge: GraphEdge = {
            id: `${from.id}>${to.id}:${at.file}:${at.line}:${at.column ?? 0}:${kind}`,
            from: from.id,
            to: to.id,
            kind,
            confidence,
            evidence,
            ...at,
            ...(current &&
            current.at.file === at.file &&
            current.at.line === at.line &&
            current.at.column === at.column
              ? { invocation: current.invocation }
              : {}),
            ...extra,
          };
          if (!edgeIds.has(edge.id)) {
            edgeIds.add(edge.id);
            fragment.edges.push(edge);
          }
          return edge;
        },
      };

      const active = rules.map((factory) => factory(context));
      for (const rule of active) rule.prepare?.();

      // Declarations with a node of their own: named functions, methods, constructors and
      // accessors, promoted declarations, and initializers that call something. Closures belong
      // to the declaration enclosing them.
      const callers = new Set(calls.map((call) => call.from));
      for (const declaration of declarations.values()) {
        if (!usable(declaration.file)) continue;
        const chosen = promoted.get(declaration);
        if (!chosen && declaration.kind === "closure") continue;
        if (!chosen && declaration.kind === "initializer" && !callers.has(declaration.id)) continue;
        const [label, kind] = chosen ?? [
          labelOf(declaration),
          declaration.kind === "function" && declaration.name === "main" && !declaration.owner
            ? "entrypoint"
            : "function",
        ];
        const node = context.addNode(kind, label, location(declaration), {
          properties: {
            dartIdentity: declaration.id,
            ...(declaration.abstract ? { abstract: true } : {}),
            ...(generated.has(declaration.file) ? { generatedSource: true } : {}),
            ...(declaration.generated ? { compilerGenerated: true } : {}),
            // A member kept for tests to inspect, as `@visibleForTesting` marks it.
            ...(declaration.annotations?.some(visibleForTesting)
              ? { visibleForTesting: true }
              : {}),
            // A private constructor that takes nothing and does nothing keeps a class of static
            // members from being instantiated; nothing is meant to call it.
            ...(declaration.kind === "constructor" &&
            declaration.empty &&
            declaration.name.startsWith("_")
              ? { preventsInstances: true }
              : {}),
            // A library calls what overrides its members, through the type it declares.
            ...(declaration.overrides?.some((overridden) => !declarations.has(overridden))
              ? { libraryOverride: true }
              : {}),
          },
        });
        byDeclaration.set(declaration.id, node);
        fragment.analyzedFiles.push(declaration.file);
      }
      // Files without executable declarations still count as read.
      for (const file of files.keys()) if (usable(file)) fragment.analyzedFiles.push(file);
      fragment.analyzedFiles = [...new Set(fragment.analyzedFiles)];

      // A member dispatches to each override the sources declare.
      const members = new Map<string, DartDeclaration[]>();
      for (const declaration of declarations.values()) {
        if (declaration.owner)
          members.set(declaration.owner, [...(members.get(declaration.owner) ?? []), declaration]);
        const node = byDeclaration.get(declaration.id);
        if (!node) continue;
        for (const overridden of declaration.overrides ?? []) {
          const base = byDeclaration.get(overridden);
          if (base)
            context.addEdge(
              base,
              node,
              location(declaration),
              "dispatch",
              "inferred",
              "dart-override",
            );
        }
      }

      /**
       * Members, by class, that a library calls back.
       */
      const frameworkCallbacks = new Map<string, GraphNode[]>();
      /**
       * Members of a source class and its source superclasses that override a library's member,
       * which the library calls rather than the sources.
       */
      const callbacksOf = (owner: string): GraphNode[] => {
        const cached = frameworkCallbacks.get(owner);
        if (cached) return cached;
        const found: GraphNode[] = [];
        for (const type of [owner, ...(classes.get(owner)?.supertypes ?? [])])
          for (const member of members.get(type) ?? []) {
            if (member.kind === "constructor" || member.static || member.abstract) continue;
            if (!member.overrides?.some((overridden) => !declarations.has(overridden))) continue;
            const node = byDeclaration.get(member.id);
            if (node) found.push(node);
          }
        frameworkCallbacks.set(owner, found);
        return found;
      };

      const libraries = new Map<string, GraphNode>();
      const initializers = new Map<string, DartDeclaration>();
      for (const declaration of declarations.values())
        if (declaration.kind === "initializer" && declaration.property)
          initializers.set(declaration.property, declaration);

      /**
       * How a call's value is used and the guards around it, with those of the closures holding it
       * inside its owner's node, outermost first. Evidence without them records none.
       */
      const invocationOf = (call: DartCall, owner: GraphNode): Invocation | undefined => {
        if (call.completion === undefined) return undefined;
        const conditions = (call.conditions ?? []).map((guard) => ({
          ...guard,
          ...location(guard),
        }));
        for (
          let holder = declarations.get(call.from);
          holder?.kind === "closure" && byDeclaration.get(holder.id) !== owner;
          holder = holder.parent ? declarations.get(holder.parent) : undefined
        )
          conditions.unshift(
            ...(holder.conditions ?? []).map((guard) => ({ ...guard, ...location(guard) })),
          );
        return { completion: call.completion, conditions };
      };

      for (const call of calls) {
        current = undefined;
        if (!usable(call.file)) continue;
        const owner = context.owner(call.from);
        if (!owner) continue;
        const invocation = invocationOf(call, owner);
        current = invocation && { at: location(call), invocation };
        const requested = fragment.requests.length;
        const handled = active.some((rule) => rule.call?.(call, owner) === true);
        // A request a rule makes at the call is made as the call is: awaited or not, under its guards.
        if (current)
          for (const request of fragment.requests.slice(requested))
            if (
              !request.invocation &&
              request.file === current.at.file &&
              request.line === current.at.line &&
              request.column === current.at.column
            )
              request.invocation = current.invocation;
        if (handled) continue;
        const at = location(call);
        // Constructing a source class hands its library-defined callbacks to the library.
        if (call.kind === "constructor" && call.owner && classes.has(call.owner))
          for (const callback of callbacksOf(call.owner))
            if (callback !== owner)
              context.addEdge(owner, callback, at, "call", "inferred", "dart-framework-override");
        const target = byDeclaration.get(call.target);
        if (target && target !== owner) {
          const kind = call.kind === "reference" ? "reference" : "call";
          context.addEdge(
            owner,
            target,
            at,
            kind,
            "resolved",
            "dart-analyzer",
            kind === "call" ? { executes: true } : {},
          );
          continue;
        }
        if (target) continue;
        if (call.kind === "get") {
          // Reading a variable runs its initializer the first time, when it has one with a node.
          const initializer = initializers.get(call.target);
          const node = initializer && byDeclaration.get(initializer.id);
          if (node && node !== owner)
            context.addEdge(owner, node, at, "reference", "resolved", "dart-variable-initializer");
          if (!call.external) continue;
        }
        // Declarations without a node of their own, such as implicit constructors and default
        // accessors, add no edge.
        if (declarations.has(call.target) || !call.external) continue;
        const module = packageOf(call.library);
        const member = call.owner ? `${simpleName(call.owner)}.${call.name}` : call.name;
        if (module.startsWith("dart:")) {
          (fragment.callBoundaries ??= []).push({
            from: owner.id,
            kind: "standard-api",
            target: `${module}::${member}`,
            evidence: "dart-analyzer-standard-library",
            ...at,
          });
          continue;
        }
        if (call.kind === "get" || call.kind === "set") continue;
        const key = `${owner.projectId}:${module}:${member}`;
        let library = libraries.get(key);
        if (!library) {
          library = context.addNode("external", `${module}::${member}`, at, {
            id: `library:${key}`,
            runtime: "library",
            layer: "library",
            properties: {
              sourceRole: "reference",
              libraryModule: module,
              libraryExport: member,
              implementationCaptured: false,
            },
          });
          libraries.set(key, library);
        }
        context.addEdge(owner, library, at, "library", "resolved", "dart-analyzer");
      }
      for (const rule of active) rule.finish?.();
      return fragment;
    },
  };
}

/**
 * Whether an annotation is `@visibleForTesting` or a `VisibleForTesting` class of any package.
 */
function visibleForTesting(annotation: DartAnnotation): boolean {
  const value = annotation.value;
  const type = value && typeof value === "object" && !Array.isArray(value) ? value.type : undefined;
  return [annotation.type, type].some((name) => /#_?VisibleForTesting$/.test(name ?? ""));
}

/**
 * A package whose calls reach a configured system instead of a library node.
 */
export interface DartLibraryContract {
  /**
   * Library URI prefix, such as `package:analytics_sdk`, matching the library and its paths.
   */
  library: string;
  /**
   * Name of the system the calls reach.
   */
  label: string;
  /**
   * Node kind of the system; `external` by default.
   */
  kind?: "external" | "store";
}

/**
 * Turn calls into configured packages, such as a vendor SDK, into edges to the system they reach,
 * named by the called member. Exclude the package's own sources from the workspace so the
 * requests it makes inside are not analyzed again.
 */
export function libraryContractRules(context: DartContext, options?: unknown): DartRule {
  const contracts = (Array.isArray(options) ? options : []) as DartLibraryContract[];
  const warned = new Set<string>();
  return {
    id: "dart-library-contracts",

    /**
     * Replace a call into a configured package with an edge to its system.
     */
    call(call, owner) {
      if (call.kind !== "call" || !call.library) return;
      const library = call.library;
      const contract = contracts.find(
        (item) => library === item.library || library.startsWith(`${item.library}/`),
      );
      if (!contract) return;
      // The package's own sources are analyzed too, so what they call is cut off behind the system.
      if (!call.external && !warned.has(contract.library)) {
        warned.add(contract.library);
        context.fragment.diagnostics.push({
          code: "LIBRARY_CONTRACT_COVERS_SOURCES",
          message: `The library contract for ${contract.library} matches calls into analyzed sources, so their own calls are not followed; exclude those sources or narrow the contract`,
          file: call.file,
        });
      }
      const kind = contract.kind ?? "external";
      const at = context.location(call);
      const target = context.addNode(kind, contract.label, at, {
        id: `${kind}:dart-contract:${contract.label}`,
        runtime: kind === "store" ? "storage" : "external",
        layer: kind === "store" ? "data" : "external",
        properties: { sourceRole: "reference", implementationCaptured: false },
      });
      context.addEdge(owner, target, at, call.name, "inferred", "configured-library-contract");
      return true;
    },
  };
}
