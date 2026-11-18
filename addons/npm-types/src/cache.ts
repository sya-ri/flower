import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { NpmDeclarations } from "./index.ts";

/**
 * A local cache retains all filesystem probes made by declaration resolution, including misses.
 */
interface DeclarationCache {
  /** Tool, platform, and selection identity. */
  key: string;
  /** Fingerprint of each path read or probed by the resolver. */
  inputs: [string, string][];
  /** Declaration providers and diagnostics recovered by the resolver. */
  selection: NpmDeclarations;
}

/**
 * File creation, replacement, and symlink retargeting invalidate the corresponding path.
 */
function fingerprint(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false });
  return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` : "-";
}

/**
 * Warm runs check the prior input set without repeating module resolution or reading declaration contents.
 */
export function readDeclarationCache(file: string, key: string): NpmDeclarations | undefined {
  try {
    const cached: DeclarationCache = JSON.parse(readFileSync(file, "utf8"));
    if (
      cached.key === key &&
      Array.isArray(cached.inputs) &&
      cached.inputs.length &&
      Array.isArray(cached.selection?.declarations) &&
      Array.isArray(cached.selection.diagnostics) &&
      cached.inputs.every(([path, expected]) => fingerprint(path) === expected)
    )
      return cached.selection;
  } catch {
    // A missing, obsolete, or damaged cache can always be rebuilt from selected local dependencies.
  }
}

/**
 * Capture inputs before reading them and avoid persisting a mixed result if an install changes concurrently.
 */
export function declarationCacheWriter(file: string, key: string) {
  mkdirSync(dirname(file), { recursive: true });
  const observed = new Map<string, string>();
  return {
    /** Capture a path once before resolving it. */
    observe(path: string) {
      if (!observed.has(path)) observed.set(path, fingerprint(path));
    },
    /** Replace one cache entry atomically so parallel readers never see a partial document. */
    save(selection: NpmDeclarations) {
      const inputs = [...observed];
      if (!inputs.length || inputs.some(([path, expected]) => fingerprint(path) !== expected))
        return;
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(
          temporary,
          JSON.stringify({ key, inputs, selection } satisfies DeclarationCache),
          { flag: "wx" },
        );
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}
