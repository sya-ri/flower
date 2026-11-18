import {
  configurationInput,
  inputDigest,
  listWorkspacePaths,
  parseFragment,
  runProcess,
} from "flower-code-analysis";
import { fileURLToPath } from "node:url";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AnalysisContext, LanguageAdapter } from "flower-code-analysis";

/** Import roots containing Python interface declarations. Paths are relative to the analysis root. */
export interface PythonOptions {
  /** Read .pyi interfaces from these explicit roots without importing the packages. */
  stubRoots?: readonly string[];
}

/** Read only regular stub files and retain portable file identities for report evidence. */
async function readStubs(root: string, stubRoots: readonly string[]) {
  const stubs = [];
  for (const [index, directory] of stubRoots.entries()) {
    const base = await realpath(resolve(root, directory));
    const pending = [""];
    for (const parent of pending) {
      const entries = await readdir(join(base, parent), { withFileTypes: true });
      for (const entry of entries) {
        const relative = parent ? `${parent}/${entry.name}` : entry.name;
        if (entry.isDirectory() && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(entry.name)) {
          pending.push(relative);
        }
        if (!entry.isFile() || !/^[\p{ID_Start}_][\p{ID_Continue}]*\.pyi$/u.test(entry.name))
          continue;
        const filename = join(base, relative);
        const info = await stat(filename);
        if (info.size > 1024 * 1024) throw new Error(`Python stub exceeds 1 MiB: ${relative}`);
        const text = await readFile(filename, "utf8");
        const input = configurationInput(root, filename, text);
        stubs.push({
          file: input?.file ?? `stub-root-${index + 1}/${relative}`,
          module: relative.replace(/(?:\/__init__)?\.pyi$/, "").replaceAll("/", "."),
          package: relative.endsWith("/__init__.pyi"),
          digest: input?.sha256 ?? inputDigest(text),
          text,
          input,
        });
      }
    }
  }
  return stubs;
}

/**
 * Read PEP 621 declarations from the projects that own captured Python source.
 */
async function projectManifests(context: AnalysisContext) {
  const ownerIds = new Set(context.files.map((file) => file.projectId));
  const manifests = await Promise.all(
    context.projects
      .filter((project) => ownerIds.has(project.id))
      .map(async (project) => {
        const filename = resolve(context.root, project.root, "pyproject.toml");
        try {
          const actual = await realpath(filename);
          if (!configurationInput(context.root, actual, undefined)) return;
          const info = await stat(actual);
          if (!info.isFile() || info.size > 1024 * 1024) return;
          const contents = await readFile(actual, "utf8");
          const input = configurationInput(context.root, actual, contents);
          if (input) return { projectId: project.id, contents, input };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          const input = configurationInput(context.root, filename, undefined);
          if (input) return { projectId: project.id, contents: undefined, input };
        }
      }),
  );
  return manifests.filter((manifest) => manifest !== undefined);
}

/**
 * Python uses its standard AST parser in an isolated process, never project imports.
 */
export function createPythonAdapter(
  ruleFiles: readonly string[] = [],
  options: PythonOptions = {},
): LanguageAdapter {
  return {
    id: "python",
    /**
     * Locate Python package scopes and report common Python test filename patterns.
     */
    async discover(root) {
      const paths = await listWorkspacePaths(root, [], ["**/.venv/**", "**/__pycache__/**"]);
      return {
        projects: paths
          .filter((path) => path === "pyproject.toml" || path.endsWith("/pyproject.toml"))
          .map((path) => ({
            root: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".",
            runtime: "python",
          })),
        exclude: ["**/.venv/**", "**/__pycache__/**"],
        testPatterns: ["**/test_*.py", "**/*_test.py"],
      };
    },
    extensions: [".py"],

    /**
     * Run the isolated Python AST worker and validate its portable evidence.
     */
    async analyze(context) {
      const [manifests, stubs] = await Promise.all([
        projectManifests(context),
        readStubs(context.root, options.stubRoots ?? []),
      ]);
      const response = await runProcess(
        [
          process.env.FLOWER_PYTHON ?? "python",
          "-I",
          "-S",
          "-B",
          fileURLToPath(new URL("./python.py", import.meta.url)),
        ],
        {
          protocolVersion: 1,
          ...context,
          ruleFiles,
          stubs: stubs.map(({ file, module, package: isPackage, digest, text }) => ({
            file,
            module,
            package: isPackage,
            digest,
            text,
          })),
          manifests: manifests.map(({ projectId, contents, input }) => ({
            projectId,
            contents,
            file: input.file,
          })),
        },
        context.root,
      );
      const fragment = parseFragment(response, context);
      fragment.inputs = [
        ...(fragment.inputs ?? []),
        ...manifests.map(({ input }) => input),
        ...stubs.flatMap(({ input }) => (input ? [input] : [])),
      ];
      return fragment;
    },
  };
}

/**
 * Provide Python syntax and symbol analysis without selecting any framework rules.
 */
export const pythonAdapter = createPythonAdapter();
