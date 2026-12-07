import type { KotlinContext, KotlinRule } from "@flower-code-analysis/kotlin";

/**
 * Packages of the standard library and platform, which build and transform values without
 * serializing them; the Kotlin add-on treats calls into them as standard APIs.
 */
const standardPackages = /^(?:kotlin|kotlinx\.coroutines|java|javax)(?:\.|$)/;

/**
 * The serialization compiler plugin writes a `$serializer` object into each `@Serializable` class,
 * and a `serializer()` function into its companion, which a sealed class uses to pick its
 * subclasses' serializers.
 * See https://github.com/Kotlin/kotlinx.serialization/blob/master/docs/serializers.md.
 */
const generatedSerializer = "$serializer";

/**
 * A library call that names a `@Serializable` source class as a type argument, such as
 * `call.receive<Request>()` or `Json.decodeFromString<Value>(text)`, reads or writes values of that
 * class with the serializer the compiler plugin generated, which the library looks up through the
 * type. The call reaches the methods the library calls on that serializer and the companion's
 * `serializer()`, so the class's constructor and its validation are reached from the call.
 */
export function serializationRules(context: KotlinContext): KotlinRule {
  let lookups: Map<string, string> | undefined;
  /**
   * The generated `serializer()` of each class's companion, by the class.
   */
  const lookup = (type: string) => {
    lookups ??= new Map(
      [...context.declarations.values()]
        .filter(
          (declaration) =>
            declaration.name === "serializer" &&
            declaration.generated &&
            declaration.owner?.endsWith(".Companion"),
        )
        .map((declaration) => [declaration.owner!.slice(0, -".Companion".length), declaration.id]),
    );
    const id = lookups.get(type);
    return id === undefined ? undefined : context.node(id);
  };
  return {
    id: "kotlinx-serialization",

    /**
     * Connect a library call to the serializers of the source classes it names as type arguments.
     */
    call(call, owner) {
      // The standard library builds and transforms values without serializing them.
      if (!call.external || standardPackages.test(call.package ?? "")) return;
      const at = context.location(call);
      for (const type of new Set(call.typeArguments ?? [])) {
        const serializer = `${type}.${generatedSerializer}`;
        const targets = context.classes.has(serializer) ? context.callbacks(serializer) : [];
        const companion = lookup(type);
        for (const target of companion ? [...targets, companion] : targets)
          if (target !== owner)
            context.addEdge(owner, target, at, "callback", "inferred", "kotlinx-serializer");
      }
    },
  };
}
