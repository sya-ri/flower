import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { jsxExtensions, jsxRules } from "../addons/jsx/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { reactQueryRules } from "../addons/react-query/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { axiosRules } from "../addons/axios/src/index.ts";
import { createPythonAdapter } from "../addons/python/src/index.ts";
import type { PythonOptions } from "../addons/python/src/index.ts";
import { fastapiRules } from "../addons/fastapi/src/index.ts";
import { sqlmodelRules } from "../addons/sqlmodel/src/index.ts";
import { sqlalchemyRules } from "../addons/sqlalchemy/src/index.ts";
import { pythonSqlRules } from "../addons/python-sql/src/index.ts";
import { pythonHttpRules } from "../addons/python-http/src/index.ts";
import { createHttpResolver } from "../addons/http/src/index.ts";
import { nodeDeclarations } from "../addons/node/src/index.ts";
import { webPlatformDeclarations, webPlatformLibraries } from "../addons/web-platform/src/index.ts";
import type { AnalyzeOptions } from "../src/index.ts";

/**
 * Compose existing rules so each language prepares the full example's source once.
 */
export function adapters(
  applicationPaths: string[] = [],
  pythonOptions: PythonOptions = {},
): Pick<AnalyzeOptions, "adapters" | "resolvers"> {
  return {
    adapters: [
      createTypeScriptAdapter(
        [jsxRules, reactRules, reactQueryRules, fetchRules, axiosRules],
        jsxExtensions,
        webPlatformLibraries,
        [...webPlatformDeclarations, ...nodeDeclarations],
      ),
      createPythonAdapter(
        [fastapiRules, sqlmodelRules, sqlalchemyRules, pythonSqlRules, pythonHttpRules],
        pythonOptions,
      ),
    ],
    resolvers: [createHttpResolver([], applicationPaths)],
  };
}
