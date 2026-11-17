import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  createTypeScriptAdapter,
  type TypeScriptDeclarations,
} from "@flower-code-analysis/typescript";

/**
 * Resolve only this add-on's installed declaration dependencies without importing their runtime code.
 */
const require = createRequire(import.meta.url);

/**
 * Select the declaration entry family supported by the compiler bundled with the language add-on.
 * Older compiler compatibility directories are not included alongside the current declarations.
 */
export const nodeDeclarations: TypeScriptDeclarations[] = ["@types/node", "undici-types"].map(
  (name) => {
    const owner =
      name === "undici-types"
        ? createRequire(require.resolve("@types/node/package.json"))
        : require;
    const root = dirname(owner.resolve(`${name}/package.json`));
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
      (path) => path.endsWith(".d.ts") && !/^ts\d/.test(path.replaceAll("\\", "/")),
    );
    return { name, root, files, standard: true };
  },
);

/**
 * Keep Node runtime type knowledge optional and separate from application source implementations.
 */
export const nodeAdapter = {
  ...createTypeScriptAdapter(
    [],
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    [],
    nodeDeclarations,
  ),
  id: "node",
};
