/**
 * A digest identifies captured content without embedding code, credentials, or workstation paths.
 */
export interface CapturedInput {
  /**
   * Workspace-relative path owned by the source checkout.
   */
  file: string;
  /**
   * SHA-256 of captured UTF-8 contents, or null for an explicitly checked absent configuration file.
   */
  sha256: string | null;
  /**
   * Source contributes graph coverage; configuration contributes interpretation only.
   */
  role: "source" | "configuration";
}

/**
 * Reproduction evidence remains independent of the analyzed language or framework.
 */
export interface SnapshotProvenance {
  /**
   * Coordinator build identity, distinct from the analyzed application's revision.
   */
  generator?: {
    /**
     * Package version, or development when running unbundled sources.
     */
    version: string;
    /**
     * Coordinator source revision embedded by the build, when available.
     */
    revision?: string;
    /**
     * Tracked coordinator edits present when the executable was built.
     */
    dirty?: boolean;
  };
  /**
   * UTC capture timestamp, independent of the execution host's locale.
   */
  capturedAt: string;
  /**
   * Optional source-control revision; no repository URL or local root is serialized.
   */
  revision?: string;
  /**
   * Tracked modifications at capture time; file digests also cover generated and untracked inputs.
   */
  dirty?: boolean;
  /**
   * Fingerprint of the effective explicit analysis configuration.
   */
  configurationSha256: string;
  /**
   * Selected analyzers and command fingerprints, without executable arguments or environment values.
   */
  analyzers: {
    /**
     * Portable analyzer identity from its protocol or in-process adapter.
     */
    id: string;
    /**
     * Optional implementation version reported by the selected adapter.
     */
    version?: string;
    /**
     * Configured executable fingerprint; source text and secrets are not copied here.
     */
    commandSha256?: string;
  }[];
  /**
   * Effective source selection needed to detect added inputs without running analyzers again.
   */
  selection: {
    /**
     * Captured language-independent filename suffixes.
     */
    extensions: string[];
    /**
     * Effective discovery exclusions, including analyzer hints.
     */
    exclude: string[];
    /**
     * Explicit source files that may be ignored by version control.
     */
    includeFiles: string[];
    /**
     * Preserve whether default test exclusions were disabled during capture.
     */
    includeTests?: boolean;
    /**
     * Preserve a raised source size limit so freshness rediscovers the same large inputs.
     */
    maxFileBytes?: number;
  };
  /**
   * Source and configuration fingerprints supplied by the coordinator and optional analyzers.
   */
  inputs: CapturedInput[];
}

/**
 * Validate portable input metadata before any supplied path is read.
 */
export function validCapturedInput(value: unknown): value is CapturedInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.file === "string" &&
    item.file.length > 0 &&
    !/^[A-Za-z]:|^\/|\\|(?:^|\/)\.\.(?:\/|$)/.test(item.file) &&
    ["source", "configuration"].includes(String(item.role)) &&
    ((typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256)) ||
      (item.sha256 === null && item.role === "configuration"))
  );
}

/**
 * Old snapshots can omit provenance; supplied metadata must match its portable contract.
 */
export function validProvenance(value: unknown): value is SnapshotProvenance {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>,
    selection = p.selection as Record<string, unknown> | undefined;
  /**
   * Lists remain JSON strings rather than executable discovery commands.
   */
  const strings = (items: unknown): items is string[] =>
    Array.isArray(items) && items.every((item) => typeof item === "string");
  return (
    (p.generator === undefined ||
      (!!p.generator &&
        typeof p.generator === "object" &&
        typeof (p.generator as Record<string, unknown>).version === "string" &&
        ((p.generator as Record<string, unknown>).revision === undefined ||
          typeof (p.generator as Record<string, unknown>).revision === "string") &&
        ((p.generator as Record<string, unknown>).dirty === undefined ||
          typeof (p.generator as Record<string, unknown>).dirty === "boolean"))) &&
    typeof p.capturedAt === "string" &&
    Number.isFinite(Date.parse(p.capturedAt)) &&
    (p.revision === undefined || typeof p.revision === "string") &&
    (p.dirty === undefined || typeof p.dirty === "boolean") &&
    typeof p.configurationSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(p.configurationSha256) &&
    Array.isArray(p.inputs) &&
    p.inputs.every(validCapturedInput) &&
    new Set(p.inputs.map((item) => item.file)).size === p.inputs.length &&
    !!selection &&
    typeof selection === "object" &&
    strings(selection.extensions) &&
    strings(selection.exclude) &&
    strings(selection.includeFiles) &&
    (selection.includeTests === undefined || typeof selection.includeTests === "boolean") &&
    (selection.maxFileBytes === undefined ||
      (Number.isSafeInteger(selection.maxFileBytes) && (selection.maxFileBytes as number) > 0)) &&
    Array.isArray(p.analyzers) &&
    p.analyzers.every(
      (item) =>
        !!item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        (item.version === undefined || typeof item.version === "string") &&
        (item.commandSha256 === undefined ||
          (typeof item.commandSha256 === "string" && /^[a-f0-9]{64}$/.test(item.commandSha256))),
    )
  );
}
