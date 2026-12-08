import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { existingPath, writeAtomicFile } from "./file-output.ts";
import { parseSnapshot, type CapturedInput, type Snapshot, type SourceLocation } from "./model.ts";

/**
 * Graph records are stored with their source occurrences, including cross-file call edges.
 */
type Part = Pick<
  Required<Snapshot>,
  "nodes" | "edges" | "unresolved" | "diagnostics" | "callBoundaries"
> & {
  /** Captured fingerprints needed to check whether this source or configuration changed. */
  inputs: CapturedInput[];
  /** Optional captured source body. */
  source?: string;
};

/**
 * Groups that have a global order in the single-file representation.
 */
const groups = ["nodes", "edges", "unresolved", "diagnostics", "callBoundaries", "inputs"] as const;

/**
 * A contiguous run of records from one part. Runs preserve ordering without adding offsets to parts.
 */
type Run = [file: string, count: number];

/**
 * Snapshot-wide metadata and the current immutable file parts.
 */
interface Manifest {
  /** Identifies output that FLOWer can update. */
  format: "flower-snapshot-directory";
  /** Version of the directory representation, independent of the snapshot schema. */
  version: 1;
  /** Snapshot-wide metadata and presence of optional snapshot fields. */
  snapshot: Snapshot;
  /** Workspace-relative source identity to content digest. The empty key owns fileless records. */
  parts: Record<string, string>;
  /** Order of the records in each array of the original snapshot. */
  order: Record<(typeof groups)[number], Run[]>;
}

/**
 * Restrict filesystem lookups to filenames FLOWer itself can generate.
 */
const digestPattern = /^[a-f0-9]{64}$/;

/**
 * Git can check out the same JSON with CRLF line endings.
 */
function digest(text: string): string {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
}

/**
 * Accept only JSON objects before reading directory-specific fields.
 */
function record(item: unknown): item is Record<string, unknown> {
  return typeof item === "object" && item !== null && !Array.isArray(item);
}

/**
 * Publish deterministic UTF-8 JSON with a trailing newline.
 */
function json(item: unknown): string {
  return JSON.stringify(item, null, 2) + "\n";
}

/**
 * Group records by occurrence while retaining the order seen by existing queries.
 */
function partition(snapshot: Snapshot) {
  const parts = new Map<string, Part>();
  /** Allocate storage only for files with captured evidence. */
  function part(file: string): Part {
    const found = parts.get(file);
    if (found) return found;
    const created: Part = {
      nodes: [],
      edges: [],
      unresolved: [],
      diagnostics: [],
      callBoundaries: [],
      inputs: [],
    };
    parts.set(file, created);
    return created;
  }
  /** Record consecutive items from the same file as one compact manifest entry. */
  function distribute<T extends Partial<Pick<SourceLocation, "file">>>(
    items: readonly T[],
    append: (part: Part, item: T) => void,
  ): Run[] {
    const order: Run[] = [];
    for (const item of items) {
      const file = item.file ?? "";
      append(part(file), item);
      const previous = order.at(-1);
      if (previous?.[0] === file) previous[1]++;
      else order.push([file, 1]);
    }
    return order;
  }

  const order = {
    nodes: distribute(snapshot.nodes, (part, item) => part.nodes.push(item)),
    edges: distribute(snapshot.edges, (part, item) => part.edges.push(item)),
    unresolved: distribute(snapshot.unresolved, (part, item) => part.unresolved.push(item)),
    diagnostics: distribute(snapshot.diagnostics, (part, item) => part.diagnostics.push(item)),
    callBoundaries: distribute(snapshot.callBoundaries ?? [], (part, item) =>
      part.callBoundaries.push(item),
    ),
    inputs: distribute(snapshot.provenance?.inputs ?? [], (part, item) => part.inputs.push(item)),
  };
  for (const [file, source] of Object.entries(snapshot.sources ?? {})) part(file).source = source;
  return { parts: [...parts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), order };
}

/**
 * Check the manifest before using any of its digests as a local filename.
 */
function parseManifest(text: string): Manifest {
  const value: unknown = JSON.parse(text);
  if (
    !record(value) ||
    value.format !== "flower-snapshot-directory" ||
    value.version !== 1 ||
    !record(value.parts) ||
    !Object.values(value.parts).every(
      (key) => typeof key === "string" && digestPattern.test(key),
    ) ||
    !record(value.order)
  )
    throw new Error("Invalid FLOWer snapshot directory manifest");
  const order = value.order;
  for (const group of groups) {
    const runs = order[group];
    if (
      !Array.isArray(runs) ||
      !runs.every(
        (run) =>
          Array.isArray(run) &&
          run.length === 2 &&
          typeof run[0] === "string" &&
          Number.isSafeInteger(run[1]) &&
          run[1] > 0,
      )
    )
      throw new Error(`Invalid FLOWer snapshot directory order: ${group}`);
  }
  return { ...(value as unknown as Manifest), snapshot: parseSnapshot(value.snapshot) };
}

/**
 * Merge one ordered record group without accepting missing or unreferenced records.
 */
function assemble<T>(order: Run[], parts: Map<string, Part>, select: (part: Part) => T[]): T[] {
  const offsets = new Map<string, number>();
  const ordered: T[] = [];
  for (const [file, count] of order) {
    const part = parts.get(file);
    const values = part && select(part);
    const offset = offsets.get(file) ?? 0;
    if (!values || count > values.length - offset)
      throw new Error(`Incomplete FLOWer snapshot directory: ${file}`);
    for (let index = offset; index < offset + count; index++) ordered.push(values[index]);
    offsets.set(file, offset + count);
  }
  for (const [file, part] of parts)
    if ((offsets.get(file) ?? 0) !== select(part).length)
      throw new Error(`Unlisted FLOWer snapshot records: ${file}`);
  return ordered;
}

/**
 * Read parts belonging to one manifest. Immutable digests prevent a mixed snapshot during updates.
 */
async function restore(directory: string, manifest: Manifest): Promise<Snapshot> {
  const parts = new Map<string, Part>();
  const partDirectory = join(directory, "parts");
  if (!(await lstat(partDirectory)).isDirectory())
    throw new Error("FLOWer snapshot parts must be stored in a directory");
  for (const [file, key] of Object.entries(manifest.parts)) {
    const path = join(partDirectory, key + ".json");
    if (!(await lstat(path)).isFile()) throw new Error(`Invalid FLOWer snapshot part: ${file}`);
    const text = await readFile(path, "utf8");
    if (digest(text) !== key)
      throw new Error(`FLOWer snapshot part does not match its digest: ${file}`);
    const part: unknown = JSON.parse(text);
    if (
      !record(part) ||
      !groups.every((group) => Array.isArray(part[group])) ||
      (part.source !== undefined && typeof part.source !== "string")
    )
      throw new Error(`Invalid FLOWer snapshot part: ${file}`);
    parts.set(file, part as unknown as Part);
  }
  const { snapshot, order } = manifest;
  const callBoundaries = assemble(order.callBoundaries, parts, (part) => part.callBoundaries);
  const inputs = assemble(order.inputs, parts, (part) => part.inputs);
  const sources = Object.fromEntries(
    [...parts].flatMap(([file, part]) => (part.source === undefined ? [] : [[file, part.source]])),
  );
  if (
    (!snapshot.callBoundaries && callBoundaries.length) ||
    (!snapshot.provenance && inputs.length) ||
    (!snapshot.sources && Object.keys(sources).length)
  )
    throw new Error("FLOWer snapshot parts do not match the manifest metadata");
  return parseSnapshot({
    ...snapshot,
    nodes: assemble(order.nodes, parts, (part) => part.nodes),
    edges: assemble(order.edges, parts, (part) => part.edges),
    unresolved: assemble(order.unresolved, parts, (part) => part.unresolved),
    diagnostics: assemble(order.diagnostics, parts, (part) => part.diagnostics),
    ...(snapshot.callBoundaries ? { callBoundaries } : {}),
    ...(snapshot.provenance ? { provenance: { ...snapshot.provenance, inputs } } : {}),
    ...(snapshot.sources ? { sources } : {}),
  });
}

/**
 * Read a split snapshot, retrying with the new manifest if a writer retired the original parts.
 */
export async function readSnapshotDirectory(directory: string): Promise<Snapshot> {
  const index = join(directory, "manifest.json");
  if (!(await lstat(index)).isFile()) throw new Error("Invalid FLOWer snapshot directory manifest");
  let text = await readFile(index, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      return await restore(directory, parseManifest(text));
    } catch (error) {
      if (attempt >= 2) throw error;
      const current = await readFile(index, "utf8");
      if (current === text) throw error;
      text = current;
    }
  }
}

/**
 * Keep writes out of unrelated directories and reject symlinked storage.
 */
export async function checkSnapshotDirectory(path: string, writing = false): Promise<string> {
  const directory = resolve(path);
  try {
    if (!(await lstat(directory)).isDirectory())
      throw new Error(`Snapshot destination must be a directory: ${directory}`);
    const entries = await readdir(directory, { withFileTypes: true });
    if (!writing && entries.some((entry) => entry.name === ".write-lock"))
      throw new Error(`Snapshot directory is being written: ${directory}`);
    const existing = entries.filter((entry) => entry.name !== ".write-lock");
    if (!existing.length) return directory;
    const manifest = existing.find((entry) => entry.name === "manifest.json");
    const parts = existing.find((entry) => entry.name === "parts");
    if (!manifest?.isFile() || !parts?.isDirectory())
      throw new Error(`Refusing to replace a non-snapshot directory: ${directory}`);
    parseManifest(await readFile(join(directory, "manifest.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || writing) throw error;
  }
  return directory;
}

/**
 * Save changed parts, then publish the index and remove content that is no longer referenced.
 */
export async function writeSnapshotDirectory(path: string, snapshot: Snapshot): Promise<string> {
  const directory = await checkSnapshotDirectory(path);
  await mkdir(directory, { recursive: true });
  const lockPath = join(directory, ".write-lock");
  const lock = await open(lockPath, "wx");
  const partsDirectory = join(directory, "parts");
  const written: string[] = [];
  let published = false;
  try {
    await checkSnapshotDirectory(directory, true);
    const { parts, order } = partition(snapshot);
    await mkdir(partsDirectory, { recursive: true });
    const index: [string, string][] = [];
    for (const [file, part] of parts) {
      const text = json(part);
      const key = digest(text);
      const destination = join(partsDirectory, key + ".json");
      const existing = await existingPath(destination);
      if (existing && !existing.isFile())
        throw new Error(`Invalid FLOWer snapshot part destination: ${destination}`);
      if (!existing) {
        await writeAtomicFile(destination, text);
        written.push(destination);
      } else if (digest(await readFile(destination, "utf8")) !== key)
        throw new Error(`FLOWer snapshot part does not match its digest: ${destination}`);
      index.push([file, key]);
    }
    const manifest: Manifest = {
      format: "flower-snapshot-directory",
      version: 1,
      snapshot: {
        ...snapshot,
        nodes: [],
        edges: [],
        unresolved: [],
        diagnostics: [],
        ...(snapshot.callBoundaries ? { callBoundaries: [] } : {}),
        ...(snapshot.provenance ? { provenance: { ...snapshot.provenance, inputs: [] } } : {}),
        ...(snapshot.sources ? { sources: {} } : {}),
      },
      parts: Object.fromEntries(index),
      order,
    };
    await writeAtomicFile(join(directory, "manifest.json"), json(manifest));
    published = true;
    const active = new Set(index.map(([, key]) => key + ".json"));
    for (const file of await readdir(partsDirectory))
      if (file.endsWith(".json") && digestPattern.test(file.slice(0, -5)) && !active.has(file))
        await rm(join(partsDirectory, file), { force: true });
  } finally {
    try {
      if (!published) {
        for (const file of written) await rm(file, { force: true });
        await rmdir(partsDirectory).catch((error: NodeJS.ErrnoException) => {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
        });
      }
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  }
  return directory;
}
