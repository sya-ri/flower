import ts from "typescript";
import { invocationEvidence, type ConstantTest, type MemberSelection } from "./invocation.ts";
import { factoryReturns } from "./rules.ts";
export { invocationEvidence } from "./invocation.ts";
export { storeContractRules } from "./stores.ts";
import { workspaceModules } from "./modules.ts";
import { libraryBoundary, libraryCallbacks } from "./libraries.ts";
import { libraryValueTarget } from "./values.ts";
import { assignedValues, fieldValues } from "./assignments.ts";
import { sourceValues, type ResolutionCycles, type SourceValue } from "./flow.ts";
import { reflectionRules } from "./reflection.ts";
import { collectionRules } from "./collections.ts";
import { completeFactoryReturns, frozenArgument } from "./rules.ts";
import { readFile } from "node:fs/promises";
import {
  listWorkspacePaths,
  configurationInput,
  workspacePathExcluded,
} from "flower-code-analysis";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  edgeId,
  nodeId,
  type GraphEdge,
  type Invocation,
  type GraphNode,
  type NodeKind,
} from "flower-code-analysis";
import { portable } from "flower-code-analysis";
import {
  emptyFragment,
  type AnalysisContext,
  type AnalysisFragment,
  type LanguageAdapter,
  type SourceFile,
} from "flower-code-analysis";

/**
 * Compiler types such as the boolean literals carry their name.
 */
interface IntrinsicType extends ts.Type {
  /** Name of an intrinsic type, such as `true`. */
  intrinsicName?: string;
}

/**
 * Framework rules receive compiler symbols but return only portable evidence.
 */
export interface TypeScriptContext {
  /**
   * Discovery inputs and ownership metadata shared by compiler extraction rules.
   */
  workspace: AnalysisContext;

  /**
   * Selected parsed source files, excluding dependency implementation bodies.
   */
  files: ts.SourceFile[];

  /**
   * Portable evidence accumulated by the current language analyzer and its rules.
   */
  fragment: AnalysisFragment;

  /**
   * Recover the captured source input that owns a compiler node.
   */
  source(node: ts.Node): SourceFile;

  /**
   * Convert compiler positions to portable source coordinates.
   */
  location(node: ts.Node): {
    /**
     * Source identity relative to the analyzed workspace root.
     */
    file: string;

    /**
     * One-based line at the start of the source occurrence.
     */
    line: number;

    /**
     * Optional one-based UTF-16 column at the start of the occurrence.
     */
    column: number;

    /**
     * One-based line at the exclusive end of the source range.
     */
    endLine: number;

    /**
     * Optional one-based UTF-16 column at the exclusive end of the range.
     */
    endColumn: number;
  };

  /**
   * Resolve aliases and default exports to the underlying compiler declaration.
   */
  declaration(node: ts.Node): ts.Declaration | undefined;

  /**
   * Follow imports to source value bindings without substituting destructured type members.
   */
  binding(node: ts.Node): ts.Declaration | undefined;

  /**
   * Inspect a source value's compiler type without introducing dependency bodies into the graph.
   */
  type(node: ts.Node): ts.Type | undefined;

  /**
   * Identify the explicitly selected declaration provider owning a compiler node.
   */
  declarationProvider(node: ts.Node): TypeScriptDeclarations | undefined;

  /**
   * Resolve a captured implementation exported by a literal dynamic import, without loading code.
   */
  moduleExport(node: ts.CallExpression, name: string): GraphNode | undefined;

  /**
   * Find a captured constant, default expression, or named declaration exported by a literal dynamic import.
   */
  moduleExportValue(node: ts.CallExpression, name: string): ts.Expression | undefined;

  /**
   * Check whether a value names a specific export of a captured workspace module.
   */
  isSourceExport(node: ts.Node, file: string, name: string): boolean;

  /**
   * Follow captured source arguments and object values while retaining their supplying callers.
   */
  values(node: ts.Node, path?: readonly string[]): SourceValue[] | undefined;

  /**
   * Captured writes that can replace an input or any member on its access path.
   */
  writes(node: ts.Node, path?: readonly string[]): readonly (ts.Node | undefined)[];

  /**
   * Captured application invocations distinguish exclusively runtime-provided callback inputs.
   */
  callSites(node: ts.Node): readonly (ts.CallExpression | ts.NewExpression)[];

  /**
   * Resolve selected runtime or class-owned methods on a captured value's member path.
   */
  memberTarget(
    node: ts.Node,
    path: readonly string[],
    type?: ts.Type,
    producer?: GraphNode,
  ): GraphNode | undefined;

  /**
   * Retain an instantiated member signature from the compiler owning its source value.
   */
  memberType(node: ts.Node, path: readonly string[], type?: ts.Type): ts.Type | undefined;

  /**
   * Find a registered graph function for a syntax node or resolved symbol.
   */
  target(node: ts.Node): GraphNode | undefined;

  /**
   * Find the lexical function or materialize a module-initialization entry point.
   */
  owner(node: ts.Node): GraphNode;

  /**
   * Attribute module-level evaluation inside a handler expression to the one entry it serves, so
   * values a factory call receives belong to that entry instead of to module initialization.
   */
  adopt(node: ts.Node, entry: GraphNode): void;

  /**
   * Evaluate supported static string forms without executing target code.
   */
  value(node: ts.Node | undefined, seen?: Set<ts.Node>): string | undefined;

  /**
   * Identify a symbol's supplying module and original export name.
   */
  imported(node: ts.Node):
    | {
        /**
         * Import specifier identifying the library that supplies a symbol.
         */
        module: string;

        /**
         * Original exported name before local aliasing, including default and namespace imports.
         */
        name: string;

        /**
         * Captured file declaring the supplying import, including workspace re-exports.
         */
        declarationFile?: string;
      }
    | undefined;

  /**
   * Identify a declared external import while retaining the absence of its implementation bodies.
   */
  dependency(node: ts.Node): GraphNode | undefined;

  /**
   * Resolve callable SDK values while retaining uncertainty for application-supplied callback fields.
   */
  libraryTarget(node: ts.Node): GraphNode | undefined;

  /**
   * Name the package whose untyped import produced a value, through source functions and
   * reassignments that all return it.
   */
  untypedModule(node: ts.Node): string | undefined;

  /**
   * Register a source-derived node with optional framework ownership and runtime overrides.
   */
  addNode(kind: NodeKind, label: string, node: ts.Node, overrides?: Partial<GraphNode>): GraphNode;

  /**
   * Record a source occurrence and extraction rule for a relationship between two nodes.
   */
  addEdge(
    from: GraphNode,
    to: GraphNode,
    node: ts.Node,
    kind: string,
    confidence: GraphEdge["confidence"],
    evidence: string,
    protocol?: string,
  ): GraphEdge;
}

/**
 * A language adapter can host independently replaceable framework extraction rules.
 */
export interface TypeScriptRule {
  /**
   * Framework extraction-rule identifier.
   */
  id: string;

  /**
   * Register framework nodes and handlers before ordinary call traversal begins.
   */
  prepare?(): void;

  /**
   * Extract framework evidence; return true to suppress a generic unresolved-call record.
   */
  call?(node: ts.CallExpression): boolean | void;

  /**
   * Contribute framework-derived static strings without executing the analyzed application.
   */
  value?(node: ts.Node): string | undefined;

  /**
   * Contribute framework-proven values to source flow without introducing framework names here.
   */
  resolveValue?(node: ts.Node, path: readonly string[]): SourceValue[] | undefined;

  /**
   * Explain why the code holding an otherwise unresolved call never runs from the analyzed
   * sources, so the call is reported as unreached code rather than as a resolution gap.
   */
  unreached?(node: ts.CallExpression): string | undefined;
}

/**
 * Factories isolate mutable rule state between analysis runs.
 */
export type TypeScriptRuleFactory = (context: TypeScriptContext) => TypeScriptRule;

/**
 * Explicitly selected runtime providers supply declarations without loading dependency implementations.
 */
export interface TypeScriptDeclarations {
  /**
   * Public package identity used for graph boundaries rather than local installation paths.
   */
  name: string;

  /**
   * Installed provider directory bounding every declaration path.
   */
  root: string;

  /**
   * Package-relative declaration files selected by the runtime provider.
   */
  files: readonly string[];

  /**
   * Optional global declaration roots; an empty list loads selected files only through source imports.
   */
  entryFiles?: readonly string[];

  /**
   * Optional workspace project roots whose compiler programs receive these ambient declarations.
   */
  projects?: readonly string[];

  /**
   * Optional compiler libraries that must already be enabled before ambient augmentation applies.
   */
  requiresLibraries?: readonly string[];

  /**
   * Platform providers distinguish runtime standards from third-party package signatures.
   */
  standard?: boolean;

  /**
   * Installed declaration package version, independent of runtime implementation capture.
   */
  version?: string;
}

/**
 * Walk syntax without relying on regular expressions or executing project code.
 */
export function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/**
 * Callee metadata never includes argument bodies, even for chained factory calls.
 */
export function expressionLabel(node: ts.Node): string {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node))
    return `${expressionLabel(node.expression)}.${node.name.text}`;
  if (ts.isElementAccessExpression(node))
    return `${expressionLabel(node.expression)}[${node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text.slice(0, 80) : "computed"}]`;
  if (ts.isCallExpression(node) || ts.isNewExpression(node))
    return `${expressionLabel(node.expression)}()`;
  if (
    ts.isAwaitExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node)
  )
    return expressionLabel(node.expression);
  return ts.SyntaxKind[node.kind];
}

/**
 * Only functions with implementations become graph symbols.
 */
function implemented(
  node: ts.Node,
): node is
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.ConstructorDeclaration {
  return (
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)) &&
    Boolean(node.body)
  );
}

/**
 * Syntax metrics exclude nested function bodies owned by other symbols.
 */
function metrics(node: ts.Node, file: ts.SourceFile) {
  let branches = 0;
  let dataTransforms = 0;

  /**
   * Count supported syntax while leaving nested implementations to their own symbols.
   */
  const visit = (child: ts.Node) => {
    if (child !== node && implemented(child)) return;
    if (
      ts.isIfStatement(child) ||
      ts.isConditionalExpression(child) ||
      ts.isCaseClause(child) ||
      ts.isCatchClause(child) ||
      ts.isForStatement(child) ||
      ts.isForOfStatement(child) ||
      ts.isForInStatement(child) ||
      ts.isWhileStatement(child) ||
      ts.isDoStatement(child)
    )
      branches++;
    if (
      ts.isBinaryExpression(child) &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(child.operatorToken.kind)
    )
      branches++;
    if (
      ts.isCallExpression(child) &&
      ts.isPropertyAccessExpression(child.expression) &&
      ["map", "filter", "reduce", "sort", "flatMap", "groupBy"].includes(child.expression.name.text)
    )
      dataTransforms++;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return {
    lines:
      file.getLineAndCharacterOfPosition(node.end).line -
      file.getLineAndCharacterOfPosition(node.getStart(file)).line +
      1,
    branches,
    dataTransforms,
  };
}

/**
 * Build programs in their own tsconfig scopes; cross-file identity uses source positions.
 */
export function createTypeScriptAdapter(
  ruleFactories: TypeScriptRuleFactory[] = [],
  extensions: readonly string[] = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"],
  compilerLibraries: readonly string[] = [],
  declarationPackages: readonly TypeScriptDeclarations[] = [],
): LanguageAdapter {
  if (compilerLibraries.some((name) => !/^lib\.[a-z0-9.]+\.d\.ts$/.test(name)))
    throw new Error("Compiler libraries must name bundled TypeScript declaration files");
  const declarations = new Map<string, TypeScriptDeclarations>();
  const declarationRoots = new Set<string>();
  for (const provider of declarationPackages)
    for (const path of provider.files) {
      const filename = resolve(provider.root, path);
      const within = relative(resolve(provider.root), filename);
      if (
        isAbsolute(within) ||
        within === ".." ||
        within.startsWith("../") ||
        within.startsWith("..\\") ||
        !/\.d\.[cm]?ts$/.test(filename)
      )
        throw new Error("Runtime declarations must stay inside their provider package");
      declarations.set(filename, provider);
      // Module resolution reports physical paths, so linked provider roots must match them too.
      declarations.set(resolve(ts.sys.realpath?.(filename) ?? filename), provider);
    }
  for (const provider of declarationPackages)
    for (const path of provider.entryFiles ?? provider.files) {
      if (!provider.files.includes(path))
        throw new Error("Declaration roots must be selected package files");
      const filename = resolve(provider.root, path);
      declarationRoots.add(resolve(ts.sys.realpath?.(filename) ?? filename));
    }
  return {
    id: "typescript",
    /**
     * Derive source ownership from this ecosystem's package manifests without executing them.
     */
    async discover(root, exclude) {
      const paths = await listWorkspacePaths(
        root,
        [],
        ["**/node_modules/**", "**/dist/**", "**/build/**", ...(exclude ?? [])],
      );
      const projects = [];
      for (const path of paths.filter(
        (path) => path === "package.json" || path.endsWith("/package.json"),
      )) {
        const manifest = JSON.parse(await readFile(resolve(root, path), "utf8"));
        const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
        projects.push({
          root: directory,
          name: typeof manifest.name === "string" ? manifest.name : directory,
          runtime: "node",
        });
      }
      return {
        projects,
        exclude: ["**/node_modules/**", "**/dist/**", "**/*.d.ts", "**/*.d.mts", "**/*.d.cts"],
      };
    },
    extensions,

    /**
     * Resolve selected source symbols and apply independent framework extraction rules.
     */
    async analyze(workspace) {
      const fragment = emptyFragment();
      fragment.callBoundaries = [];
      const configuration = new Map<string, string | undefined>();
      /**
       * Compiler configuration and package metadata affect interpretation without counting as source coverage.
       */
      const readConfiguration = (filename: string): string | undefined => {
        filename = resolve(filename);
        if (configuration.has(filename)) return configuration.get(filename);
        const path = portable(relative(workspace.root, filename));
        // Explicit declaration providers remain available even when their bodies are excluded from capture.
        if (
          !declarations.has(filename) &&
          !isAbsolute(path) &&
          !path.startsWith("../") &&
          workspacePathExcluded(path, workspace.exclude ?? [])
        )
          return;
        const contents = ts.sys.readFile(filename);
        configuration.set(filename, contents);
        const input = filename.replaceAll("\\", "/").split("/").includes("node_modules")
          ? undefined
          : configurationInput(workspace.root, filename, contents);
        if (input) {
          fragment.inputs ??= [];
          if (!fragment.inputs.some((value) => value.file === input.file))
            fragment.inputs.push(input);
        }
        return contents;
      };
      for (const root of new Set([".", ...workspace.projects.map((project) => project.root)]))
        readConfiguration(resolve(workspace.root, root, "package.json"));
      for (const filename of [
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "package-lock.json",
        "yarn.lock",
      ])
        readConfiguration(resolve(workspace.root, filename));
      const sourceByPath = new Map(workspace.files.map((file) => [resolve(file.absolute), file]));
      workspace.onProgress?.("TypeScript: reading workspace metadata");
      const modules = await workspaceModules(workspace, sourceByPath, readConfiguration);
      const localModule = modules.resolve;
      const scopes = new Map<string, SourceFile[]>();
      const configPaths = new Map<string, string>();
      for (const file of workspace.files) {
        const config =
          ts.findConfigFile(
            dirname(file.absolute),
            (path) =>
              !workspacePathExcluded(
                relative(workspace.root, path).replaceAll("\\", "/"),
                workspace.exclude ?? [],
              ) && ts.sys.fileExists(path),
          ) ?? "";
        const key = JSON.stringify([config, file.projectId]);
        configPaths.set(key, config);
        const list = scopes.get(key) ?? [];
        list.push(file);
        scopes.set(key, list);
      }
      const parsed = new Map<string, ts.SourceFile>();
      const checkers = new Map<ts.SourceFile, ts.TypeChecker>();
      const optionsByFile = new Map<string, ts.CompilerOptions>();
      const caches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();
      const selectedImports = new Map<ts.CompilerOptions, Set<string>>();
      const physicalModulePaths = new Map<string, string>();
      const packageTypeEntries = new Map<string, string | undefined>();

      /**
       * Cache the metadata fallback for runtime-only package exports.
       */
      function packageTypeEntry(provider: TypeScriptDeclarations): string | undefined {
        if (!packageTypeEntries.has(provider.root)) {
          const manifest = ts.sys.readFile(resolve(provider.root, "package.json"));
          const metadata: unknown = manifest ? JSON.parse(manifest) : undefined;
          const entry =
            metadata && typeof metadata === "object"
              ? "types" in metadata
                ? metadata.types
                : "typings" in metadata
                  ? metadata.typings
                  : undefined
              : undefined;
          const candidate = typeof entry === "string" ? resolve(provider.root, entry) : undefined;
          packageTypeEntries.set(
            provider.root,
            candidate && declarations.get(candidate)?.root === provider.root
              ? candidate
              : undefined,
          );
        }
        return packageTypeEntries.get(provider.root);
      }

      /**
       * Canonicalize installed paths without repeating filesystem probes under linked workspaces.
       */
      function physicalModule(filename: string): string {
        if (!physicalModulePaths.has(filename))
          physicalModulePaths.set(filename, resolve(ts.sys.realpath?.(filename) ?? filename));
        return physicalModulePaths.get(filename)!;
      }
      const defaults: ts.CompilerOptions = {
        target: ts.ScriptTarget.Latest,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        allowJs: true,
        noEmit: true,
        skipLibCheck: true,
        noLib: false,
        lib: ["lib.es2023.d.ts"],
        noResolve: true,
      };
      for (const [scope, inputs] of scopes) {
        const configPath = configPaths.get(scope)!;
        let options: ts.CompilerOptions = defaults;
        if (configPath) {
          const config = ts.readConfigFile(configPath, readConfiguration);
          if (config.error)
            fragment.diagnostics.push({
              code: "TSCONFIG",
              message: ts.flattenDiagnosticMessageText(config.error.messageText, " "),
              file: portable(relative(workspace.root, configPath)),
            });
          else {
            const result = ts.parseJsonConfigFileContent(
              config.config,
              { ...ts.sys, readFile: readConfiguration },
              dirname(configPath),
            );
            options = { ...defaults, ...result.options };
            for (const error of result.errors.filter((error) => error.code !== 18003))
              fragment.diagnostics.push({
                code: "TSCONFIG",
                message: ts.flattenDiagnosticMessageText(error.messageText, " "),
                file: portable(relative(workspace.root, configPath)),
              });
          }
        }
        for (const input of inputs) optionsByFile.set(resolve(input.absolute), options);
      }
      const libraryRoot = dirname(ts.getDefaultLibFilePath(defaults));

      // Whether each compiler file is a standard library, by file name.
      const standardLibraries = new Map<string, boolean>();
      /**
       * Only compiler-supplied libraries augment captured inputs; dependency bodies stay excluded.
       */
      const standardLibrary = (filename: string) => {
        // Value flow asks for the same few files very often, and path arithmetic dominates then.
        let standard = standardLibraries.get(filename);
        if (standard === undefined) {
          const path = relative(libraryRoot, filename);
          standard =
            declarations.has(resolve(filename)) ||
            (!isAbsolute(path) && !path.startsWith("..") && filename.endsWith(".d.ts"));
          standardLibraries.set(filename, standard);
        }
        return standard;
      };
      // Declaration providers by compiler file name, for the same reason.
      const providers = new Map<string, TypeScriptDeclarations | undefined>();
      const programs = new Map<string, ts.Program>();
      const declarationSyntax = new Map<string, ts.SourceFile>();
      for (const inputs of scopes.values()) {
        const options = optionsByFile.get(resolve(inputs[0].absolute)) ?? defaults;
        const projectRoot = workspace.projects.find(
          (project) => project.id === inputs[0].projectId,
        )?.root;
        const scopedRoots = [...declarationRoots].filter((filename) => {
          const provider = declarations.get(filename)!;
          const projectMatches =
            !provider.projects ||
            (projectRoot !== undefined && provider.projects.includes(projectRoot));
          const librariesMatch =
            !provider.requiresLibraries ||
            provider.requiresLibraries.every((library) =>
              (options.lib ?? defaults.lib)?.includes(library),
            );
          return projectMatches && librariesMatch;
        });
        const identity = JSON.stringify([options, scopedRoots]);
        const compilerAugmentations = scopedRoots.filter(
          (filename) => resolve(dirname(filename)) === resolve(libraryRoot),
        );
        let program = programs.get(identity);
        if (!program) {
          const compilerOptions = {
            ...options,
            noResolve: false,
            noEmit: true,
            types: [],
            lib: [
              ...new Set([
                ...(options.lib ?? defaults.lib ?? []),
                ...compilerLibraries,
                ...compilerAugmentations.map((filename) => basename(filename)),
              ]),
            ],
          };
          const host = ts.createCompilerHost(compilerOptions, true);
          host.getSourceFile = (fileName, languageVersion) => {
            const input = sourceByPath.get(resolve(fileName));
            const syntaxKey = JSON.stringify([
              resolve(fileName),
              languageVersion,
              compilerOptions.module,
              compilerOptions.moduleDetection,
            ]);
            if (!input) {
              const cached = declarationSyntax.get(syntaxKey);
              if (cached) return cached;
            }
            const text =
              input?.text ?? (standardLibrary(fileName) ? readConfiguration(fileName) : undefined);
            if (text === undefined) return;
            const file = ts.createSourceFile(fileName, text, languageVersion, true);
            if (!input) declarationSyntax.set(syntaxKey, file);
            return file;
          };
          host.resolveModuleNameLiterals = (
            literals,
            containingFile,
            _redirected,
            _options,
            containingSourceFile,
          ) => {
            const options = optionsByFile.get(resolve(containingFile)) ?? compilerOptions;
            let cache = caches.get(options);
            if (!cache) {
              cache = ts.createModuleResolutionCache(
                workspace.root,
                (path) => (ts.sys.useCaseSensitiveFileNames ? path : path.toLowerCase()),
                options,
              );
              caches.set(options, cache);
            }
            return literals.map((literal) => {
              const name = literal.text;
              const mode = ts.getModeForUsageLocation(containingSourceFile, literal, options);
              const result = ts.resolveModuleName(
                name,
                containingFile,
                options,
                ts.sys,
                cache,
                undefined,
                mode,
              );
              const local = localModule(name, options, result.resolvedModule);
              /**
               * Observe actual selected declarations separately from a failed symbol lookup.
               */
              function selected(module: ts.ResolvedModuleFull) {
                if (declarations.has(resolve(module.resolvedFileName))) {
                  let supplied = selectedImports.get(options);
                  if (!supplied) selectedImports.set(options, (supplied = new Set()));
                  supplied.add(`${resolve(containingFile)}\0${name}`);
                }
                return { ...result, resolvedModule: module };
              }
              if (
                local &&
                (sourceByPath.has(resolve(local.resolvedFileName)) ||
                  declarations.has(resolve(local.resolvedFileName)))
              )
                return selected(local);
              if (!local && (name.startsWith(".") || options.paths)) {
                // Captured extensionless imports can be valid in the application's bundler.
                const compatible = localModule(
                  name,
                  options,
                  ts.resolveModuleName(name, containingFile, options, ts.sys, cache).resolvedModule,
                );
                if (compatible && sourceByPath.has(resolve(compatible.resolvedFileName)))
                  return selected(compatible);
              }
              const entries = new Map<string, ts.ResolvedModuleFull>();
              for (const provider of declarationPackages) {
                const packageName = provider.name.startsWith("@types/")
                  ? provider.name.slice(7).replace("__", "/")
                  : provider.name;
                const runtimeName =
                  provider.name.startsWith("@types/") && packageName.includes("/")
                    ? "@" + packageName
                    : packageName;
                if (name !== runtimeName && !name.startsWith(runtimeName + "/")) continue;
                if (provider.projects && !provider.projects.includes(projectRoot ?? "")) continue;
                const installed = local && physicalModule(local.resolvedFileName);
                if (local && installed && declarations.get(installed)?.root === provider.root)
                  return selected({ ...local, resolvedFileName: installed });
                const fallback = ts.resolveModuleName(
                  name,
                  resolve(provider.root, "__flower_types__.ts"),
                  options,
                  ts.sys,
                  cache,
                  undefined,
                  mode,
                ).resolvedModule;
                const selectedFile = fallback && physicalModule(fallback.resolvedFileName);
                if (fallback && selectedFile && declarations.has(selectedFile))
                  entries.set(selectedFile, { ...fallback, resolvedFileName: selectedFile });
                if (name !== runtimeName || !installed) continue;
                const physical = relative(provider.root, installed);
                if (isAbsolute(physical) || physical === ".." || physical.startsWith(`..${sep}`))
                  continue;
                const filename = packageTypeEntry(provider);
                if (!filename) continue;
                const extension = filename.endsWith(".d.mts")
                  ? ts.Extension.Dmts
                  : filename.endsWith(".d.cts")
                    ? ts.Extension.Dcts
                    : ts.Extension.Dts;
                return selected({
                  resolvedFileName: filename,
                  extension,
                  isExternalLibraryImport: true,
                });
              }
              return entries.size === 1
                ? selected([...entries.values()][0])
                : { ...result, resolvedModule: local };
            });
          };
          workspace.onProgress?.(`TypeScript: building compiler program ${programs.size + 1}`);
          program = ts.createProgram(
            [
              ...workspace.files.map((file) => file.absolute),
              ...scopedRoots.filter((filename) => !compilerAugmentations.includes(filename)),
            ],
            compilerOptions,
            host,
          );
          programs.set(identity, program);
        }
        const checker = program.getTypeChecker();
        const selected = new Set(inputs.map((input) => resolve(input.absolute)));
        for (const file of program.getSourceFiles())
          if (sourceByPath.has(resolve(file.fileName))) {
            if (selected.has(resolve(file.fileName))) parsed.set(resolve(file.fileName), file);
            checkers.set(file, checker);
          }
        for (const error of program.getSyntacticDiagnostics())
          if (error.file && selected.has(resolve(error.file.fileName)))
            fragment.diagnostics.push({
              code: "TS_SYNTAX",
              message: ts.flattenDiagnosticMessageText(error.messageText, " "),
              file: sourceByPath.get(resolve(error.file.fileName))!.path,
              line: error.file.getLineAndCharacterOfPosition(error.start ?? 0).line + 1,
            });
      }
      const functions = new Map<string, GraphNode>();
      const implementations = new Map<string, ts.FunctionLikeDeclaration>();
      const nodes = new Map<string, GraphNode>();
      const filePaths = new WeakMap<ts.SourceFile, string>();

      /**
       * Normalize a compiler file path once, including files from other compiler scopes.
       */
      const filePath = (file: ts.SourceFile) => {
        let path = filePaths.get(file);
        if (path === undefined) {
          path = resolve(file.fileName);
          filePaths.set(file, path);
        }
        return path;
      };

      /**
       * Match declarations across compiler nodes by file identity and syntax offset.
       */
      const key = (node: ts.Node) => `${filePath(node.getSourceFile())}@${node.getStart()}`;

      const canonicalDeclarations = new Map<ts.SourceFile, Map<string, ts.Node>>();
      /**
       * Keep declaration identity stable when importing a source owned by another compiler scope.
       */
      const canonical = (node: ts.Declaration): ts.Declaration => {
        const original = node.getSourceFile();
        const file = parsed.get(filePath(original));
        if (!file || file === original) return node;
        let index = canonicalDeclarations.get(file);
        if (!index) {
          index = new Map();
          walk(file, (child) => index!.set(`${child.kind}@${child.getStart()}`, child));
          canonicalDeclarations.set(file, index);
        }
        return (index.get(`${node.kind}@${node.getStart()}`) as ts.Declaration | undefined) ?? node;
      };

      /**
       * Recover the captured source input that owns a compiler node.
       */
      const source = (node: ts.Node) => sourceByPath.get(filePath(node.getSourceFile()))!;

      /**
       * Convert zero-based compiler positions to portable one-based UTF-16 source ranges.
       */
      const location = (node: ts.Node) => {
        const file = node.getSourceFile();
        const start = file.getLineAndCharacterOfPosition(node.getStart(file)),
          end = file.getLineAndCharacterOfPosition(node.end);
        return {
          file: source(node).path,
          line: start.line + 1,
          column: start.character + 1,
          endLine: end.line + 1,
          endColumn: end.character + 1,
        };
      };

      /**
       * Completed effective types are reused unless their inference was cut short by a cycle.
       */
      const effectiveTypes = new Map<ts.Node, ts.Type | undefined>();

      /**
       * Count cycle cuts so a result that depended on an unfinished ancestor is not reused.
       */
      let effectiveTypeCycles = 0;

      /**
       * Selected runtime declarations may replace another runtime's ambient any placeholder.
       * Source shadows and conflicting concrete declarations never participate in this fallback.
       */
      const effectiveType = (node: ts.Node, seen = new Set<ts.Node>()): ts.Type | undefined => {
        if (effectiveTypes.has(node)) return effectiveTypes.get(node);
        const checker = checkers.get(node.getSourceFile());
        if (!checker) return;
        const original = checker.getTypeAtLocation(node);
        if (!(original.flags & ts.TypeFlags.Any)) return original;
        if (seen.has(node)) {
          effectiveTypeCycles++;
          return original;
        }
        const cycles = effectiveTypeCycles;
        const result = inferEffectiveType(node, original, checker, new Set([...seen, node]));
        if (effectiveTypeCycles === cycles) effectiveTypes.set(node, result);
        return result;
      };

      /**
       * A string `replace` callback receives the match and its capture groups as strings, which the
       * standard declarations type as `any[]`. See ECMA-262 GetSubstitution and String.prototype.replace.
       */
      const replacementCapture = (parameter: ts.ParameterDeclaration, checker: ts.TypeChecker) => {
        const callback = parameter.parent;
        const call = callback.parent;
        if (
          !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ||
          parameter.dotDotDotToken ||
          !ts.isCallExpression(call) ||
          call.arguments[1] !== callback ||
          !ts.isPropertyAccessExpression(call.expression) ||
          !["replace", "replaceAll"].includes(call.expression.name.text) ||
          !(
            (checker.getBaseConstraintOfType(checker.getTypeAtLocation(call.expression.expression))
              ?.flags ?? 0) & ts.TypeFlags.StringLike
          )
        )
          return false;
        const pattern = call.arguments[0];
        if (!pattern || !ts.isRegularExpressionLiteral(pattern)) return false;
        const end = pattern.text.lastIndexOf("/");
        let groups: number;
        try {
          groups = new RegExp(`${pattern.text.slice(1, end)}|`).exec("")!.length - 1;
        } catch {
          return false;
        }
        const index = callback.parameters.indexOf(parameter);
        return index >= 0 && index <= groups;
      };

      /**
       * Refine an ambient any type through selected declarations, const initializers, members, and calls.
       */
      const inferEffectiveType = (
        node: ts.Node,
        original: ts.Type,
        checker: ts.TypeChecker,
        visited: Set<ts.Node>,
      ): ts.Type | undefined => {
        if (ts.isIdentifier(node)) {
          let symbol = checker.getSymbolAtLocation(node);
          if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol);
          const selected = symbol?.declarations?.filter(
            (declaration) =>
              ts.isVariableDeclaration(declaration) &&
              declaration.type &&
              declarations.get(resolve(declaration.getSourceFile().fileName))?.standard,
          ) as ts.VariableDeclaration[] | undefined;
          if (
            selected?.length &&
            symbol?.declarations?.every(
              (declaration) =>
                declarations.get(resolve(declaration.getSourceFile().fileName))?.standard &&
                (ts.isVariableDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)),
            )
          ) {
            const types = selected
              .map((declaration) => checker.getTypeFromTypeNode(declaration.type!))
              .filter((type) => !(type.flags & ts.TypeFlags.Any));
            if (types.length && types.every((type) => type === types[0])) {
              fragment.diagnostics.push({
                code: "RUNTIME_DECLARATION_FALLBACK",
                file: source(node).path,
                line: location(node).line,
                message: `${node.text}: selected concrete runtime declarations refine an ambient any placeholder; implementations remain excluded.`,
              });
              return types[0];
            }
          }
          const binding = symbol?.valueDeclaration;
          if (
            binding &&
            ts.isVariableDeclaration(binding) &&
            ts.isVariableDeclarationList(binding.parent) &&
            binding.parent.flags & ts.NodeFlags.Const &&
            binding.initializer
          )
            return effectiveType(binding.initializer, visited) ?? original;
          if (binding && ts.isParameter(binding) && replacementCapture(binding, checker))
            return checker.getStringType();
        }
        if (ts.isPropertyAccessExpression(node)) {
          const receiver = effectiveType(node.expression, visited);
          const member = receiver?.getProperty(node.name.text);
          if (member) return checker.getTypeOfSymbolAtLocation(member, node);
        }
        if (ts.isCallExpression(node)) {
          const signature = checker.getResolvedSignature(node);
          const resolved = signature?.declaration && signature.getReturnType();
          if (resolved && !(resolved.flags & ts.TypeFlags.Any)) return resolved;
          const values = effectiveType(node.expression, visited)
            ?.getCallSignatures()
            .map((signature) => signature.getReturnType());
          if (
            values?.length &&
            !(values[0].flags & ts.TypeFlags.Any) &&
            values.every(
              (type) => type === values[0] || (type.symbol && type.symbol === values[0].symbol),
            )
          )
            return values[0];
          const returned = completeFactoryReturns(declaration(node.expression));
          const inferred = returned?.map((value) => effectiveType(value, visited));
          if (
            inferred?.length &&
            inferred.every(
              (type) =>
                type &&
                !(type.flags & ts.TypeFlags.Any) &&
                (type === inferred[0] || (type.symbol && type.symbol === inferred[0]?.symbol)),
            )
          )
            return inferred[0];
        }
        if (ts.isAwaitExpression(node)) {
          const value = effectiveType(node.expression, visited);
          if (value) return checker.getAwaitedType(value);
        }
        return original;
      };

      // Declarations of nodes the compiler alone resolves, which do not change during analysis.
      const resolvedDeclarations = new WeakMap<ts.Node, ts.Declaration | undefined>();
      // Lexical bindings by node, for the same reason.
      const bindings = new WeakMap<ts.Node, ts.Declaration | undefined>();

      /**
       * Resolve imports, destructured namespace members, and default exports without alias cycles.
       */
      const declaration = (
        node: ts.Node,
        seen = new Set<ts.Node>(),
      ): ts.Declaration | undefined => {
        // A property access may fall back to inferred types, which value flow refines.
        const stable = seen.size === 0 && !ts.isPropertyAccessExpression(node);
        if (stable && resolvedDeclarations.has(node)) return resolvedDeclarations.get(node);
        const result = resolveDeclaration(node, seen);
        if (stable) resolvedDeclarations.set(node, result);
        return result;
      };

      /**
       * Resolve the declaration of a node; see {@link declaration}.
       */
      const resolveDeclaration = (
        node: ts.Node,
        seen: Set<ts.Node>,
      ): ts.Declaration | undefined => {
        if (seen.has(node)) return;
        const checker = checkers.get(node.getSourceFile());
        if (!checker) return;
        let symbol = checker.getSymbolAtLocation(node);
        if (!symbol && ts.isPropertyAccessExpression(node))
          symbol = effectiveType(node.expression)?.getProperty(node.name.text);
        if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration))
          symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol);
        let result =
          symbol?.declarations?.find(implemented) ??
          symbol?.valueDeclaration ??
          symbol?.declarations?.[0];
        if (
          result &&
          ts.isBindingElement(result) &&
          !result.dotDotDotToken &&
          ts.isObjectBindingPattern(result.parent) &&
          ts.isVariableDeclaration(result.parent.parent) &&
          result.parent.parent.initializer
        ) {
          const name = result.propertyName ?? result.name;
          if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
            let member = checker
              .getTypeAtLocation(result.parent.parent.initializer)
              .getProperty(name.text);
            if (member && member.flags & ts.SymbolFlags.Alias)
              member = checker.getAliasedSymbol(member);
            result =
              member?.declarations?.find(implemented) ??
              member?.valueDeclaration ??
              member?.declarations?.[0] ??
              result;
          }
        }
        if (result && ts.isExportAssignment(result)) {
          const expression = result.expression;
          if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression))
            return canonical(expression);
          return declaration(expression, new Set([...seen, node]));
        }
        return result && canonical(result);
      };

      /**
       * Identify the supplying module and original export name before resolving an import alias.
       */
      const imported = (
        node: ts.Node,
        seen = new Set<ts.Node>(),
      ):
        | {
            /**
             * Import specifier identifying the library that supplies a symbol.
             */
            module: string;

            /**
             * Original exported name before local aliasing, including default and namespace imports.
             */
            name: string;

            /**
             * Source declaration ownership retained across workspace import boundaries.
             */
            declarationFile?: string;
          }
        | undefined => {
        if (seen.has(node)) return;
        seen.add(node);
        if (
          ts.isAwaitExpression(node) ||
          ts.isParenthesizedExpression(node) ||
          ts.isAsExpression(node)
        )
          return imported(node.expression, seen);
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length === 1 &&
          ts.isStringLiteralLike(node.arguments[0])
        )
          return { module: node.arguments[0].text, name: "*", declarationFile: source(node).path };
        const checker = checkers.get(node.getSourceFile());
        const symbol = checker?.getSymbolAtLocation(node);
        for (const decl of symbol?.declarations ?? []) {
          if (
            ts.isVariableDeclaration(decl) &&
            decl.initializer &&
            ts.isVariableDeclarationList(decl.parent) &&
            decl.parent.flags & ts.NodeFlags.Const
          ) {
            const value = imported(decl.initializer, seen);
            if (value) return value;
          }
          if (
            ts.isBindingElement(decl) &&
            !decl.dotDotDotToken &&
            ts.isObjectBindingPattern(decl.parent)
          ) {
            const container = decl.parent.parent;
            const key = decl.propertyName ?? decl.name;
            if (
              ts.isVariableDeclaration(container) &&
              container.initializer &&
              ts.isVariableDeclarationList(container.parent) &&
              container.parent.flags & ts.NodeFlags.Const &&
              (ts.isIdentifier(key) || ts.isStringLiteralLike(key))
            ) {
              const value = imported(container.initializer, seen);
              if (value)
                return {
                  ...value,
                  name: value.name === "*" ? key.text : `${value.name}.${key.text}`,
                };
            }
          }
          let cursor: ts.Node | undefined = decl;
          while (cursor && !ts.isImportDeclaration(cursor) && !ts.isExportDeclaration(cursor))
            cursor = cursor.parent;
          if (
            cursor &&
            (ts.isImportDeclaration(cursor) || ts.isExportDeclaration(cursor)) &&
            cursor.moduleSpecifier &&
            ts.isStringLiteral(cursor.moduleSpecifier)
          ) {
            const direct = {
              module: cursor.moduleSpecifier.text,
              declarationFile: sourceByPath.get(resolve(cursor.getSourceFile().fileName))?.path,
              name:
                ts.isImportSpecifier(decl) || ts.isExportSpecifier(decl)
                  ? (decl.propertyName ?? decl.name).text
                  : ts.isImportClause(decl)
                    ? "default"
                    : "*",
            };
            const options = optionsByFile.get(filePath(node.getSourceFile())) ?? defaults;
            const module = localModule(
              direct.module,
              options,
              ts.resolveModuleName(
                direct.module,
                node.getSourceFile().fileName,
                options,
                ts.sys,
                caches.get(options),
              ).resolvedModule,
            );
            const file = module && parsed.get(resolve(module.resolvedFileName));
            const localChecker = file && checkers.get(file);
            const moduleSymbol = file && localChecker?.getSymbolAtLocation(file);
            const exported =
              moduleSymbol &&
              localChecker
                ?.getExportsOfModule(moduleSymbol)
                .find((item) => item.name === direct.name);
            for (const exportedDeclaration of exported?.declarations ?? []) {
              if (ts.isExportSpecifier(exportedDeclaration)) {
                const parent = exportedDeclaration.parent.parent;
                if (
                  ts.isExportDeclaration(parent) &&
                  parent.moduleSpecifier &&
                  ts.isStringLiteralLike(parent.moduleSpecifier)
                ) {
                  const expression = exportedDeclaration.propertyName ?? exportedDeclaration.name;
                  const result = imported(expression, new Set(seen));
                  if (result && result.module !== direct.module) return result;
                  if (
                    modules.external(parent.moduleSpecifier.text, parent.getSourceFile().fileName)
                  )
                    return {
                      module: parent.moduleSpecifier.text,
                      name: expression.text,
                      declarationFile: source(parent).path,
                    };
                } else {
                  const result = imported(
                    exportedDeclaration.propertyName ?? exportedDeclaration.name,
                    new Set(seen),
                  );
                  if (result) return result;
                }
              } else if (ts.isExportAssignment(exportedDeclaration)) {
                const result = imported(exportedDeclaration.expression, new Set(seen));
                if (result) return result;
              } else if (
                ts.isImportSpecifier(exportedDeclaration) ||
                ts.isImportClause(exportedDeclaration)
              ) {
                const result = imported(exportedDeclaration.name!, new Set(seen));
                if (result) return result;
              }
            }
            return direct;
          }
        }
      };

      /**
       * Register source evidence once and derive execution and ownership metadata.
       */
      const addNode: TypeScriptContext["addNode"] = (kind, label, node, overrides = {}) => {
        const input = source(node);
        const project = workspace.projects.find((project) => project.id === input.projectId)!;
        const span = location(node);
        const id =
          overrides.id ??
          nodeId(
            kind,
            input.path,
            span.line,
            `${label}#${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).character + 1}`,
          );
        const existing = nodes.get(id);
        if (existing) return existing;
        const directives = node
          .getSourceFile()
          .statements.filter(ts.isExpressionStatement)
          .map((statement) =>
            ts.isStringLiteral(statement.expression) ? statement.expression.text : "",
          );
        const server =
          directives.includes("use server") || /\.server\.[cm]?[jt]sx?$/.test(input.path);
        const client = directives.includes("use client");
        const result: GraphNode = {
          id,
          kind,
          label,
          projectId: input.projectId,
          serviceId: input.serviceId,
          language: /\.[cm]?jsx?$/.test(input.path) ? "javascript" : "typescript",
          runtime: server ? "server" : client ? "browser" : (project.runtime ?? "unknown"),
          layer: server ? "service" : client ? "client" : (project.layer ?? "unknown"),
          ...span,
          ...overrides,
        };
        nodes.set(id, result);
        fragment.nodes.push(result);
        return result;
      };

      /**
       * Source occurrences of edges whose invocation evidence is read once value flow is available.
       */
      const occurrences = new Map<GraphEdge, ts.Node>();

      /**
       * Retain full call-site ranges so multiple occurrences on the same line stay distinct.
       */
      const addEdge: TypeScriptContext["addEdge"] = (
        from,
        to,
        node,
        kind,
        confidence,
        evidence,
        protocol,
      ) => {
        const edge = {
          from: from.id,
          to: to.id,
          kind,
          confidence,
          evidence,
          protocol: protocol ?? (to.endpoint?.protocol === kind ? kind : undefined),
          executes: evidence === "typescript-symbol" ? true : undefined,
          invocation: undefined as Invocation | undefined,
          ...location(node),
        };
        const result = { id: edgeId(edge), ...edge };
        fragment.edges.push(result);
        occurrences.set(result, node);
        return result;
      };
      for (const file of parsed.values())
        walk(file, (node) => {
          if (!implemented(node)) return;
          const parent = node.parent;
          const name =
            "name" in node && node.name
              ? node.name.getText(file).slice(0, 140)
              : ts.isVariableDeclaration(parent) ||
                  ts.isPropertyAssignment(parent) ||
                  ts.isPropertyDeclaration(parent)
                ? parent.name.getText(file).slice(0, 140)
                : ts.isCallExpression(parent)
                  ? `${expressionLabel(parent.expression)} callback`.slice(0, 140)
                  : ts.isConstructorDeclaration(node)
                    ? `${ts.isClassLike(parent) && parent.name ? parent.name.text : "anonymous"}.constructor`
                    : "callback";
          const symbol = addNode("function", name, node, { metrics: metrics(node, file) });
          implementations.set(symbol.id, node);
          functions.set(key(node), symbol);
          if (
            ts.isVariableDeclaration(parent) ||
            ts.isPropertyAssignment(parent) ||
            ts.isPropertyDeclaration(parent)
          )
            functions.set(key(parent), symbol);
        });

      /**
       * Follow immutable aliases and unambiguous synchronous factory returns to captured bodies.
       */
      const target = (node: ts.Node): GraphNode | undefined => {
        if (targetStack.has(node)) return;
        const outermost = targetStack.size === 0;
        if (outermost && targetCache.has(node)) return targetCache.get(node);
        targetStack.add(node);
        try {
          const result = sourceTarget(node);
          if (outermost) targetCache.set(node, result);
          return result;
        } finally {
          targetStack.delete(node);
        }
      };

      const targetCache = new WeakMap<ts.Node, GraphNode | undefined>();
      const targetStack = new Set<ts.Node>();

      /**
       * Inspect one synchronous source value under the caller's cycle guard.
       */
      const sourceTarget = (node: ts.Node): GraphNode | undefined => {
        // `make(env)<Item>` only supplies type arguments to the function `make(env)` returns.
        if (
          ts.isParenthesizedExpression(node) ||
          ts.isAsExpression(node) ||
          ts.isNonNullExpression(node) ||
          ts.isExpressionWithTypeArguments(node)
        )
          return target(node.expression);
        const direct = functions.get(key(node));
        if (direct) return direct;
        const decl = declaration(node);
        if (decl && ts.isClassLike(decl)) {
          const constructor = decl.members.find(
            (member) => ts.isConstructorDeclaration(member) && member.body,
          );
          if (constructor) return functions.get(key(constructor));
        }
        const declared = decl ? functions.get(key(decl)) : undefined;
        if (declared) return declared;
        if (
          decl &&
          ts.isPropertyDeclaration(decl) &&
          decl.initializer &&
          decl.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword)
        )
          return target(decl.initializer);
        if (
          decl &&
          ts.isVariableDeclaration(decl) &&
          decl.initializer &&
          ts.isVariableDeclarationList(decl.parent) &&
          decl.parent.flags & ts.NodeFlags.Const
        )
          return target(decl.initializer);
        if (ts.isCallExpression(node)) {
          const factory = target(node.expression);
          const implementation = factory && implementations.get(factory.id);
          if (
            !implementation?.body ||
            implementation.asteriskToken ||
            implementation.modifiers?.some(
              (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
            )
          )
            return;
          if (!ts.isBlock(implementation.body)) return target(implementation.body);
          const last = implementation.body.statements.at(-1);
          if (!last || !ts.isReturnStatement(last)) return;
          const returned: (GraphNode | undefined)[] = [];
          /**
           * Include control-flow returns but leave nested implementation bodies to their own calls.
           */
          const collect = (child: ts.Node) => {
            if (implemented(child)) return;
            if (ts.isReturnStatement(child))
              returned.push(child.expression ? target(child.expression) : undefined);
            else ts.forEachChild(child, collect);
          };
          collect(implementation.body);
          if (returned.length && returned.every((item) => item && item.id === returned[0]?.id))
            return returned[0];
        }
      };

      /**
       * Find a lexical function without inventing module entry points for unknown calls.
       */
      const functionOwner = (node: ts.Node): GraphNode | undefined => {
        let cursor: ts.Node | undefined = node.parent;
        // A file starts where its first function may start, so it is never an owner itself.
        while (cursor && !ts.isSourceFile(cursor)) {
          const found = functions.get(key(cursor));
          if (found) return found;
          cursor = cursor.parent;
        }
      };

      // Module-level handler expressions and the entry each serves; `undefined` when several share one.
      const adopted = new Map<ts.Node, GraphNode | undefined>();

      /**
       * The entry a module-level occurrence belongs to through an adopted handler expression.
       */
      const adoptedOwner = (node: ts.Node): GraphNode | undefined => {
        for (let cursor: ts.Node | undefined = node; cursor; cursor = cursor.parent)
          if (adopted.has(cursor)) return adopted.get(cursor);
      };

      /**
       * Use the lexical function or create a module-initialization entry point for known evidence.
       */
      const owner = (node: ts.Node): GraphNode => {
        const found = functionOwner(node) ?? adoptedOwner(node);
        if (found) return found;
        return addNode("entrypoint", `${source(node).path} (module)`, node.getSourceFile(), {
          id: `module:${source(node).path}`,
          properties: { entrypoint: "module-initialization", display: "detail" },
        });
      };

      /**
       * Evaluate supported static strings and templates without executing expressions.
       */
      const valueRules: NonNullable<TypeScriptRule["value"]>[] = [];
      const resolvedValueRules: NonNullable<TypeScriptRule["resolveValue"]>[] = [];
      const resolvingRuleValues = new Set<ts.Node>();
      let stableConstantMember: ((node: ts.Node) => boolean) | undefined;
      /**
       * Combine source literals with exact-occurrence value facts and framework evaluators.
       */
      const value: TypeScriptContext["value"] = (node, seen = new Set()) => {
        if (!node || seen.has(node)) return;
        const visited = new Set([...seen, node]);
        if (ts.isStringLiteralLike(node)) return node.text;
        if (ts.isTemplateExpression(node))
          return (
            node.head.text +
            node.templateSpans
              .map((span) => `${value(span.expression, visited) ?? "{param}"}${span.literal.text}`)
              .join("")
          );
        if (
          ts.isParenthesizedExpression(node) ||
          ts.isAsExpression(node) ||
          ts.isAwaitExpression(node)
        )
          return value(node.expression, visited);
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          const left = value(node.left, visited),
            right = value(node.right, visited);
          return left === undefined && right === undefined
            ? undefined
            : `${left ?? "{param}"}${right ?? "{param}"}`;
        }
        const decl = declaration(node);
        if (decl && ts.isPropertyAssignment(decl) && ts.isObjectLiteralExpression(decl.parent)) {
          const object = decl.parent;
          const owner = object.parent;
          if (
            (ts.isAsExpression(owner) && owner.type.getText() === "const") ||
            (ts.isCallExpression(owner) && frozenArgument(context, owner) === object) ||
            stableConstantMember?.(node)
          )
            return value(decl.initializer, visited);
        }
        if (
          decl &&
          ts.isVariableDeclaration(decl) &&
          decl.initializer &&
          ts.isVariableDeclarationList(decl.parent) &&
          decl.parent.flags & ts.NodeFlags.Const
        )
          return value(decl.initializer, visited);
        const span = location(node);
        const facts = [...(workspace.previous?.nodes ?? []), ...fragment.nodes]
          .filter(
            (item) =>
              item.properties?.valueType === "string" &&
              typeof item.properties.stringValue === "string" &&
              item.file === span.file &&
              item.line === span.line &&
              item.column === span.column &&
              item.endLine === span.endLine &&
              item.endColumn === span.endColumn,
          )
          .map((item) => String(item.properties!.stringValue));
        if (resolvingRuleValues.has(node)) return;
        resolvingRuleValues.add(node);
        try {
          const values = new Set([
            ...facts,
            ...valueRules.map((rule) => rule(node)).filter((result) => result !== undefined),
          ]);
          if (values.size === 1) return [...values][0];
        } finally {
          resolvingRuleValues.delete(node);
        }
      };
      const resolvingLibraryValues = new Set<ts.Node>();
      const libraryTargets = new WeakMap<
        ts.Node,
        {
          /**
           * Caller generation in which the library target was resolved.
           */
          generation: number;

          /**
           * Library boundary selected for the value, if any.
           */
          result: GraphNode | undefined;
        }
      >();

      /**
       * Current caller generation of source value flow; negative while callers are still being indexed.
       */
      let valueGeneration = () => -1;
      const resolutionLows: number[] = [];

      /**
       * Value flow and library lookups reenter each other, so they share one lookup stack.
       */
      const resolutionCycles: ResolutionCycles = {
        enter: () => resolutionLows.push(Infinity) - 1,
        /**
         * Lower the current frame's link to the active frame where a cycle closed.
         */
        cut(depth) {
          const last = resolutionLows.length - 1;
          if (last >= 0) resolutionLows[last] = Math.min(resolutionLows[last], depth);
        },
        /**
         * Pop a frame, propagate its lowest link to the caller, and accept it as a reusable result.
         */
        leave(depth) {
          const low = resolutionLows.pop() ?? Infinity;
          const last = resolutionLows.length - 1;
          if (last >= 0) resolutionLows[last] = Math.min(resolutionLows[last], low);
          return low >= depth;
        },
      };
      const libraryFrames = new Map<ts.Node, number>();
      const dependencies = new WeakMap<ts.Node, GraphNode | undefined>();
      const ambientModules = new WeakMap<ts.TypeChecker, Set<string>>();

      /**
       * Preserve both the public export and its aliased declaration in the owning compiler scope.
       */
      const literalExport = (node: ts.CallExpression, name: string) => {
        if (
          node.expression.kind !== ts.SyntaxKind.ImportKeyword ||
          !node.arguments[0] ||
          !ts.isStringLiteralLike(node.arguments[0])
        )
          return;
        const checker = checkers.get(node.getSourceFile());
        const type = checker?.getAwaitedType(checker.getTypeAtLocation(node));
        const exported = type?.getProperty(name);
        if (!exported) return;
        let symbol =
          exported.flags & ts.SymbolFlags.Alias ? checker!.getAliasedSymbol(exported) : exported;
        // A CommonJS interop default names the whole module; prefer the module's own default export.
        const module = symbol.valueDeclaration;
        if (name === "default" && module && ts.isSourceFile(module)) {
          const own = checker!
            .getSymbolAtLocation(module)
            ?.exports?.get(ts.InternalSymbolName.Default);
          if (own) symbol = own.flags & ts.SymbolFlags.Alias ? checker!.getAliasedSymbol(own) : own;
        }
        const declaration = symbol.declarations?.find(implemented) ?? symbol.valueDeclaration;
        return { exported, declaration: declaration && canonical(declaration) };
      };

      const context: TypeScriptContext = {
        workspace,
        files: [...parsed.values()],
        fragment,
        source,
        location,
        declaration,
        /**
         * Value-flow rules need lexical binding identity independently of the symbol's declared type.
         */
        binding(node) {
          // The compiler's symbols do not change during analysis, so each node is resolved once.
          if (bindings.has(node)) return bindings.get(node);
          const checker = checkers.get(node.getSourceFile());
          let symbol = checker?.getSymbolAtLocation(node);
          if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration))
            symbol = checker!.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
          if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker!.getAliasedSymbol(symbol);
          const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
          const found = declaration && canonical(declaration);
          bindings.set(node, found);
          return found;
        },
        /**
         * Type inspection stays within the owning file's existing compiler program.
         */
        /**
         * Structural source annotations do not erase a supplied platform method's declaration owner.
         */
        memberType(node, path, baseType) {
          const checker = checkers.get(node.getSourceFile());
          if (!checker || !path.length) return;
          let type = baseType ?? effectiveType(node);
          for (const key of path) {
            const symbol = type?.getProperty(key);
            if (!symbol) return;
            type = checker.getTypeOfSymbolAtLocation(symbol, node);
          }
          return type;
        },
        /**
         * SDK-produced objects retain their public method identity through structural wrappers.
         */
        memberTarget(node, path, baseType, producer) {
          const type = context.memberType(node, path, baseType);
          const signatures = type?.getCallSignatures();
          if (!signatures?.length) return;
          const member = signatures
            .map((signature) => signature.declaration)
            .filter((item): item is ts.SignatureDeclaration => !!item)
            .map((item) =>
              ts.isFunctionTypeNode(item) && ts.isPropertySignature(item.parent)
                ? item.parent
                : item,
            )
            .find((item) => {
              const provider = context.declarationProvider(item);
              return (
                !!provider &&
                (producer?.runtime === "library" ||
                  ts.isClassLike(item.parent) ||
                  (provider.standard &&
                    (ts.isMethodSignature(item) || ts.isMethodDeclaration(item))))
              );
            });
          const provider = member && context.declarationProvider(member);
          if (!member || !provider) return;
          const parent = member.parent;
          const container =
            "name" in parent && parent.name && ts.isIdentifier(parent.name as ts.Node)
              ? (parent.name as ts.Identifier).text
              : "";
          const exported = [container, path.at(-1)].filter(Boolean).join(".");
          return addNode("external", `${provider.name}::${exported}`, node, {
            id: `library:${source(node).projectId}:${provider.name}:${exported}`,
            runtime: "library",
            layer: "library",
            properties: {
              sourceRole: "reference",
              libraryModule: provider.name,
              libraryExport: exported,
              implementationCaptured: false,
              standardLibrary: provider.standard === true,
              declarationPackage: provider.name,
              ...(provider.version ? { declarationVersion: provider.version } : {}),
            },
          });
        },
        /**
         * Preserve compiler narrowing and refine selected concrete runtime declarations.
         */
        type(node) {
          return effectiveType(node);
        },
        /**
         * Framework rules can validate declaration ownership without relying on type names alone.
         */
        declarationProvider(node) {
          const filename = node.getSourceFile()?.fileName;
          if (!filename) return;
          if (providers.has(filename)) return providers.get(filename);
          const provider =
            declarations.get(resolve(filename)) ??
            (standardLibrary(filename)
              ? {
                  name: basename(filename),
                  root: libraryRoot,
                  files: [basename(filename)],
                  standard: true,
                }
              : undefined);
          providers.set(filename, provider);
          return provider;
        },
        /**
         * Module exports use the captured compiler graph and preserve workspace source ownership.
         */
        moduleExport(node, name) {
          const resolved = literalExport(node, name);
          if (!resolved) return;
          const { exported, declaration } = resolved;
          const captured = declaration ? target(declaration) : undefined;
          if (captured) return captured;
          for (const item of exported?.declarations ?? []) {
            if (!sourceByPath.has(resolve(item.getSourceFile().fileName))) continue;
            const value =
              "name" in item && item.name ? context.dependency(item.name as ts.Node) : undefined;
            if (value) return value;
          }
        },
        /**
         * Let the ordinary value resolver inspect captured SDK values and wrapped objects without importing them.
         */
        moduleExportValue(node, name) {
          const declaration = literalExport(node, name)?.declaration;
          if (!declaration || !parsed.has(resolve(declaration.getSourceFile().fileName))) return;
          if (ts.isExportAssignment(declaration) && !declaration.isExportEquals)
            return declaration.expression;
          if (
            ts.isVariableDeclaration(declaration) &&
            ts.isIdentifier(declaration.name) &&
            declaration.initializer &&
            ts.isVariableDeclarationList(declaration.parent) &&
            declaration.parent.flags & ts.NodeFlags.Const
          )
            return declaration.name;
          // `export default class Page` and named function exports are referenced by their own name.
          if (
            (ts.isClassDeclaration(declaration) || ts.isFunctionDeclaration(declaration)) &&
            declaration.name
          )
            return declaration.name;
        },
        /**
         * Source value flow is shared with framework add-ons without exposing compiler execution.
         */
        values(node, path) {
          return flows.resolve(node, path);
        },
        /**
         * Framework-specific value readers share the compiler's captured mutation index.
         */
        writes(node, path) {
          return flows.writes(node, path);
        },
        /**
         * Source caller discovery is finalized before framework call extraction begins.
         */
        callSites(node) {
          return flows.callSites(node);
        },
        target,
        owner,
        /**
         * A handler expression adopted by several entries stays with module initialization.
         */
        adopt(node, entry) {
          if (functionOwner(node)) return;
          const current = adopted.get(node);
          adopted.set(node, adopted.has(node) && current?.id !== entry.id ? undefined : entry);
        },
        value,
        imported,
        /**
         * Compare compiler symbols so same-named functions and local shadows cannot match a contract.
         */
        isSourceExport(node, file, name) {
          const source = parsed.get(resolve(workspace.root, file));
          const checker = source && checkers.get(source);
          const module = source && checker?.getSymbolAtLocation(source);
          if (!checker || !module) return false;
          let symbol = checker.getExportsOfModule(module).find((item) => item.name === name);
          if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol);
          const exported = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
          const supplied = declaration(node);
          if (!exported || !supplied) return false;
          const actual = ts.isExportAssignment(exported) ? exported.expression : exported;
          return key(actual) === key(supplied);
        },
        /**
         * Keep library provenance separate from application implementation resolution.
         */
        dependency(node) {
          if (dependencies.has(node)) return dependencies.get(node);
          const result = libraryBoundary(context, node, (name, file) => {
            if (modules.external(name, file)) return true;
            if (name.startsWith(".") || isAbsolute(name)) return false;
            const input = parsed.get(resolve(file));
            const checker = input && checkers.get(input);
            if (!checker) return false;
            let names = ambientModules.get(checker);
            if (!names) {
              names = new Set(
                checker
                  .getAmbientModules()
                  .filter((symbol) =>
                    symbol.declarations?.some((item) =>
                      declarations.has(filePath(item.getSourceFile())),
                    ),
                  )
                  .map((symbol) => symbol.name),
              );
              ambientModules.set(checker, names);
            }
            return names.has(JSON.stringify(name));
          });
          dependencies.set(node, result);
          return result;
        },
        /**
         * Selected SDK signatures identify callable values; app callback fields keep their uncertainty.
         */
        libraryTarget(node) {
          const cached = libraryTargets.get(node);
          if (cached && cached.generation === valueGeneration()) return cached.result;
          if (resolvingLibraryValues.has(node)) {
            resolutionCycles.cut(libraryFrames.get(node) ?? 0);
            return;
          }
          resolvingLibraryValues.add(node);
          const frame = resolutionCycles.enter();
          libraryFrames.set(node, frame);
          let result: GraphNode | undefined;
          try {
            const checker = checkers.get(node.getSourceFile());
            if (!checker) return;
            const type = checker.getNonNullableType(
              effectiveType(node) ?? checker.getTypeAtLocation(node),
            );
            const signature =
              node.kind === ts.SyntaxKind.SuperKeyword && ts.isCallExpression(node.parent)
                ? checker.getResolvedSignature(node.parent)
                : type.getCallSignatures()[0];
            result =
              signature || type.flags & ts.TypeFlags.Any
                ? libraryValueTarget(
                    context,
                    node,
                    signature?.declaration,
                    context.declarationProvider,
                  )
                : undefined;
            return result;
          } finally {
            resolvingLibraryValues.delete(node);
            libraryFrames.delete(node);
            const generation = valueGeneration();
            if (resolutionCycles.leave(frame) && generation >= 0)
              libraryTargets.set(node, { generation, result });
          }
        },
        untypedModule: (node) => missingDependency(node),
        addNode,
        addEdge,
      };

      /**
       * Members of the object at `index` that the called helper returns under a condition on one of
       * the call's arguments, such as `pick(flag)({ a, b })` with `(on) => (input) => on ? input.a :
       * input.b`, mapped to that argument and the branch choosing each member.
       */
      function selectedMembers(
        call: ts.CallExpression,
        index: number,
      ): Map<string, ReturnType<MemberSelection>> {
        const chosen = new Map<string, ReturnType<MemberSelection>>();
        /**
         * The source function a callee names.
         */
        const implementation = (callee: ts.Expression) => {
          const found = declaration(callee);
          const value = found && ts.isVariableDeclaration(found) ? found.initializer : found;
          return value &&
            (ts.isArrowFunction(value) ||
              ts.isFunctionExpression(value) ||
              ts.isFunctionDeclaration(value))
            ? value
            : undefined;
        };
        const stages: [ts.SignatureDeclaration, readonly ts.Expression[]][] = [];
        if (ts.isCallExpression(call.expression)) {
          const outer = implementation(call.expression.expression);
          const returned = outer && factoryReturns(outer);
          const inner = returned?.length === 1 ? returned[0] : undefined;
          if (!outer || !inner || (!ts.isArrowFunction(inner) && !ts.isFunctionExpression(inner)))
            return chosen;
          stages.push([outer, call.expression.arguments], [inner, call.arguments]);
        } else {
          const inner = implementation(call.expression);
          if (!inner) return chosen;
          stages.push([inner, call.arguments]);
        }
        const [inner] = stages.at(-1)!;
        const input = inner.parameters[index];
        if (!input || !ts.isIdentifier(input.name)) return chosen;
        /**
         * The call-site argument a helper parameter receives.
         */
        const supplied = (node: ts.Expression) => {
          const binding = ts.isIdentifier(node) ? context.binding(node) : undefined;
          for (const [signature, args] of stages) {
            const position = signature.parameters.indexOf(binding as ts.ParameterDeclaration);
            if (position >= 0) return args[position];
          }
        };
        /**
         * The member name of `input.member`, when the expression reads the object parameter.
         */
        const member = (node: ts.Expression) =>
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          context.binding(node.expression) === input
            ? node.name.text
            : undefined;
        for (const value of factoryReturns(inner as ts.Declaration)) {
          let returned = value;
          while (ts.isParenthesizedExpression(returned) || ts.isAsExpression(returned))
            returned = returned.expression;
          if (!ts.isConditionalExpression(returned)) continue;
          const test = supplied(returned.condition);
          if (!test) continue;
          const yes = member(returned.whenTrue);
          const no = member(returned.whenFalse);
          if (yes) chosen.set(yes, { test, branch: "then" });
          if (no) chosen.set(no, { test, branch: "else" });
        }
        return chosen;
      }

      /**
       * The values a conditional or logical expression may evaluate to, such as both functions of
       * `ready ? load : skip` or `custom || fallback`.
       */
      function choices(node: ts.Expression): ts.Expression[] {
        if (
          ts.isParenthesizedExpression(node) ||
          ts.isAsExpression(node) ||
          ts.isNonNullExpression(node)
        )
          return choices(node.expression);
        if (ts.isConditionalExpression(node))
          return [...choices(node.whenTrue), ...choices(node.whenFalse)];
        if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        )
          return [...choices(node.left), ...choices(node.right)];
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        )
          return choices(node.right);
        return [node];
      }

      /**
       * Locate an untyped imported producer without mistaking an application parameter for a package.
       */
      function missingDependency(node: ts.Node, seen = new Set<ts.Node>()): string | undefined {
        if (seen.has(node)) return;
        seen.add(node);
        const supplied = imported(node);
        if (supplied) {
          const type = context.type(node);
          const implementation = declaration(node);
          const file = supplied.declarationFile
            ? resolve(workspace.root, supplied.declarationFile)
            : filePath(node.getSourceFile());
          const options = optionsByFile.get(file) ?? defaults;
          const external =
            !supplied.module.startsWith(".") &&
            !isAbsolute(supplied.module) &&
            !modules.internal(supplied.module);
          if (
            external &&
            type &&
            !!(type.flags & ts.TypeFlags.Any) &&
            !selectedImports.get(options)?.has(`${file}\0${supplied.module}`) &&
            !implementation
          )
            return supplied.module;
          // A workspace import continues at the source declaration it binds.
          if (external || !ts.isIdentifier(node)) return;
        }
        const binding = ts.isIdentifier(node) ? context.binding(node) : undefined;
        if (
          ts.isCallExpression(node) ||
          ts.isNewExpression(node) ||
          ts.isPropertyAccessExpression(node) ||
          ts.isElementAccessExpression(node) ||
          ts.isParenthesizedExpression(node) ||
          ts.isNonNullExpression(node) ||
          ts.isAwaitExpression(node)
        ) {
          const inner = missingDependency(node.expression, seen);
          if (inner || !ts.isCallExpression(node)) return inner;
        } else {
          if (
            binding &&
            ts.isVariableDeclaration(binding) &&
            binding.initializer &&
            ts.isVariableDeclarationList(binding.parent) &&
            binding.parent.flags & ts.NodeFlags.Const
          )
            return missingDependency(binding.initializer, seen);
          if (!ts.isIdentifier(node)) return;
        }
        // A reassigned binding or a source function's returns keep one untyped producer.
        const values =
          binding && ts.isVariableDeclaration(binding)
            ? assignedValues(context, binding)
            : flows
                .resolve(node)
                ?.filter((value) => !value.absent && value.node !== node)
                .map((value) => value.node);
        const producers = values?.map((value) => missingDependency(value, seen));
        const [first] = producers ?? [];
        return first && producers!.every((module) => module === first) ? first : undefined;
      }
      // A function exported under another name keeps that name, so a consumer that sees only the
      // package's exports, as a library boundary does, can be matched with it.
      for (const file of parsed.values())
        for (const statement of file.statements) {
          if (
            !ts.isExportDeclaration(statement) ||
            statement.moduleSpecifier ||
            !statement.exportClause ||
            !ts.isNamedExports(statement.exportClause)
          )
            continue;
          for (const specifier of statement.exportClause.elements) {
            if (!specifier.propertyName || specifier.isTypeOnly) continue;
            const exported = target(specifier.propertyName);
            if (!exported) continue;
            const names = new Set(
              String(exported.properties?.exportedAs ?? "")
                .split(", ")
                .filter(Boolean),
            );
            names.add(specifier.name.text);
            exported.properties = { ...exported.properties, exportedAs: [...names].join(", ") };
          }
        }
      workspace.onProgress?.("TypeScript: indexing direct calls");
      const flows = sourceValues(
        context,
        (node, path) => {
          const candidates = resolvedValueRules
            .map((rule) => rule(node, path))
            .filter((value) => value !== undefined);
          if (!candidates.length) return;
          const signatures = candidates.map((values) =>
            JSON.stringify(
              values
                .map((value) => [
                  value.target?.id ?? `${location(value.node).file}:${value.node.getStart()}`,
                  value.origin && `${location(value.origin).file}:${value.origin.getStart()}`,
                ])
                .sort(),
            ),
          );
          return new Set(signatures).size === 1 ? candidates[0] : undefined;
        },
        resolutionCycles,
      );
      valueGeneration = flows.generation;
      stableConstantMember = flows.stableConstantMember;
      /**
       * A function that nothing calls, registers, or otherwise links may still be read as a value,
       * such as an option a library calls or a member of an object the function returns. Such a
       * read references the function from the code that reads it: a function written in place is
       * read by the function holding it, and a named one wherever its name is read. Importing,
       * exporting, and naming it in a type do not read it. Functions that already have a link keep
       * only the links that describe how they run.
       */
      const valueReferences = () => {
        const linked = new Set(fragment.edges.map((edge) => edge.to));
        // Declarations of unlinked functions read by name, by the name they are read with.
        const named = new Map<string, Map<ts.Node, GraphNode>>();
        for (const [id, implementation] of implementations) {
          if (linked.has(id)) continue;
          const symbol = functions.get(key(implementation));
          if (!symbol) continue;
          const parent = implementation.parent;
          const holder =
            ts.isFunctionDeclaration(implementation) ||
            (ts.isClassElement(implementation) && ts.isClassLike(parent))
              ? implementation
              : ts.isVariableDeclaration(parent) ||
                  (ts.isPropertyDeclaration(parent) && ts.isClassLike(parent.parent))
                ? parent
                : undefined;
          const name = holder && "name" in holder && holder.name;
          if (holder && name && ts.isIdentifier(name)) {
            const declarations = named.get(name.text) ?? new Map<ts.Node, GraphNode>();
            declarations.set(holder, symbol);
            named.set(name.text, declarations);
            continue;
          }
          // A property holding the function shares its node, so the function around it reads it.
          const from = owner(functions.get(key(parent)) === symbol ? parent : implementation);
          if (from.id !== symbol.id)
            addEdge(
              from,
              symbol,
              implementation,
              "reference",
              "inferred",
              "typescript-value-reference",
            );
        }
        if (!named.size) return;
        /**
         * Whether a name is read as a value rather than imported, exported, declared, or typed.
         */
        const read = (name: ts.Identifier): boolean => {
          const parent = name.parent;
          if (
            ts.isImportSpecifier(parent) ||
            ts.isImportClause(parent) ||
            ts.isNamespaceImport(parent) ||
            ts.isExportSpecifier(parent) ||
            ts.isExportAssignment(parent) ||
            ((ts.isVariableDeclaration(parent) ||
              ts.isFunctionDeclaration(parent) ||
              ts.isMethodDeclaration(parent) ||
              ts.isPropertyDeclaration(parent) ||
              ts.isPropertyAssignment(parent) ||
              ts.isAccessor(parent) ||
              ts.isParameter(parent) ||
              ts.isBindingElement(parent)) &&
              parent.name === name)
          )
            return false;
          for (let cursor: ts.Node = parent; !ts.isSourceFile(cursor); cursor = cursor.parent)
            if (ts.isTypeNode(cursor)) return false;
          return true;
        };
        for (const file of parsed.values())
          walk(file, (node) => {
            if (!ts.isIdentifier(node)) return;
            const declarations = named.get(node.text);
            if (!declarations || !read(node)) return;
            const found = declaration(
              ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
                ? node.parent
                : node,
            );
            const symbol = found && declarations.get(found);
            if (!symbol) return;
            const from = owner(node);
            if (from.id !== symbol.id)
              addEdge(from, symbol, node, "reference", "inferred", "typescript-value-reference");
          });
      };

      const rules = [
        reflectionRules(context),
        collectionRules(context),
        ...ruleFactories.map((factory) => factory(context)),
      ];
      for (const rule of rules) if (rule.value) valueRules.push(rule.value);
      for (const rule of rules) if (rule.resolveValue) resolvedValueRules.push(rule.resolveValue);
      for (const rule of rules)
        if (rule.prepare) {
          workspace.onProgress?.(`TypeScript: preparing ${rule.id} rules`);
          rule.prepare();
        }
      workspace.onProgress?.("TypeScript: indexing source call flow");
      flows.prepare();
      let index = 0;
      for (const file of parsed.values()) {
        if (index++ % 25 === 0 || index === parsed.size)
          workspace.onProgress?.(
            `TypeScript: extracting calls ${index}/${parsed.size} (${source(file).path})`,
          );
        let standardCalls = 0;
        let declaredCalls = 0;
        walk(file, (node) => {
          // A function returning a function literal, as a curried function does, leads to what the
          // returned function does once its caller applies it.
          if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
            let value: ts.Node = node;
            while (
              value.parent &&
              (ts.isParenthesizedExpression(value.parent) ||
                ts.isAsExpression(value.parent) ||
                ts.isSatisfiesExpression(value.parent))
            )
              value = value.parent;
            const from =
              value.parent && ts.isArrowFunction(value.parent) && value.parent.body === value
                ? target(value.parent)
                : value.parent && ts.isReturnStatement(value.parent)
                  ? functionOwner(value.parent)
                  : undefined;
            const to = target(node);
            if (from && to && from.id !== to.id)
              addEdge(from, to, node, "reference", "resolved", "typescript-returned-function");
          }
          if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
            let handled = false;
            if (
              ts.isCallExpression(node) &&
              node.expression.kind === ts.SyntaxKind.ImportKeyword &&
              node.arguments.length === 1 &&
              ts.isStringLiteralLike(node.arguments[0])
            ) {
              const options = optionsByFile.get(resolve(file.fileName)) ?? defaults;
              const module = node.arguments[0].text;
              const resolved = localModule(
                module,
                options,
                ts.resolveModuleName(module, file.fileName, options, ts.sys).resolvedModule,
              );
              const importedFile = resolved && parsed.get(resolve(resolved.resolvedFileName));
              if (importedFile && !importedFile.isDeclarationFile) {
                const moduleNode = addNode(
                  "entrypoint",
                  `${source(importedFile).path} (module)`,
                  importedFile,
                  {
                    id: `module:${source(importedFile).path}`,
                    properties: { entrypoint: "module-initialization", display: "detail" },
                  },
                );
                addEdge(
                  owner(node),
                  moduleNode,
                  node,
                  "reference",
                  "resolved",
                  "typescript-dynamic-import",
                );
                handled = true;
              } else {
                const boundary = context.dependency(node);
                if (boundary) {
                  addEdge(
                    owner(node),
                    boundary,
                    node,
                    "library",
                    "resolved",
                    "typescript-external-dynamic-import",
                  );
                  handled = true;
                }
              }
            }
            if (ts.isCallExpression(node))
              for (const rule of rules) if (rule.call?.(node)) handled = true;
            let called = target(node.expression);
            const memberValues =
              called && ts.isCallExpression(node) && flows.memberAlternatives(node.expression)
                ? context.values(node.expression)
                : undefined;
            const requiresMemberFlow =
              flows.memberWrites(node.expression) ||
              (memberValues?.length &&
                (memberValues.some(
                  (value) => value.absent || !(value.target ?? target(value.node)),
                ) ||
                  new Set(
                    memberValues
                      .map((value) => (value.target ?? target(value.node))?.id)
                      .filter(Boolean),
                  ).size > 1));
            if (requiresMemberFlow && ts.isCallExpression(node)) {
              if (flows.connect(node)) handled = true;
              called = undefined;
            } else if (called)
              addEdge(owner(node), called, node, "call", "resolved", "typescript-symbol");
            // A function chosen by a conditional, such as `ready ? load : skip`, may be either.
            for (const argument of handled ? [] : (node.arguments ?? []))
              for (const choice of choices(argument)) {
                const callback = target(choice);
                if (callback)
                  addEdge(owner(node), callback, choice, "call", "inferred", "callback-reference");
              }
            if (!handled && !called) {
              const library =
                !flows.runtimeMemberWrites(node.expression) && context.dependency(node.expression);
              if (library) {
                libraryCallbacks(context, node);
                addEdge(
                  owner(node),
                  library,
                  node,
                  "library",
                  "resolved",
                  "typescript-import-boundary",
                );
                return;
              }
            }
            if (!handled && !called && !ts.isNewExpression(node)) {
              const declared = declaration(node.expression);
              // `call`, `apply`, and `bind` on a platform method stand for that method.
              const invoked =
                ts.isPropertyAccessExpression(node.expression) &&
                ["call", "apply", "bind"].includes(node.expression.name.text)
                  ? declaration(node.expression.expression)
                  : undefined;
              const callee =
                invoked &&
                (ts.isMethodSignature(invoked) || ts.isMethodDeclaration(invoked)) &&
                standardLibrary(invoked.getSourceFile().fileName) &&
                !declarations.has(resolve(invoked.getSourceFile().fileName))
                  ? invoked
                  : declared;
              const dynamic =
                node.expression.getText() === "eval" ||
                (callee === declared &&
                  ts.isPropertyAccessExpression(node.expression) &&
                  ["call", "apply", "bind", "construct"].includes(node.expression.name.text) &&
                  (!callee || !declarations.has(resolve(callee.getSourceFile().fileName))));
              if (
                callee &&
                !flows.runtimeMemberWrites(node.expression) &&
                standardLibrary(callee.getSourceFile().fileName) &&
                !declarations.has(resolve(callee.getSourceFile().fileName)) &&
                !ts.isPropertySignature(callee) &&
                !ts.isFunctionTypeNode(callee) &&
                !ts.isCallSignatureDeclaration(callee) &&
                !dynamic
              ) {
                standardCalls++;
                const library = basename(callee.getSourceFile().fileName);
                if (compilerLibraries.includes(library)) {
                  const parent = callee.parent;
                  const container =
                    "name" in parent && parent.name && ts.isIdentifier(parent.name as ts.Node)
                      ? (parent.name as ts.Identifier).text
                      : "";
                  const name =
                    "name" in callee && callee.name && ts.isIdentifier(callee.name as ts.Node)
                      ? (callee.name as ts.Identifier).text
                      : expressionLabel(node.expression);
                  const exported = container ? `${container}.${name}` : name;
                  const input = source(node);
                  const boundary = addNode("external", `${library}::${exported}`, node, {
                    id: `library:${input.projectId}:${library}:${exported}`,
                    runtime: "library",
                    layer: "library",
                    properties: {
                      sourceRole: "reference",
                      libraryModule: library,
                      libraryExport: exported,
                      implementationCaptured: false,
                      standardLibrary: true,
                    },
                  });
                  addEdge(
                    owner(node),
                    boundary,
                    node,
                    "library",
                    "resolved",
                    "typescript-platform-library",
                  );
                } else {
                  const declarationFile = callee.getSourceFile();
                  const declarationLine =
                    declarationFile.getLineAndCharacterOfPosition(callee.getStart(declarationFile))
                      .line + 1;
                  fragment.callBoundaries!.push({
                    from: owner(node).id,
                    kind: "standard-api",
                    target: expressionLabel(node.expression).slice(0, 180),
                    evidence: `Compiler declaration ${library}:${declarationLine}`,
                    ...location(node),
                  });
                }
                return;
              }
              // A class field whose every assignment is visible keeps the producer they share.
              const called = node.expression;
              const field =
                ts.isPropertyAccessExpression(called) &&
                called.expression.kind === ts.SyntaxKind.ThisKeyword
                  ? context.declaration(called)
                  : undefined;
              const library =
                !dynamic &&
                (!flows.runtimeMemberWrites(called) ||
                  (!!field &&
                    ts.isPropertyDeclaration(field) &&
                    fieldValues(field) !== undefined)) &&
                context.libraryTarget(called);
              if (library) {
                if (library.properties?.standardLibrary) standardCalls++;
                else declaredCalls++;
                if (!library.properties?.standardLibrary) libraryCallbacks(context, node);
                addEdge(
                  owner(node),
                  library,
                  node,
                  "library",
                  "inferred",
                  "typescript-declaration-boundary",
                );
                return;
              }
              if (!dynamic && flows.connect(node)) return;
              if (
                dynamic &&
                ts.isPropertyAccessExpression(node.expression) &&
                ["bind", "call", "apply", "construct"].includes(node.expression.name.text) &&
                flows.connect(node, true)
              )
                return;
              const from = functionOwner(node);
              const expression = expressionLabel(node.expression).slice(0, 180);
              const dependency = imported(node.expression);
              const missingTypes = missingDependency(node.expression);
              const reason = missingTypes
                ? `missing-dependency-types:${missingTypes}`
                : dependency &&
                    (!callee || !sourceByPath.has(resolve(callee.getSourceFile().fileName)))
                  ? `external-library-call:${dependency.module}`
                  : "dynamic-call";
              const unreached =
                reason === "dynamic-call" && ts.isCallExpression(node)
                  ? rules.map((rule) => rule.unreached?.(node)).find(Boolean)
                  : undefined;
              if (unreached)
                fragment.diagnostics.push({
                  code: "UNREACHED_CALL",
                  message: `${expression} (${unreached})`,
                  file: source(node).path,
                  line: location(node).line,
                });
              else if (from)
                fragment.unresolved.push({
                  fallback: true,
                  from: from.id,
                  ...location(node),
                  expression,
                  reason,
                });
              else
                fragment.diagnostics.push({
                  code: "UNRESOLVED_INITIALIZER_CALL",
                  message: missingTypes ? `${expression} (${reason})` : expression,
                  file: source(node).path,
                  line: location(node).line,
                });
            }
          }
        });
        if (standardCalls)
          fragment.diagnostics.push({
            code: "STANDARD_LIBRARY_CALLS",
            message: `${standardCalls} calls resolve to compiler library declarations selected by this file's tsconfig; implementations are outside the source graph.`,
            file: sourceByPath.get(resolve(file.fileName))!.path,
          });
        if (declaredCalls)
          fragment.diagnostics.push({
            code: "DECLARED_LIBRARY_CALLS",
            message: `${declaredCalls} calls resolve to selected dependency declarations; implementation bodies are not captured.`,
            file: sourceByPath.get(resolve(file.fileName))!.path,
          });
        fragment.analyzedFiles.push(sourceByPath.get(resolve(file.fileName))!.path);
      }
      valueReferences();
      const calls = new Map<string, ts.CallExpression | ts.NewExpression>();
      for (const file of context.files)
        walk(file, (node) => {
          if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
          const span = location(node);
          calls.set(`${span.file}:${span.line}:${span.column}`, node);
        });
      /**
       * Values a guard's reference holds, so its conditions can name the flags behind a prop or a
       * selector's result.
       */
      const origins = (node: ts.Expression) => {
        // A predicate called by the guard is read through the function it names.
        if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
          const called = context.declaration(node);
          const implementation =
            called && ts.isVariableDeclaration(called) ? called.initializer : called;
          return implementation && ts.isFunctionLike(implementation) ? [implementation] : undefined;
        }
        // A const keeps the expression it was initialized with, even when its inputs are unknown.
        const binding = ts.isIdentifier(node) ? context.binding(node) : undefined;
        const initializer =
          binding &&
          ts.isVariableDeclaration(binding) &&
          ts.isVariableDeclarationList(binding.parent) &&
          binding.parent.flags & ts.NodeFlags.Const
            ? binding.initializer
            : undefined;
        const values = flows
          .resolve(node)
          ?.filter((value) => !value.absent && value.node !== node)
          .map((value) => value.node);
        return initializer ? [initializer, ...(values ?? [])] : values;
      };
      const selections = new Map<ts.CallExpression, Map<string, ReturnType<MemberSelection>>>();
      /**
       * Members a helper returns by a condition on one of its arguments, read once per call.
       */
      const selection: MemberSelection = (object, member) => {
        const call = object.parent;
        if (!ts.isCallExpression(call)) return;
        let chosen = selections.get(call);
        if (!chosen) {
          chosen = selectedMembers(call, call.arguments.indexOf(object));
          selections.set(call, chosen);
        }
        return chosen.get(member);
      };
      /**
       * The literal values a type allows, when it allows only literals.
       */
      const literals = (type: ts.Type | undefined): unknown[] | undefined => {
        if (!type) return;
        const members = type.isUnion() ? type.types : [type];
        const values: unknown[] = [];
        for (const member of members) {
          if (member.isStringLiteral() || member.isNumberLiteral()) values.push(member.value);
          else if (member.flags & ts.TypeFlags.BooleanLiteral)
            values.push((member as IntrinsicType).intrinsicName === "true");
          else if (member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null))
            values.push(member.flags & ts.TypeFlags.Null ? null : undefined);
          else return;
        }
        return values;
      };
      /**
       * Tests the compiler's literal types decide, such as `brand === "a" || brand === "b"` when the
       * brand can only be "a" or "b"; the type of each operand is read where it is narrowed.
       */
      const constant: ConstantTest = (node) => {
        if (ts.isParenthesizedExpression(node)) return constant(node.expression);
        if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
        if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
        if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
          const inner = constant(node.operand);
          return inner === undefined ? undefined : !inner;
        }
        if (ts.isBinaryExpression(node)) {
          const operator = node.operatorToken.kind;
          if (
            operator === ts.SyntaxKind.BarBarToken ||
            operator === ts.SyntaxKind.AmpersandAmpersandToken
          ) {
            const left = constant(node.left);
            const right = constant(node.right);
            const or = operator === ts.SyntaxKind.BarBarToken;
            if (left === or || right === or) return or;
            return left === !or && right === !or ? !or : undefined;
          }
          const equal =
            operator === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            operator === ts.SyntaxKind.EqualsEqualsToken;
          const different =
            operator === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
            operator === ts.SyntaxKind.ExclamationEqualsToken;
          if (!equal && !different) return;
          const left = literals(context.type(node.left));
          const right = literals(context.type(node.right));
          if (!left || !right || (left.length !== 1 && right.length !== 1)) return;
          const [single, many] = right.length === 1 ? [right[0], left] : [left[0], right];
          const same = many.every((value) => value === single);
          const none = many.every((value) => value !== single);
          const result = same ? true : none ? false : undefined;
          return result === undefined ? undefined : equal ? result : !result;
        }
        const values = literals(context.type(node));
        if (values?.length === 1 && typeof values[0] === "boolean") return values[0];
      };
      for (const [edge, node] of occurrences) {
        const invocation = invocationEvidence(node, location, origins, selection, constant);
        if (invocation) edge.invocation = invocation;
        else delete edge.invocation;
      }
      for (const request of fragment.requests) {
        const call = calls.get(`${request.file}:${request.line}:${request.column}`);
        if (call)
          request.invocation = invocationEvidence(call, location, origins, selection, constant);
      }
      fragment.edges = [...new Map(fragment.edges.map((edge) => [edge.id, edge])).values()];
      return fragment;
    },
  };
}
