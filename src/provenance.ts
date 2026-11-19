import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { isAbsolute, relative, resolve } from "node:path";
import { discover, parseConfig, portable, type FlowerConfig, type Workspace } from "./workspace.ts";
import type { LanguageAdapter } from "./analysis-types.ts";
import type { CapturedInput, Snapshot, SnapshotProvenance } from "./model.ts";

/**
 * Build-time coordinator identity never probes the target's repository for analyzer metadata.
 */
declare const __FLOWER_BUILD__: NonNullable<SnapshotProvenance["generator"]>;

/**
 * Stable configuration fingerprints never disclose executable arguments or secret values.
 */
export function fingerprint(value: unknown): string {
  /**
   * Object key order does not change the identity of the same declarative configuration.
   */
  const canonical = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item)
              .filter(([, value]) => value !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, value]) => [key, canonical(value)]),
          )
        : item;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

/**
 * Fingerprint the exact UTF-8 source representation that adapters receive.
 */
export function inputDigest(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

/**
 * Adapters can fingerprint declarative files they read while keeping external paths out of snapshots.
 */
export function configurationInput(
  root: string,
  filename: string,
  contents: string | undefined,
): CapturedInput | undefined {
  const base = realpathSync(root),
    path = contents === undefined ? resolve(filename) : realpathSync(filename),
    file = portable(relative(base, path));
  if (!file || isAbsolute(file) || file === ".." || file.startsWith("../")) return;
  return {
    file,
    role: "configuration",
    sha256: contents === undefined ? null : inputDigest(contents),
  };
}

/**
 * Source-control metadata is optional and never requires network access or authentication.
 */
async function revision(root: string): Promise<Pick<SnapshotProvenance, "revision" | "dirty">> {
  try {
    const run = promisify(execFile);
    const [head, status] = await Promise.all([
      run("git", ["-C", root, "rev-parse", "HEAD"], {
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      }),
      run("git", ["-C", root, "status", "--porcelain", "--untracked-files=no", "--", "."], {
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      }),
    ]);
    return { revision: head.stdout.trim(), dirty: !!status.stdout.trim() };
  } catch {
    return {};
  }
}

/**
 * Record portable identities before analysis, without serializing local checkout roots.
 */
export async function captureProvenance(
  workspace: Workspace,
  config: FlowerConfig,
  selection: SnapshotProvenance["selection"],
  adapters: LanguageAdapter[],
): Promise<SnapshotProvenance> {
  const state = await revision(workspace.root);
  return {
    generator:
      typeof __FLOWER_BUILD__ === "undefined" ? { version: "development" } : __FLOWER_BUILD__,
    capturedAt: new Date().toISOString(),
    ...state,
    configurationSha256: fingerprint(parseConfig(config)),
    selection,
    analyzers: adapters.map((adapter) => ({
      id: adapter.id,
      ...(adapter.version ? { version: adapter.version } : {}),
      ...(config.addons?.find((item) => item.id === adapter.id)
        ? {
            commandSha256: fingerprint(
              config.addons.find((item) => item.id === adapter.id)!.command,
            ),
          }
        : {}),
    })),
    inputs: workspace.files.map((file) => ({
      file: file.path,
      sha256: inputDigest(file.text),
      role: "source",
    })),
  };
}

/**
 * Read captured inputs only inside the supplied root with bounded streaming memory.
 */
async function currentDigest(root: string, input: CapturedInput): Promise<string | null> {
  try {
    const path = resolve(root, input.file),
      actual = await realpath(path),
      local = relative(await realpath(root), actual);
    if (isAbsolute(local) || local === ".." || local.startsWith("../") || local.startsWith("..\\"))
      throw new Error("Captured input escapes source root");
    const hash = createHash("sha256");
    const stream = createReadStream(actual, { encoding: "utf8" });
    for await (const chunk of stream) hash.update(chunk);
    if (!stream.closed) await once(stream, "close");
    return hash.digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Configuration evidence from multiple adapters must agree on the contents they actually read.
 */
export function mergeCapturedInputs(
  provenance: SnapshotProvenance,
  inputs: CapturedInput[] = [],
): void {
  const known = new Map(provenance.inputs.map((input) => [input.file, input]));
  for (const input of inputs) {
    const previous = known.get(input.file);
    if (previous && previous.sha256 !== input.sha256)
      throw new Error(`Input changed between analyzers: ${input.file}`);
    known.set(input.file, previous ?? input);
  }
  provenance.inputs = [...known.values()].sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Reject a capture whose files changed while its analyzers were running.
 */
export async function verifyCapturedInputs(
  root: string,
  provenance: SnapshotProvenance,
): Promise<void> {
  const changed = (
    await Promise.all(
      provenance.inputs.map(async (input) =>
        (await currentDigest(root, input)) !== input.sha256 ? input.file : undefined,
      ),
    )
  ).filter((value) => value !== undefined);
  if (changed.length)
    throw new Error(`Inputs changed during analysis: ${changed.slice(0, 5).join(", ")}`);
}

/**
 * Check saved evidence without executing analyzers or importing application code.
 */
export async function checkFreshness(snapshot: Snapshot, root: string, config?: FlowerConfig) {
  const captured = snapshot.provenance;
  if (!captured) return { status: "unavailable" as const, reason: "snapshot-has-no-provenance" };
  const changed: string[] = [],
    removed: string[] = [],
    added: string[] = [];
  for (const input of captured.inputs) {
    const current = await currentDigest(root, input);
    if (current === input.sha256) continue;
    if (input.sha256 === null) added.push(input.file);
    else if (current === null) removed.push(input.file);
    else changed.push(input.file);
  }
  const discovered = await discover(
    root,
    {
      exclude: captured.selection.exclude,
      includeFiles: captured.selection.includeFiles,
      includeTests: captured.selection.includeTests,
      maxFileBytes: captured.selection.maxFileBytes,
    },
    captured.selection.extensions,
  );
  const sources = new Set(
    captured.inputs.filter((input) => input.role === "source").map((input) => input.file),
  );
  for (const file of discovered.files) if (!sources.has(file.path)) added.push(file.path);
  const configuration =
    config === undefined
      ? ("not-checked" as const)
      : fingerprint(parseConfig(config)) === captured.configurationSha256
        ? ("matches" as const)
        : ("changed" as const);
  const state = await revision(root);
  return {
    status:
      changed.length || removed.length || added.length || configuration === "changed"
        ? ("changed" as const)
        : ("unchanged" as const),
    scope: "captured-inputs" as const,
    configuration,
    revision: state.revision,
    revisionChanged:
      captured.revision !== undefined && state.revision !== undefined
        ? captured.revision !== state.revision
        : undefined,
    changed: changed.sort(),
    removed: removed.sort(),
    added: [...new Set(added)].sort(),
  };
}
