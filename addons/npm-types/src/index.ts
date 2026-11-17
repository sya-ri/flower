import ts from "typescript";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
  createTypeScriptAdapter,
  type TypeScriptDeclarations,
  type TypeScriptRuleFactory,
} from "@flower-code-analysis/typescript";
import type { Diagnostic, LanguageAdapter } from "flower-code-analysis";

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
 * Read selected installed declaration graphs in both module modes without importing package code.
 */
export function npmDeclarations(
  root: string,
  names: readonly string[],
  projects: readonly string[] = ["."],
  imports: readonly string[] = [],
): NpmDeclarations {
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

  /**
   * Follow declaration references only; runtime source and package scripts are never evaluated.
   */
  function visit(input: string | undefined, options: ts.CompilerOptions): boolean {
    if (!input || !/\.d\.[cm]?ts$/.test(input) || !existsSync(input)) return false;
    const file = realpathSync(input);
    const key = `${file}:${options.moduleResolution}`;
    if (visited.has(key)) return true;
    visited.add(key);
    const cache = caches.get(options);
    let directory = dirname(file);
    let metadata: Partial<Record<"name" | "version", unknown>> | undefined;
    while (directory !== dirname(directory)) {
      try {
        metadata = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
        if (typeof metadata?.name === "string") break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      directory = dirname(directory);
    }
    if (typeof metadata?.name !== "string" || metadata.name === "typescript") return false;
    let provider = providers.get(directory);
    if (!provider) {
      provider = {
        name: metadata.name,
        root: directory,
        files: [],
        entryFiles: [],
        ...(typeof metadata.version === "string" ? { version: metadata.version } : {}),
      };
      providers.set(directory, provider);
    }
    const path = relative(directory, file);
    if (!provider.files.includes(path)) provider.files = [...provider.files, path];
    const info = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
    for (const item of info.importedFiles)
      visit(
        ts.resolveModuleName(item.fileName, file, options, ts.sys, cache).resolvedModule
          ?.resolvedFileName,
        options,
      );
    for (const item of info.referencedFiles) visit(resolve(dirname(file), item.fileName), options);
    for (const item of info.typeReferenceDirectives)
      visit(
        ts.resolveTypeReferenceDirective(item.fileName, file, options, ts.sys)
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
            ts.resolveModuleName(name, file, options, ts.sys, caches.get(options)).resolvedModule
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
  for (const provider of providers.values())
    diagnostics.push({
      code: "DEPENDENCY_TYPES",
      message: `${provider.name}${provider.version ? "@" + provider.version : ""}: ${provider.files.length} declaration files selected; implementations excluded.`,
    });
  return { declarations: [...providers.values()], diagnostics };
}

/**
 * Select dependency types explicitly so a report does not depend on arbitrary installed packages.
 */
export function createNpmTypesAdapter(
  names: readonly string[],
  dependencyRoot?: string,
  rules: TypeScriptRuleFactory[] = [],
): LanguageAdapter {
  return {
    ...createTypeScriptAdapter([], [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]),
    id: "npm-types",
    /**
     * Reuse the language compiler with declaration-only providers and retain missing package diagnostics.
     */
    async analyze(workspace) {
      const selected = npmDeclarations(
        dependencyRoot ?? workspace.root,
        names,
        workspace.projects.map((project) => project.root),
        workspace.files.flatMap((file) =>
          ts.preProcessFile(file.text, true, true).importedFiles.map((item) => item.fileName),
        ),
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
