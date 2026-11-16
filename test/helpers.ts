import type { GraphNode, Snapshot } from "../src/model.ts";

/** A native client/event graph exercises the core without HTTP or web routing. */
export function fixture(): Snapshot {
  const node = (id: string, kind: GraphNode["kind"], layer: GraphNode["layer"] = "local"): GraphNode => ({ id, kind, layer, label: id, runtime: "jvm", language: "java", projectId: "p", serviceId: "s", file: "src/Main.java", line: 1 });
  return {
    schemaVersion: 1, project: "native", projects: [{ id: "p", name: "plugin", root: "." }], services: [{ id: "s", projectId: "p", name: "plugin", root: ".", addresses: {}, bindings: [] }],
    nodes: [node("event", "entrypoint"), node("handler", "function"), node("shared", "function"), node("store", "store", "data"), node("other", "entrypoint")],
    edges: [["event", "handler"], ["handler", "shared"], ["shared", "handler"], ["shared", "store"], ["other", "shared"]].map(([from, to], index) => ({ id: `e${index}`, from, to, file: "src/Main.java", line: index + 1, kind: to === "store" ? "write" : "call", confidence: "resolved", evidence: "test" })),
    coverage: { files: 1, analyzed: 1, languages: { java: 1 } }, diagnostics: [], unresolved: [],
  };
}
