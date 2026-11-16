import { fileURLToPath } from "node:url";
import { createPythonAdapter } from "@flower-code-analysis/python";
/**
 * Optional rule module owned by this package, loaded only when explicitly selected.
 */
export const pythonSqlRules = fileURLToPath(new URL("./rules.py", import.meta.url));
/**
 * Run these library-specific rules through the independent Python syntax analyzer.
 */
export const pythonSqlAdapter = { ...createPythonAdapter([pythonSqlRules]), id: "python-sql" };
