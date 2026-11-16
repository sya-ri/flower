import type { GraphNode, Snapshot } from "../src/model.ts";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

/**
 * Minimal code is parsed without installing or executing target dependencies.
 */
export async function sourceWorkspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flower-source-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

/**
 * A native client/event graph exercises the core without HTTP or web routing.
 */
export function fixture(): Snapshot {
  /**
   * Create native fixture nodes with consistent ownership and source metadata.
   */
  const node = (
    id: string,
    kind: GraphNode["kind"],
    layer: GraphNode["layer"] = "local",
  ): GraphNode => ({
    id,
    kind,
    layer,
    label: id,
    runtime: "jvm",
    language: "java",
    projectId: "p",
    serviceId: "s",
    file: "src/Main.java",
    line: 1,
  });
  return {
    schemaVersion: 1,
    project: "native",
    projects: [{ id: "p", name: "plugin", root: "." }],
    services: [{ id: "s", projectId: "p", name: "plugin", root: ".", addresses: {}, bindings: [] }],
    nodes: [
      node("event", "entrypoint"),
      node("handler", "function"),
      node("shared", "function"),
      node("store", "store", "data"),
      node("other", "entrypoint"),
    ],
    edges: [
      ["event", "handler"],
      ["handler", "shared"],
      ["shared", "handler"],
      ["shared", "store"],
      ["other", "shared"],
    ].map(([from, to], index) => ({
      id: `e${index}`,
      from,
      to,
      file: "src/Main.java",
      line: index + 1,
      kind: to === "store" ? "write" : "call",
      confidence: "resolved",
      evidence: "test",
    })),
    coverage: { files: 1, analyzed: 1, languages: { java: 1 } },
    diagnostics: [],
    unresolved: [],
  };
}
