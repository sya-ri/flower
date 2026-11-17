import {
  createTypeScriptAdapter,
  type TypeScriptDeclarations,
} from "@flower-code-analysis/typescript";
import ts from "typescript";
import { dirname } from "node:path";

/**
 * Shared Web runtime declarations cover Fetch, URL, streams, encoding, crypto, and cancellation.
 * Browser document APIs continue to follow the source project's own compiler-library selection.
 */
export const webPlatformLibraries = ["lib.webworker.d.ts", "lib.webworker.iterable.d.ts"] as const;

/**
 * DOM iterators augment browser scopes only; Worker scopes do not gain document APIs or DOM types.
 */
export const webPlatformDeclarations: TypeScriptDeclarations[] = [
  {
    name: "lib.dom.iterable.d.ts",
    root: dirname(ts.getDefaultLibFilePath({})),
    files: ["lib.dom.iterable.d.ts"],
    standard: true,
    requiresLibraries: ["lib.dom.d.ts"],
  },
];

/**
 * Add standard runtime boundaries without placing platform-specific API names in FLOWer's core.
 */
export const webPlatformAdapter = {
  ...createTypeScriptAdapter(
    [],
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    webPlatformLibraries,
    webPlatformDeclarations,
  ),
  id: "web-platform",
};
