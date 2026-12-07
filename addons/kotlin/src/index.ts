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
  type SourceFile,
  type SourceLocation,
} from "flower-code-analysis";
import {
  readEvidence,
  type EvidenceCall,
  type EvidenceClass,
  type EvidenceCondition,
  type EvidenceDeclaration,
  type EvidenceSpan,
  type ModuleEvidence,
} from "./evidence.ts";

export type * from "./evidence.ts";

/**
 * Where to find compiler evidence and which workspace directory its paths are relative to.
 */
export interface KotlinIndex {
  /**
   * Workspace-relative directory that the build root corresponds to, such as `.` or `service`.
   */
  root: string;

  /**
   * Directory holding the evidence files written by the compiler plugin.
   */
  directory: string;
}

/**
 * What rules see of the compiler evidence and the graph under construction.
 */
export interface KotlinContext {
  /**
   * The analysis request.
   */
  workspace: AnalysisContext;

  /**
   * Captured source files assigned to the adapter, by workspace path.
   */
  files: Map<string, SourceFile>;

  /**
   * Declarations from every module, by signature.
   */
  declarations: Map<string, EvidenceDeclaration>;

  /**
   * Classes from every module, by qualified name.
   */
  classes: Map<string, EvidenceClass>;

  /**
   * Every recorded call, with its workspace path.
   */
  calls: EvidenceCall[];

  /**
   * Lambdas passed to a call, by the call's identity.
   */
  lambdas(call: EvidenceCall): EvidenceDeclaration[];

  /**
   * The call that receives a lambda declaration.
   */
  receivingCall(declaration: EvidenceDeclaration): EvidenceCall | undefined;

  /**
   * Whether a workspace path belongs to the captured sources.
   */
  captured(file: string): boolean;

  /**
   * Make a lambda a graph node of its own, so the calls inside it are not merged into the
   * enclosing function. Call it from `prepare`.
   */
  promote(declaration: EvidenceDeclaration, label: string): void;

  /**
   * The graph node that owns the calls of a declaration: the nearest enclosing declaration that
   * is not a merged lambda.
   */
  owner(declaration: string): GraphNode | undefined;

  /**
   * The graph node of a declaration, when it has one.
   */
  node(declaration: string): GraphNode | undefined;

  /**
   * The methods a library calls on an instance of a source class: those overriding a library's
   * declarations, in the class and its source superclasses, other than `equals`, `hashCode`, and
   * `toString`. Call it once every declaration has its node.
   */
  callbacks(type: string): GraphNode[];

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
  location(span: EvidenceSpan): SourceLocation;

  /**
   * The fragment being built, for diagnostics, requests, and unresolved records.
   */
  fragment: AnalysisFragment;
}

/**
 * Framework knowledge applied to the compiler evidence.
 */
export interface KotlinRule {
  /**
   * Rule identity for diagnostics.
   */
  id: string;

  /**
   * Inspect the evidence before nodes exist, such as to promote lambdas.
   */
  prepare?(): void;

  /**
   * Claim a call to add framework evidence; returning true suppresses the default library edge.
   */
  call?(call: EvidenceCall, owner: GraphNode): boolean | void;

  /**
   * Add evidence after every call was visited.
   */
  finish?(): void;
}

/**
 * Create a rule for one analysis; options come from the rule options file.
 */
export type KotlinRuleFactory = (context: KotlinContext, options?: unknown) => KotlinRule;

/**
 * Packages whose calls are standard platform APIs rather than dependencies.
 */
const standardPackages = /^(?:kotlin|kotlinx\.coroutines|java|javax)(?:\.|$)/;

/**
 * Join a workspace root with a build-relative path.
 */
function workspacePath(root: string, file: string): string {
  return root === "." || root === "" ? file : posix.join(root, file);
}

/**
 * Display name of a declaration: its class and name, or its name alone at the top level.
 */
function labelOf(declaration: EvidenceDeclaration): string {
  const owner = declaration.owner?.split(".").at(-1);
  const name =
    declaration.kind === "constructor"
      ? "<init>"
      : declaration.kind === "getter"
        ? `${declaration.name} (get)`
        : declaration.kind === "setter"
          ? `${declaration.name} (set)`
          : declaration.name;
  return owner ? `${owner}.${name}` : name;
}

/**
 * Read Kotlin through evidence the Kotlin compiler recorded while the target's own build
 * compiled it. FLOWer never runs the build; the evidence must come from the same sources.
 */
export function createKotlinAdapter(
  indexes: readonly KotlinIndex[],
  rules: readonly ((context: KotlinContext) => KotlinRule)[] = [],
  extensions: readonly string[] = [".kt", ".kts"],
): LanguageAdapter {
  return {
    id: "kotlin",
    extensions,

    /**
     * Report Gradle source sets and build output that analysis should skip.
     */
    async discover() {
      return {
        exclude: ["**/build/**", "**/.gradle/**", "**/.kotlin/**"],
        testPatterns: ["**/src/test/**", "**/src/*Test/**"],
      };
    },

    /**
     * Turn compiler evidence into graph nodes and edges for the captured sources.
     */
    async analyze(workspace) {
      const fragment = emptyFragment();
      const files = new Map(workspace.files.map((file) => [file.path, file]));
      const modules: {
        /** Workspace directory the evidence paths are relative to. */
        root: string;
        /** One module's evidence. */
        evidence: ModuleEvidence;
      }[] = [];
      for (const index of indexes) {
        const read = await readEvidence(index.directory);
        if (!read.length)
          fragment.diagnostics.push({
            code: "KOTLIN_EVIDENCE_MISSING",
            message: `No Kotlin compiler evidence in ${index.directory}`,
          });
        for (const { evidence } of read) modules.push({ root: index.root, evidence });
      }

      // Rewrite recorded paths to workspace paths and check that the sources match.
      const digests = new Map<string, string>();
      const stale = new Set<string>();
      for (const { root, evidence } of modules) {
        /**
         * Rewrite a recorded build-relative path to a workspace path.
         */
        const map = (span: { /** Recorded path. */ file: string }) => {
          if (!posix.isAbsolute(span.file)) span.file = workspacePath(root, span.file);
        };
        for (const file of evidence.files) {
          const path = posix.isAbsolute(file.path) ? file.path : workspacePath(root, file.path);
          digests.set(path, file.sha256);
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
          code: "KOTLIN_EVIDENCE_STALE",
          message: "The source differs from the compiled file; its evidence is ignored",
          file: path,
        });
      for (const file of workspace.files)
        if (/\.kts?$/.test(file.path) && !digests.has(file.path))
          fragment.diagnostics.push({
            code: "KOTLIN_EVIDENCE_MISSING",
            message: "No compiler evidence covers this file",
            file: file.path,
          });

      /**
       * Whether a file is captured and covered by current evidence.
       */
      const usable = (file: string) => files.has(file) && digests.has(file) && !stale.has(file);
      const declarations = new Map<string, EvidenceDeclaration>();
      const classes = new Map<string, EvidenceClass>();
      const calls: EvidenceCall[] = [];
      const lambdas = new Map<EvidenceCall, EvidenceDeclaration[]>();
      const receiving = new Map<EvidenceDeclaration, EvidenceCall>();
      for (const { evidence } of modules) {
        const local = new Map<number, EvidenceCall>();
        for (const item of evidence.classes) if (!classes.has(item.id)) classes.set(item.id, item);
        for (const item of evidence.declarations)
          if (!declarations.has(item.id)) declarations.set(item.id, item);
        for (const call of evidence.calls) {
          local.set(call.id, call);
          calls.push(call);
        }
        for (const item of evidence.declarations) {
          if (item.call === undefined) continue;
          const call = local.get(item.call);
          if (!call) continue;
          receiving.set(item, call);
          lambdas.set(call, [...(lambdas.get(call) ?? []), item]);
        }
      }

      const nodes = new Map<string, GraphNode>();
      const byDeclaration = new Map<string, GraphNode>();
      const promoted = new Map<EvidenceDeclaration, string>();
      const edgeIds = new Set<string>();
      /**
       * Source project owning a workspace file.
       */
      const projectOf = (file: string) =>
        workspace.projects.find((project) => project.id === files.get(file)?.projectId);

      /**
       * Portable location of a recorded span.
       */
      const location = (span: EvidenceSpan): SourceLocation => ({
        file: span.file,
        line: span.line ?? 1,
        ...(span.column ? { column: span.column } : {}),
        ...(span.endLine ? { endLine: span.endLine } : {}),
        ...(span.endColumn ? { endColumn: span.endColumn } : {}),
      });

      /**
       * Declarations by the class that declares them.
       */
      const members = new Map<string, EvidenceDeclaration[]>();
      for (const declaration of declarations.values())
        if (declaration.owner)
          members.set(declaration.owner, [...(members.get(declaration.owner) ?? []), declaration]);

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
      const context: KotlinContext = {
        workspace,
        files,
        declarations,
        classes,
        calls,
        fragment,
        /**
         * Lambdas passed to a call.
         */
        lambdas: (call) => lambdas.get(call) ?? [],
        receivingCall: (declaration) => receiving.get(declaration),
        captured: usable,
        /**
         * Give a lambda a node of its own.
         */
        promote(declaration, label) {
          promoted.set(declaration, label);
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
        /**
         * Library overrides of a class and its source superclasses.
         */
        callbacks(type) {
          const found: GraphNode[] = [];
          const seen = new Set<string>();
          const pending = [type];
          while (pending.length) {
            const current = pending.pop()!;
            if (seen.has(current)) continue;
            seen.add(current);
            for (const declaration of members.get(current) ?? []) {
              const node = byDeclaration.get(declaration.id);
              if (
                node?.properties?.libraryOverride &&
                !declaration.overrides?.every((overridden) => overridden.startsWith("kotlin.Any."))
              )
                found.push(node);
            }
            pending.push(...(classes.get(current)?.supertypes ?? []));
          }
          return found;
        },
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
            language: "kotlin",
            projectId: source?.projectId ?? workspace.projects[0]?.id ?? "default",
            serviceId: source?.serviceId ?? workspace.services[0]?.id ?? "default",
            runtime: project?.runtime ?? "jvm",
            layer: project?.layer ?? "unknown",
            ...at,
            ...overrides,
          };
          if (node.runtime === "unknown") node.runtime = "jvm";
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

      // Declarations with their own node: named functions and accessors with bodies, promoted
      // lambdas, and initializers that call something.
      // Properties the sources declare, and the properties overriding each of them.
      const properties = new Set<string>();
      const overriders = new Map<string, string[]>();
      for (const type of classes.values())
        for (const property of type.properties ?? []) {
          properties.add(property.id);
          for (const overridden of property.overrides ?? [])
            overriders.set(overridden, [...(overriders.get(overridden) ?? []), property.id]);
        }
      for (const declaration of declarations.values())
        if (declaration.property) properties.add(declaration.property);
      /**
       * The properties overriding a property, directly or through other overrides.
       */
      const overriding = (property: string, seen = new Set<string>()): string[] => {
        for (const next of overriders.get(property) ?? [])
          if (!seen.has(next)) {
            seen.add(next);
            overriding(next, seen);
          }
        return [...seen];
      };
      const callers = new Set(calls.map((call) => call.from));
      // A constructor runs its class's `init { }` blocks, so it needs a node to reach them even
      // when it calls nothing itself.
      for (const declaration of declarations.values())
        if (declaration.block && declaration.owner)
          for (const constructor of declarations.values())
            if (constructor.kind === "constructor" && constructor.owner === declaration.owner)
              callers.add(constructor.id);
      // So does the constructor of a class with functions a library calls, which constructing the
      // class reaches, whether the sources or a container such as Koin construct it.
      const called = new Set(
        [...declarations.values()]
          .filter(
            (declaration) =>
              declaration.owner &&
              declaration.overrides?.some(
                (overridden) =>
                  !declarations.has(overridden) && !overridden.startsWith("kotlin.Any."),
              ),
          )
          .map((declaration) => declaration.owner!),
      );
      /**
       * Whether a class or one of its source superclasses declares a function a library calls.
       */
      const exposes = (type: string, seen = new Set<string>()): boolean =>
        !seen.has(type) &&
        (called.has(type) ||
          (classes.get(type)?.supertypes ?? []).some((supertype) =>
            exposes(supertype, seen.add(type)),
          ));
      for (const constructor of declarations.values())
        if (constructor.kind === "constructor" && constructor.owner && exposes(constructor.owner))
          callers.add(constructor.id);
      // A call inside a lambda is a call of the declaration holding the lambda, as for an
      // initializer whose value is a lambda. Holders added here are visited too.
      for (const from of callers) {
        let current = declarations.get(from);
        while (current?.kind === "lambda" && current.parent) {
          callers.add(current.parent);
          current = declarations.get(current.parent);
        }
      }
      for (const declaration of declarations.values()) {
        if (!usable(declaration.file)) continue;
        const label =
          declaration.kind === "lambda" ? promoted.get(declaration) : labelOf(declaration);
        if (label === undefined) continue;
        if (declaration.kind === "initializer" && !callers.has(declaration.id)) continue;
        if (declaration.kind === "constructor" && !callers.has(declaration.id)) continue;
        const entry =
          declaration.kind === "function" &&
          declaration.name === "main" &&
          !declaration.owner &&
          !declaration.parent;
        const node = context.addNode(
          entry ? "entrypoint" : "function",
          label,
          location(declaration),
          {
            properties: {
              kotlinSignature: declaration.id,
              ...(declaration.abstract ? { abstract: true } : {}),
              // A member kept for tests to inspect, as `@VisibleForTesting` marks it.
              ...(declaration.annotations?.some((annotation) =>
                /(^|\.)VisibleForTesting$/.test(annotation.type ?? ""),
              )
                ? { visibleForTesting: true }
                : {}),
              // A declaration without a source position, such as a compiler plugin's hint, is
              // written by the compiler.
              ...(declaration.generated || declaration.line === undefined
                ? { compilerGenerated: true }
                : {}),
              // An `init { }` block runs whenever its class is constructed, so nothing calls it.
              // An enum entry's arguments and the constructor of an entry with a body run when
              // the enum loads.
              ...(declaration.block ||
              declaration.enumEntry ||
              (declaration.kind === "constructor" &&
                classes.get(declaration.owner ?? "")?.kind === "ENUM_ENTRY")
                ? { runsWithConstruction: true }
                : {}),
              // A library calls what overrides its declarations, through the type it declares.
              ...(declaration.overrides?.some((overridden) => !declarations.has(overridden)) ||
              declaration.overriddenProperties?.some((overridden) => !properties.has(overridden))
                ? { libraryOverride: true }
                : {}),
              // Code outside the sources, such as generated code, a service loader, or a container,
              // may construct a class that a library calls through.
              ...(declaration.kind === "constructor" &&
              declaration.owner &&
              exposes(declaration.owner)
                ? { libraryImplementation: true }
                : {}),
            },
          },
        );
        byDeclaration.set(declaration.id, node);
        if (declaration.kind !== "lambda") fragment.analyzedFiles.push(declaration.file);
      }
      // Files without executable declarations still count as read.
      for (const file of files.keys()) if (usable(file)) fragment.analyzedFiles.push(file);
      fragment.analyzedFiles = [...new Set(fragment.analyzedFiles)];

      // An overridden declaration dispatches to each override the sources declare.
      for (const declaration of declarations.values()) {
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
              "kotlin-override",
            );
        }
      }

      // Each constructor of a class runs the class's `init { }` blocks.
      for (const block of declarations.values()) {
        const node = block.block && byDeclaration.get(block.id);
        if (!node) continue;
        for (const constructor of declarations.values()) {
          const from =
            constructor.kind === "constructor" &&
            constructor.owner === block.owner &&
            byDeclaration.get(constructor.id);
          if (from)
            context.addEdge(from, node, location(block), "call", "resolved", "kotlin-init-block");
        }
      }

      // Constructing a class, or using an object, hands the instance to whatever library it is
      // given to, which calls the functions the class overrides.
      for (const constructor of declarations.values()) {
        const node = constructor.kind === "constructor" && byDeclaration.get(constructor.id);
        if (!node || !constructor.owner) continue;
        for (const method of context.callbacks(constructor.owner))
          context.addEdge(
            node,
            method,
            location(constructor),
            "callback",
            "inferred",
            "kotlin-library-callback",
          );
      }

      const libraries = new Map<string, GraphNode>();
      // Nodes standing for properties that source classes declare without an initializer or
      // accessor node, by qualified property name.
      const propertyNodes = new Map<string, GraphNode>();
      /**
       * The node standing for a property a source class declares, placed at the class. The
       * compiler writes the property's default accessor, so the node is compiler-generated.
       * Properties of classes outside the captured sources have none.
       */
      const propertyNode = (property: string): GraphNode | undefined => {
        const existing = propertyNodes.get(property);
        if (existing) return existing;
        const ownerName = property.slice(0, property.lastIndexOf("."));
        const type = classes.get(ownerName);
        if (!type || type.line === undefined || !usable(type.file)) return undefined;
        const name = property.slice(ownerName.length + 1);
        const at = location(type);
        const created = context.addNode("function", `${type.name}.${name} (get)`, at, {
          id: `function:${at.file}:property:${property}`,
          properties: { kotlinSignature: property, kotlinProperty: true, compilerGenerated: true },
        });
        propertyNodes.set(property, created);
        return created;
      };
      const initializers = new Map<string, EvidenceDeclaration>();
      for (const declaration of declarations.values())
        if (declaration.kind === "initializer" && declaration.property)
          initializers.set(declaration.property, declaration);
      // Getters by the property they read.
      const accessors = new Map<string, EvidenceDeclaration[]>();
      for (const declaration of declarations.values())
        if (declaration.kind === "getter" && declaration.property)
          accessors.set(declaration.property, [
            ...(accessors.get(declaration.property) ?? []),
            declaration,
          ]);

      /**
       * How a call's value is used and the guards around it, with those of the lambdas holding it
       * inside its owner's node, outermost first. Evidence without them records none.
       */
      const invocationOf = (call: EvidenceCall, owner: GraphNode): Invocation | undefined => {
        if (call.completion === undefined) return undefined;
        /**
         * Guards at workspace positions; one the compiler wrote without a position takes the
         * position of the call or lambda it surrounds.
         */
        const placed = (guards: EvidenceCondition[] | undefined, at: EvidenceSpan) =>
          (guards ?? []).map((guard) => ({
            ...guard,
            ...location(guard.line === undefined ? at : guard),
          }));
        const conditions = placed(call.conditions, call);
        for (
          let holder = declarations.get(call.from);
          holder?.kind === "lambda" && byDeclaration.get(holder.id) !== owner;
          holder = holder.parent ? declarations.get(holder.parent) : undefined
        )
          conditions.unshift(...placed(holder.conditions, holder));
        return { completion: call.completion, conditions };
      };

      for (const call of calls) {
        current = undefined;
        // A class literal names a class for the rules that read it; it calls nothing.
        if (call.kind === "class" || !usable(call.file)) continue;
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
        const target = byDeclaration.get(call.target);
        if (target && target !== owner) {
          const kind = call.kind === "reference" ? "reference" : "call";
          context.addEdge(
            owner,
            target,
            at,
            kind,
            "resolved",
            "kotlin-compiler",
            kind === "call" ? { executes: true } : {},
          );
          continue;
        }
        if (target) continue;
        if (
          call.kind === "get" ||
          call.kind === "field" ||
          (call.kind === "reference" && call.property)
        ) {
          // Reading a property, or referring to it as `Type::property`, runs its initializer the
          // first time, when it has one with calls.
          const initializer = call.property && initializers.get(call.property);
          const node = initializer && byDeclaration.get(initializer.id);
          if (node && node !== owner)
            context.addEdge(
              owner,
              node,
              at,
              "reference",
              "resolved",
              "kotlin-property-initializer",
            );
          // A property a source class declares without an initializer node reads the value the
          // class holds, so the read depends on the declaring class, whichever module compiled
          // it. A backing field access stays inside its own class.
          const declared =
            !node && call.property && call.kind !== "field"
              ? propertyNode(call.property)
              : undefined;
          if (declared && declared !== owner)
            context.addEdge(owner, declared, at, "reference", "resolved", "kotlin-property-read");
          // Reading an overridden property reads each override the sources declare.
          for (const property of call.property ? overriding(call.property) : []) {
            for (const declaration of [
              initializers.get(property),
              ...(accessors.get(property) ?? []),
            ]) {
              const override = declaration && byDeclaration.get(declaration.id);
              if (override && override !== owner)
                context.addEdge(
                  owner,
                  override,
                  at,
                  "dispatch",
                  "inferred",
                  "kotlin-property-override",
                );
            }
          }
          // A property of a source class is not a library's.
          if (!call.external || node || declared) continue;
        }
        // Declarations without a node of their own, such as generated code, plain constructors,
        // and default accessors, add no edge.
        if (declarations.has(call.target) || !call.external) continue;
        if (call.kind === "field") continue;
        const packageName = call.package ?? "";
        const member = call.owner
          ? `${call.owner.slice(packageName.length ? packageName.length + 1 : 0)}.${call.name.split(".").at(-1)}`
          : call.name.slice(packageName.length ? packageName.length + 1 : 0);
        if (standardPackages.test(packageName) || standardPackages.test(call.owner ?? "")) {
          (fragment.callBoundaries ??= []).push({
            from: owner.id,
            kind: "standard-api",
            target: `${packageName}::${member}`,
            evidence: "kotlin-compiler-standard-library",
            ...at,
          });
          continue;
        }
        if (call.kind === "get" || call.kind === "set") continue;
        const key = `${owner.projectId}:${packageName}:${member}`;
        let library = libraries.get(key);
        if (!library) {
          library = context.addNode("external", `${packageName}::${member}`, at, {
            id: `library:${key}`,
            runtime: "library",
            layer: "library",
            properties: {
              sourceRole: "reference",
              libraryModule: packageName,
              libraryExport: member,
              implementationCaptured: false,
            },
          });
          libraries.set(key, library);
        }
        context.addEdge(owner, library, at, "library", "resolved", "kotlin-compiler");
      }
      current = undefined;
      for (const rule of active) rule.finish?.();
      return fragment;
    },
  };
}

/**
 * One configured library whose calls reach a system outside the analyzed workspace.
 */
export interface LibraryContract {
  /**
   * Qualified package prefix of the client classes; `{name}` captures one package segment, as in
   * `com.example.sdk.services.{name}`.
   */
  package: string;

  /**
   * Node kind of the destination: an external system or a store.
   */
  kind?: "external" | "store";

  /**
   * Destination label; `{name}` repeats the captured segment.
   */
  label: string;

  /**
   * Simple names of the classes whose methods reach the system, with `*` standing for any text,
   * such as `*Client`. Only a method called on an instance of one of them reaches it; calls on the
   * package's other classes, such as request models and their builders, and static factories such
   * as `builder()`, stay library calls. Without it, every call into the package reaches the system.
   */
  clients?: string[];
}

/**
 * Connect calls on configured client libraries to the systems they reach, such as a cloud
 * service SDK. Supply the contracts as this rule's options.
 */
export function libraryContractRules(context: KotlinContext, options?: unknown): KotlinRule {
  const contracts = (Array.isArray(options) ? options : []) as LibraryContract[];
  const warned = new Set<string>();
  const patterns = contracts.map((contract) => ({
    contract,
    clients: contract.clients?.map(
      (client) =>
        new RegExp(
          `^${client
            .split("*")
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            .join(".*")}$`,
        ),
    ),
    pattern: new RegExp(
      `^${contract.package
        .split("{name}")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("([^.]+)")}(?:\\.|$)`,
    ),
  }));
  return {
    id: "library-contracts",
    /**
     * Replace the library edge of a matching call with an edge to the configured destination.
     */
    call(call, owner) {
      if (!call.external) return;
      const subject = call.owner ?? call.name;
      for (const { contract, pattern, clients } of patterns) {
        const match = pattern.exec(subject);
        if (!match) continue;
        if (
          clients &&
          !(
            clients.some((client) => client.test(subject.split(".").at(-1)!)) &&
            call.arguments?.some((argument) => argument.kind === "DispatchReceiver")
          )
        )
          continue;
        // The package's own sources are analyzed too, so what they call is cut off behind the system.
        if (context.declarations.has(call.target) && !warned.has(contract.package)) {
          warned.add(contract.package);
          context.fragment.diagnostics.push({
            code: "LIBRARY_CONTRACT_COVERS_SOURCES",
            message: `The library contract for ${contract.package} matches calls into analyzed sources, so their own calls are not followed; exclude those sources or narrow the contract`,
            file: call.file,
          });
        }
        const label = contract.label.replaceAll("{name}", match[1] ?? "");
        const kind = contract.kind ?? "external";
        const at = context.location(call);
        const target = context.addNode(kind, label, at, {
          id: `${kind}:kotlin-contract:${label}`,
          runtime: kind === "store" ? "storage" : "external",
          layer: kind === "store" ? "data" : "external",
          properties: { sourceRole: "reference", implementationCaptured: false },
        });
        const operation = call.name.split(".").at(-1)!;
        context.addEdge(owner, target, at, operation, "inferred", "configured-library-contract");
        return true;
      }
    },
  };
}
