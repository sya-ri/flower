import type { GraphNode } from "flower-code-analysis";
import type { EvidenceAnnotation, KotlinContext, KotlinRule } from "@flower-code-analysis/kotlin";

/**
 * Koin annotations that declare a definition: the container builds an annotated class through
 * its constructor, and calls an annotated function to provide its result.
 * See https://insert-koin.io/docs/reference/koin-annotations/definitions.
 */
const definitions = new Set(
  ["Single", "Singleton", "Factory", "Scoped", "KoinViewModel", "KoinWorker"].map(
    (name) => `org.koin.core.annotation.${name}`,
  ),
);

/**
 * Koin definitions declared with annotations are built and called by the Koin container, not by
 * the sources, so each project gets a `Koin definitions` entry point reaching the constructors of
 * annotated classes and the annotated provider functions.
 */
export function koinRules(context: KotlinContext): KotlinRule {
  return {
    id: "koin",

    /**
     * Connect every annotated definition once every declaration has its node.
     */
    finish() {
      /**
       * Whether annotations declare a Koin definition.
       */
      const annotated = (annotations: EvidenceAnnotation[] | undefined) =>
        !!annotations?.some((annotation) => definitions.has(annotation.type ?? ""));
      const classes = new Set(
        [...context.classes.values()]
          .filter((type) => context.captured(type.file) && annotated(type.annotations))
          .map((type) => type.id),
      );
      // One entry point per project, so a definition is reached from the container that holds it.
      const entries = new Map<string, GraphNode>();
      for (const declaration of context.declarations.values()) {
        const defined =
          declaration.kind === "constructor"
            ? !!declaration.owner && classes.has(declaration.owner)
            : declaration.kind === "function" && annotated(declaration.annotations);
        const node = defined && context.node(declaration.id);
        if (!node) continue;
        let entry = entries.get(node.projectId);
        if (!entry) {
          entry = context.addNode("entrypoint", "Koin definitions", context.location(declaration), {
            id: `entrypoint:koin:${node.projectId}`,
            runtime: "server",
            properties: { entrypoint: "koin-definitions" },
          });
          entries.set(node.projectId, entry);
        }
        context.addEdge(
          entry,
          node,
          context.location(declaration),
          "call",
          "inferred",
          "koin-definition",
        );
      }
    },
  };
}
