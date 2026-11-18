import ts from "typescript";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { isBuiltin } from "node:module";
import { listWorkspacePaths, type AnalysisContext, type SourceFile } from "flower-code-analysis";

/**
 * Conditional exports are data; only their declared paths are considered as source candidates.
 */
function exportPaths(value: unknown, conditions: Set<string>, replacement?: string): string[] {
  if (typeof value === "string")
    return value.startsWith("./") && !value.split("/").includes("..") && !value.includes("\\")
      ? [replacement === undefined ? value : value.replaceAll("*", replacement)]
      : [];
  if (Array.isArray(value))
    return value.flatMap((item) => exportPaths(item, conditions, replacement));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value)
    .filter(([key]) => conditions.has(key))
    .flatMap(([, item]) => exportPaths(item, conditions, replacement));
}

/**
 * Redirect workspace declaration exports to selected sources using compiler emit settings.
 * Build scripts and declaration bodies never need to execute or be trusted as current source.
 */
export async function workspaceModules(
  workspace: AnalysisContext,
  inputs: Map<string, SourceFile>,
  readConfiguration: (filename: string) => string | undefined,
) {
  const paths = await listWorkspacePaths(
    workspace.root,
    [],
    ["**/node_modules/**", "**/dist/**", "**/build/**", ...(workspace.exclude ?? [])],
  );
  const packages = new Map<
    string,
    {
      /**
       * Absolute package directory used only while resolving local source files.
       */
      root: string;

      /**
       * Declarative package export paths, validated when inspected.
       */
      exports: unknown;
    } | null
  >();
  const dependencies = new Map<string, Set<string>>();
  const outputs: {
    /**
     * Compiler-declared directory containing emitted declarations.
     */
    output: string;

    /**
     * Compiler-declared source root corresponding to the emit directory.
     */
    source: string;

    /**
     * Compiler inputs constrain an inferred emit root to files owned by that configuration.
     */
    inputs?: ReadonlySet<string>;
  }[] = [];
  for (const path of paths) {
    if (path === "package.json" || path.endsWith("/package.json")) {
      const contents = readConfiguration(resolve(workspace.root, path));
      if (contents === undefined) continue;
      const manifest = JSON.parse(contents);
      dependencies.set(
        dirname(resolve(workspace.root, path)),
        new Set(
          ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap(
            (key) => {
              const value = manifest[key];
              return value && typeof value === "object" && !Array.isArray(value)
                ? Object.keys(value).filter(
                    (name) =>
                      typeof value[name] === "string" &&
                      !/^(?:workspace|file|link):/.test(value[name]),
                  )
                : [];
            },
          ),
        ),
      );
      if (typeof manifest.name === "string")
        packages.set(
          manifest.name,
          packages.has(manifest.name)
            ? null
            : {
                root: dirname(resolve(workspace.root, path)),
                exports: manifest.exports ?? {
                  ".": {
                    types:
                      typeof manifest.types === "string"
                        ? "./" + manifest.types.replace(/^\.\//, "")
                        : undefined,
                    default:
                      typeof manifest.main === "string"
                        ? "./" + manifest.main.replace(/^\.\//, "")
                        : undefined,
                  },
                },
              },
        );
    } else if (/(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(path)) {
      const filename = resolve(workspace.root, path);
      const config = ts.readConfigFile(filename, readConfiguration);
      if (config.error) continue;
      const { options, fileNames } = ts.parseJsonConfigFileContent(
        config.config,
        { ...ts.sys, readFile: readConfiguration },
        dirname(filename),
        undefined,
        filename,
      );
      const output = options.declarationDir ?? options.outDir;
      if (
        !output ||
        options.outFile ||
        !(options.declaration || options.composite || options.emitDeclarationOnly)
      )
        continue;
      if (options.rootDir) {
        outputs.push({ output, source: options.rootDir });
        continue;
      }
      const sources = fileNames
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file))
        .map((file) => resolve(file));
      if (!sources.length) continue;
      let source = options.composite ? dirname(filename) : dirname(sources[0]);
      if (!options.composite)
        for (const file of sources) {
          while (source !== dirname(source)) {
            const path = relative(source, file);
            if (
              path !== ".." &&
              !path.startsWith("../") &&
              !path.startsWith("..\\") &&
              !isAbsolute(path)
            )
              break;
            source = dirname(source);
          }
        }
      outputs.push({ output, source, inputs: new Set(sources) });
    }
  }

  /**
   * Accept an exact captured input or an unambiguous declared output-to-source mapping.
   */
  function sourceFor(filename: string): SourceFile | undefined {
    const direct = inputs.get(resolve(filename));
    if (direct) return direct;
    const candidates = new Map<string, SourceFile>();
    for (const output of outputs) {
      const path = relative(output.output, filename);
      if (path.startsWith("..") || resolve(output.output, path) !== resolve(filename)) continue;
      const suffixes = path.endsWith(".d.mts")
        ? [".mts", ".mjs"]
        : path.endsWith(".d.cts")
          ? [".cts", ".cjs"]
          : path.endsWith(".d.ts")
            ? [".ts", ".tsx", ".js", ".jsx"]
            : [];
      const stem = path.replace(/\.d\.[cm]?ts$/, "");
      for (const suffix of suffixes) {
        const filename = resolve(output.source, stem + suffix);
        if (output.inputs && !output.inputs.has(filename)) continue;
        const input = inputs.get(filename);
        if (input) candidates.set(input.path, input);
      }
    }
    return candidates.size === 1 ? [...candidates.values()][0] : undefined;
  }

  /**
   * Resolve package subpaths even when an ignored declaration output has not been generated.
   */
  function resolveModule(
    name: string,
    options: ts.CompilerOptions,
    resolved: ts.ResolvedModuleFull | undefined,
  ): ts.ResolvedModuleFull | undefined {
    let source = resolved ? sourceFor(resolved.resolvedFileName) : undefined;
    if (!source) {
      const packageName = name.startsWith("@")
        ? name.split("/").slice(0, 2).join("/")
        : name.split("/")[0];
      const pkg = packages.get(packageName);
      if (pkg) {
        const key = name === packageName ? "." : "." + name.slice(packageName.length);
        let value: unknown = pkg.exports;
        let replacement: string | undefined;
        if (
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value) &&
          Object.keys(value).some((entry) => entry.startsWith("."))
        ) {
          const entries = value as Record<string, unknown>;
          value = entries[key];
          if (value === undefined) {
            const pattern = Object.keys(entries)
              .filter((item) => {
                const [prefix, suffix] = item.split("*");
                return item.includes("*") && key.startsWith(prefix) && key.endsWith(suffix);
              })
              .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
            if (pattern) {
              const [prefix, suffix] = pattern.split("*");
              replacement = key.slice(prefix.length, key.length - suffix.length);
              if (!replacement.split("/").includes("..") && !replacement.includes("\\"))
                value = entries[pattern];
            }
          }
        } else if (key !== ".") value = undefined;
        const paths = exportPaths(
          value,
          new Set(["types", "import", "default", ...(options.customConditions ?? [])]),
          replacement,
        );
        const candidates = new Map<string, SourceFile>();
        for (const path of paths) {
          const input = sourceFor(resolve(pkg.root, path));
          if (input) candidates.set(input.path, input);
        }
        if (candidates.size === 1) source = [...candidates.values()][0];
      }
    }
    if (!source) return resolved;
    const extensions: Record<string, ts.Extension> = {
      ".ts": ts.Extension.Ts,
      ".tsx": ts.Extension.Tsx,
      ".mts": ts.Extension.Mts,
      ".cts": ts.Extension.Cts,
      ".js": ts.Extension.Js,
      ".jsx": ts.Extension.Jsx,
      ".mjs": ts.Extension.Mjs,
      ".cjs": ts.Extension.Cjs,
    };
    return {
      resolvedFileName: source.absolute,
      extension: extensions[extname(source.path)],
      isExternalLibraryImport: false,
    };
  }

  /**
   * Only declared package dependencies and Node built-ins establish an external import boundary.
   * Workspace packages and unresolved relative paths retain their application uncertainty.
   */
  function external(name: string, containingFile: string): boolean {
    if (isBuiltin(name)) return true;
    if (name.startsWith(".") || isAbsolute(name) || name.includes(":")) return false;
    const packageName = name.startsWith("@")
      ? name.split("/").slice(0, 2).join("/")
      : name.split("/")[0];
    if (packages.has(packageName)) return false;
    let directory = dirname(resolve(containingFile));
    const root = resolve(workspace.root);
    while (
      directory === root ||
      (!relative(root, directory).startsWith("..") && !isAbsolute(relative(root, directory)))
    ) {
      if (dependencies.get(directory)?.has(packageName)) return true;
      if (directory === root) break;
      directory = dirname(directory);
    }
    return false;
  }

  return {
    resolve: resolveModule,
    external,
    /**
     * A missing workspace export remains an application gap independently of installed types.
     */
    internal(name: string) {
      const packageName = name
        .split("/")
        .slice(0, name.startsWith("@") ? 2 : 1)
        .join("/");
      return packages.has(packageName);
    },
  };
}
