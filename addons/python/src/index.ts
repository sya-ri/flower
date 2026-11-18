import { listWorkspacePaths } from "flower-code-analysis";
import { fileURLToPath } from "node:url";
import { parseFragment, runProcess } from "flower-code-analysis";
import type { LanguageAdapter } from "flower-code-analysis";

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
      const response = await runProcess(
        [
          process.env.FLOWER_PYTHON ?? "python",
          "-I",
          "-S",
          "-B",
          fileURLToPath(new URL("./python.py", import.meta.url)),
        ],
        { protocolVersion: 1, ...context, ruleFiles },
        context.root,
      );
      return parseFragment(response, context);
    },
  };
}

/**
 * Provide Python syntax and symbol analysis without selecting any framework rules.
 */
export const pythonAdapter = createPythonAdapter();
