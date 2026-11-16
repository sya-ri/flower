import { fileURLToPath } from "node:url";
import { parseFragment, runProcess } from "../addon.ts";
import type { LanguageAdapter } from "./types.ts";

/**
 * Python uses its standard AST parser in an isolated process, never project imports.
 */
export const pythonAdapter: LanguageAdapter = {
  id: "python",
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
        fileURLToPath(new URL("./python.py", import.meta.url)),
      ],
      { protocolVersion: 1, ...context },
      context.root,
    );
    return parseFragment(response, context);
  },
};
