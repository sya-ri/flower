import {
  configurationInput,
  listWorkspacePaths,
  parseFragment,
  runProcess,
} from "flower-code-analysis";
import { fileURLToPath } from "node:url";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { AnalysisContext, LanguageAdapter } from "flower-code-analysis";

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
export function createPythonAdapter(ruleFiles: readonly string[] = []): LanguageAdapter {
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
      const manifests = await projectManifests(context);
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
          manifests: manifests.map(({ projectId, contents, input }) => ({
            projectId,
            contents,
            file: input.file,
          })),
        },
        context.root,
      );
      const fragment = parseFragment(response, context);
      fragment.inputs = [...(fragment.inputs ?? []), ...manifests.map(({ input }) => input)];
      return fragment;
    },
  };
}

/**
 * Provide Python syntax and symbol analysis without selecting any framework rules.
 */
export const pythonAdapter = createPythonAdapter();
