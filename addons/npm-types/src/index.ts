import ts from "typescript";
import { dirname, relative, resolve } from "node:path";
import {
  createTypeScriptAdapter,
  type TypeScriptDeclarations,
  type TypeScriptRuleFactory,
} from "@flower-code-analysis/typescript";
import type { Diagnostic, LanguageAdapter } from "flower-code-analysis";
import { declarationCacheWriter, readDeclarationCache } from "./cache.ts";

/**
 * Declaration selection retains visibility limits and package versions alongside compiler inputs.
 */
export interface NpmDeclarations {
  /**
   * Selected declaration files grouped by their installed package owner.
   */
  declarations: TypeScriptDeclarations[];

  /**
   * Missing selections and loaded package versions remain inspectable in the report.
   */
  diagnostics: Diagnostic[];
}

/**
 * Reference syntax read once per declaration file.
 */
interface DeclarationSyntax {
  /**
   * Triple-slash references and type reference directives.
   */
  info: ReturnType<typeof ts.preProcessFile>;

  /**
   * Module specifiers from every import and export form.
   */
  specifiers: string[];
}

/**
 * Module specifiers referenced by a file. `ts.preProcessFile` omits namespace re-exports such as
 * `export * as name from "./module.js"`, so the syntax tree supplies every import and export form.
 */
export function moduleSpecifiers(fileName: string, text: string): string[] {
  const found = new Set(
    ts.preProcessFile(text, true, true).importedFiles.map((item) => item.fileName),
  );
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  /**
   * Collect literal specifiers from declarations and type-only import expressions.
   */
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      found.add(node.moduleSpecifier.text);
    else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    )
      found.add(node.moduleReference.expression.text);
    else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    )
      found.add(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found];
}

/**
 * Read selected installed declaration graphs in both module modes without importing package code.
 */
export function npmDeclarations(
  root: string,
  names: readonly string[],
  projects: readonly string[] = ["."],
  imports: readonly string[] = [],
  cacheFile?: string,
): NpmDeclarations {
  const key = JSON.stringify([
    2,
    ts.version,
    process.platform,
    resolve(root),
    names,
    projects,
    imports,
  ]);
  const cached = cacheFile && readDeclarationCache(cacheFile, key);
  if (cached) return cached;
  const persistent = cacheFile ? declarationCacheWriter(cacheFile, key) : undefined;
  const reads = new Map<string, string | undefined>();
  const existence = new Map<string, boolean>();
  const directories = new Map<string, boolean>();

  /**
   * Share filesystem work across modes and register both positive and negative cache inputs.
   */
  function memo<T>(map: Map<string, T>, path: string, read: (path: string) => T): T {
    if (!map.has(path)) {
      persistent?.observe(resolve(path));
      map.set(path, read(path));
    }
    return map.get(path)!;
  }
  const host: ts.ModuleResolutionHost = {
    /** Preserve TypeScript's platform-specific lookup rules. */
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    /** Keep relative compiler lookup roots consistent with uncached resolution. */
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    /** Stat each candidate file once during both module resolution modes. */
    fileExists: (path) => memo(existence, path, ts.sys.fileExists),
    /** Read package metadata and declarations once during both module resolution modes. */
    readFile: (path) => memo(reads, path, ts.sys.readFile),
    /** Watch dependency folders so installs also invalidate unresolved lookups. */
    directoryExists: (path) => memo(directories, path, ts.sys.directoryExists),
    /** Resolve pnpm links without losing the logical path's invalidation witness. */
    realpath(path) {
      persistent?.observe(resolve(path));
      return ts.sys.realpath?.(path) ?? path;
    },
  };
  for (const project of new Set([".", ...projects]))
    for (const file of [
      "package.json",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "node_modules",
    ])
      persistent?.observe(resolve(root, project, file));
  const selections = [
    ...new Set([
      ...names,
      ...imports.filter((specifier) =>
        names.some((name) => specifier === name || specifier.startsWith(name + "/")),
      ),
    ]),
  ];
  const modes: ts.CompilerOptions[] = [
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2023,
    },
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2023,
    },
  ];
  const caches = new Map(
    modes.map((options) => [
      options,
      ts.createModuleResolutionCache(root, (path) => path, options),
    ]),
  );
  const visited = new Set<string>();
  const providers = new Map<string, TypeScriptDeclarations>();
  const diagnostics: Diagnostic[] = [];
  const found = new Set<string>();
  const physicalPaths = new Map<string, string | undefined>();
  const syntax = new Map<string, DeclarationSyntax>();
  const ownership = new Map<string, TypeScriptDeclarations | undefined>();
  const fileNames = new Map<TypeScriptDeclarations, Set<string>>();

  /**
   * Resolve each physical directory's package metadata at most once across resolution modes.
   */
  function owner(directory: string): TypeScriptDeclarations | undefined {
    if (ownership.has(directory)) return ownership.get(directory);
    const manifest = host.readFile!(resolve(directory, "package.json"));
    const metadata = manifest && JSON.parse(manifest);
    const parent = dirname(directory);
    let provider: TypeScriptDeclarations | undefined;
    if (typeof metadata?.name === "string") {
      if (metadata.name !== "typescript") {
        provider = {
          name: metadata.name,
          root: directory,
          files: [],
          entryFiles: [],
          ...(typeof metadata.version === "string" ? { version: metadata.version } : {}),
        };
        providers.set(directory, provider);
        fileNames.set(provider, new Set());
      }
    } else if (parent !== directory) provider = owner(parent);
    ownership.set(directory, provider);
    return provider;
  }

  /**
   * Follow declaration references only; runtime source and package scripts are never evaluated.
   */
  function visit(input: string | undefined, options: ts.CompilerOptions): boolean {
    if (!input || !/\.d\.[cm]?ts$/.test(input)) return false;
    if (!physicalPaths.has(input))
      physicalPaths.set(input, host.fileExists(input) ? host.realpath!(input) : undefined);
    const file = physicalPaths.get(input);
    if (!file) return false;
    const key = `${file}:${options.moduleResolution}`;
    if (visited.has(key)) return true;
    const provider = owner(dirname(file));
    if (!provider) return false;
    visited.add(key);
    const cache = caches.get(options);
    fileNames.get(provider)!.add(relative(provider.root, file));
    if (!syntax.has(file)) {
      const text = host.readFile!(file) ?? "";
      syntax.set(file, {
        info: ts.preProcessFile(text, true, true),
        specifiers: moduleSpecifiers(file, text),
      });
    }
    const { info, specifiers } = syntax.get(file)!;
    for (const specifier of specifiers)
      visit(
        ts.resolveModuleName(specifier, file, options, host, cache).resolvedModule
          ?.resolvedFileName,
        options,
      );
    for (const item of info.referencedFiles) visit(resolve(dirname(file), item.fileName), options);
    for (const item of info.typeReferenceDirectives)
      visit(
        ts.resolveTypeReferenceDirective(item.fileName, file, options, host)
          .resolvedTypeReferenceDirective?.resolvedFileName,
        options,
      );
    return true;
  }

  for (const options of modes)
    for (const project of projects)
      for (const name of selections) {
        const file = resolve(root, project, "__flower_types__.ts");
        if (
          visit(
            ts.resolveModuleName(name, file, options, host, caches.get(options)).resolvedModule
              ?.resolvedFileName,
            options,
          )
        )
          found.add(name);
      }
  for (const name of names)
    if (![...found].some((specifier) => specifier === name || specifier.startsWith(name + "/")))
      diagnostics.push({
        code: "DEPENDENCY_TYPES_MISSING",
        message: `No installed declarations found for ${name}; application calls retain their unresolved evidence.`,
      });
  for (const provider of providers.values()) {
    provider.files = [...fileNames.get(provider)!];
    diagnostics.push({
      code: "DEPENDENCY_TYPES",
      message: `${provider.name}${provider.version ? "@" + provider.version : ""}: ${provider.files.length} declaration files selected; implementations excluded.`,
    });
  }
  const selection = { declarations: [...providers.values()], diagnostics };
  persistent?.save(selection);
  return selection;
}

/**
 * Select dependency types explicitly so a report does not depend on arbitrary installed packages.
 */
export function createNpmTypesAdapter(
  names: readonly string[],
  dependencyRoot?: string,
  rules: TypeScriptRuleFactory[] = [],
  fromManifest = false,
  cacheFile?: string,
): LanguageAdapter {
  return {
    ...createTypeScriptAdapter([], [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]),
    id: "npm-types",
    /**
     * Reuse the language compiler with declaration-only providers and retain missing package diagnostics.
     */
    async analyze(workspace) {
      const packages = new Set(names);
      const projects = [...new Set([".", ...workspace.projects.map((project) => project.root)])];
      if (fromManifest)
        for (const project of projects) {
          const manifest = ts.sys.readFile(resolve(workspace.root, project, "package.json"));
          if (!manifest) continue;
          const value: unknown = JSON.parse(manifest);
          if (
            value &&
            typeof value === "object" &&
            "dependencies" in value &&
            value.dependencies &&
            typeof value.dependencies === "object"
          )
            for (const name of Object.keys(value.dependencies)) packages.add(name);
        }
      const selected = npmDeclarations(
        dependencyRoot ?? workspace.root,
        [...packages],
        projects,
        workspace.files.flatMap((file) => moduleSpecifiers(file.path, file.text)),
        cacheFile,
      );
      const result = await createTypeScriptAdapter(
        rules,
        [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
        [],
        selected.declarations,
      ).analyze(workspace);
      result.diagnostics.push(...selected.diagnostics);
      return result;
    },
  };
}
