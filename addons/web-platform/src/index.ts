import { createTypeScriptAdapter } from "@flower-code-analysis/typescript";

/**
 * Shared Web runtime declarations cover Fetch, URL, streams, encoding, crypto, and cancellation.
 * Browser document APIs continue to follow the source project's own compiler-library selection.
 */
export const webPlatformLibraries = ["lib.webworker.d.ts", "lib.webworker.iterable.d.ts"] as const;

/**
 * Add standard runtime boundaries without placing platform-specific API names in FLOWer's core.
 */
export const webPlatformAdapter = {
  ...createTypeScriptAdapter(
    [],
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    webPlatformLibraries,
  ),
  id: "web-platform",
};
