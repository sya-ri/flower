import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { InvocationCondition } from "flower-code-analysis";

/**
 * A source span recorded by the compiler plugin, with one-based lines and UTF-16 columns.
 */
export interface EvidenceSpan {
  /**
   * Source path relative to the build root, or absolute when the file lies outside it.
   */
  file: string;
  /**
   * First line.
   */
  line?: number;
  /**
   * First column.
   */
  column?: number;
  /**
   * Line at the exclusive end.
   */
  endLine?: number;
  /**
   * Column at the exclusive end.
   */
  endColumn?: number;
}

/**
 * An annotation as the compiler resolved it, with constant arguments by parameter name.
 */
export interface EvidenceAnnotation {
  /**
   * Qualified annotation class name.
   */
  type?: string;
  /**
   * Constant arguments; arrays hold their element values.
   */
  arguments: Record<string, unknown>;
}

/**
 * A class, interface, object, or enum class.
 */
export interface EvidenceClass extends EvidenceSpan {
  /**
   * Qualified name, or a synthetic identity for an anonymous object.
   */
  id: string;
  /**
   * Simple name.
   */
  name: string;
  /**
   * Compiler class kind, such as CLASS, INTERFACE, OBJECT, or ENUM_CLASS.
   */
  kind: string;
  /**
   * Qualified names of direct supertypes.
   */
  supertypes: string[];
  /**
   * Annotations on the class.
   */
  annotations: EvidenceAnnotation[];
  /**
   * Properties the class declares.
   */
  properties?: EvidenceProperty[];
}

/**
 * A property a class declares.
 */
export interface EvidenceProperty {
  /**
   * Qualified property name.
   */
  id: string;
  /**
   * Simple name.
   */
  name: string;
  /**
   * Qualified declared type.
   */
  type?: string;
  /**
   * Declared visibility, such as `public`.
   */
  visibility?: string;
  /**
   * Qualified names of the properties it overrides.
   */
  overrides?: string[];
  /**
   * Annotations on the property, such as a serial name.
   */
  annotations?: EvidenceAnnotation[];
}

/**
 * A function, constructor, accessor, lambda, or property initializer.
 */
export interface EvidenceDeclaration extends EvidenceSpan {
  /**
   * Signature identity shared by calls in every module.
   */
  id: string;
  /**
   * Declared name; accessors use their property's name.
   */
  name: string;
  /**
   * Declaration role.
   */
  kind: "function" | "constructor" | "getter" | "setter" | "lambda" | "initializer";
  /**
   * For a lambda, the branches, loops, and catch blocks around the place it is passed, with a loop
   * when the function receiving it runs it for each element.
   */
  conditions?: EvidenceCondition[];
  /**
   * Qualified name of the containing class.
   */
  owner?: string;
  /**
   * Qualified name of the property an accessor or initializer belongs to.
   */
  property?: string;
  /**
   * Enclosing declaration of a lambda or local function.
   */
  parent?: string;
  /**
   * Call that receives a lambda as an argument.
   */
  call?: number;
  /**
   * Parameter of that call receiving the lambda.
   */
  parameter?: string;
  /**
   * Extension receiver type.
   */
  receiver?: string;
  /**
   * Whether the function has no body, as an interface method.
   */
  abstract?: boolean;
  /**
   * Declared visibility, such as `public` or `private`.
   */
  visibility?: string;
  /**
   * Compile-time value of a property initializer, when it is a constant.
   */
  value?: unknown;
  /**
   * Signatures of the declarations this function overrides.
   */
  overrides?: string[];
  /**
   * Whether the compiler or a compiler plugin wrote the declaration, as for delegated members,
   * data class and enum members, and serializers.
   */
  generated?: boolean;
  /**
   * Whether an initializer is an `init { }` block, which runs as part of every constructor.
   */
  block?: boolean;
  /**
   * Whether an initializer is an enum entry's, which runs when the enum class loads.
   */
  enumEntry?: boolean;
  /**
   * Qualified names of the properties that the property an initializer or accessor belongs to
   * overrides.
   */
  overriddenProperties?: string[];
  /**
   * Annotations on the declaration.
   */
  annotations?: EvidenceAnnotation[];
  /**
   * Qualified return type.
   */
  returns?: string;
}

/**
 * A branch, loop, or catch block recorded around a call or lambda. One the compiler wrote, rather
 * than the source, has no position.
 */
export type EvidenceCondition = Omit<
  InvocationCondition,
  "file" | "line" | "column" | "endLine" | "endColumn"
> &
  EvidenceSpan;

/**
 * A value argument of a recorded call.
 */
export interface EvidenceArgument {
  /**
   * Parameter name, or `<this>` for a receiver.
   */
  name: string;
  /**
   * Parameter kind: DispatchReceiver, ExtensionReceiver, Context, or Regular.
   */
  kind: string;
  /**
   * Static type of the argument expression.
   */
  type: string;
  /**
   * Compile-time value of a constant argument.
   */
  value?: unknown;
  /**
   * Whether the argument is a lambda recorded as its own declaration.
   */
  lambda?: boolean;
  /**
   * Properties or enum entries the argument reads directly.
   */
  references?: string[];
  /**
   * Parameter of the calling function that the argument passes on unchanged.
   */
  parameter?: string;
  /**
   * Parts of a string template whose value is not known at compile time: literal text, a
   * parameter of the calling function, or any other expression.
   */
  template?: (
    | {
        /** Literal text. */
        text: string;
      }
    | {
        /** Parameter of the calling function. */
        parameter: string;
      }
    | {
        /** Any other expression. */
        dynamic: true;
      }
  )[];
}

/**
 * A call, property access, constructor call, or callable reference resolved by the compiler.
 */
export interface EvidenceCall extends EvidenceSpan {
  /**
   * Position of the call in its module, referenced by lambdas.
   */
  id: number;
  /**
   * Declaration containing the call.
   */
  from: string;
  /**
   * Signature of the resolved declaration.
   */
  target: string;
  /**
   * Qualified name of the target, or of the property an accessor reads.
   */
  name: string;
  /**
   * Qualified name of the class declaring the target.
   */
  owner?: string;
  /**
   * Package of the target.
   */
  package?: string;
  /**
   * Access role; `class` is a class literal such as `Type::class`, whose target is the class.
   */
  kind: "call" | "get" | "set" | "constructor" | "reference" | "field" | "class";
  /**
   * Property an accessor or field access reads or writes.
   */
  property?: string;
  /**
   * Whether the target comes from a dependency rather than this module's sources.
   */
  external?: boolean;
  /**
   * Source file declaring the target, when it was compiled in this module.
   */
  targetFile?: string;
  /**
   * Static type of the call's result.
   */
  type?: string;
  /**
   * Explicit or inferred type arguments.
   */
  typeArguments?: string[];
  /**
   * Arguments, including receivers.
   */
  arguments?: EvidenceArgument[];
  /**
   * How the enclosing expression uses the call's value: returned, discarded, or captured.
   */
  completion?: string;
  /**
   * Branches, loops, and catch blocks around the call inside its declaration, outermost first.
   */
  conditions?: EvidenceCondition[];
}

/**
 * One module's evidence file.
 */
export interface ModuleEvidence {
  /**
   * Format identity.
   */
  schema: "flower-kotlin-ir/1";
  /**
   * Compiler module name.
   */
  module: string;
  /**
   * Compiled source files with their digests.
   */
  files: {
    /**
     * Source path relative to the build root.
     */
    path: string;
    /**
     * SHA-256 of the compiled file.
     */
    sha256: string;
    /**
     * Declared package.
     */
    package: string;
  }[];
  /**
   * Classes declared in the module.
   */
  classes: EvidenceClass[];
  /**
   * Functions and other executable declarations.
   */
  declarations: EvidenceDeclaration[];
  /**
   * Resolved calls.
   */
  calls: EvidenceCall[];
}

/**
 * Read every evidence file below a directory, in a stable order.
 */
export async function readEvidence(directory: string): Promise<
  {
    /**
     * Evidence file that was read.
     */
    filename: string;
    /**
     * Its parsed contents.
     */
    evidence: ModuleEvidence;
  }[]
> {
  const result = [];
  const pending = [resolve(directory)];
  while (pending.length) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const filename = join(current, entry.name);
      if (entry.isDirectory()) pending.push(filename);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        const evidence = JSON.parse(await readFile(filename, "utf8")) as ModuleEvidence;
        if (evidence.schema !== "flower-kotlin-ir/1")
          throw new Error(`Unsupported Kotlin evidence: ${filename}`);
        result.push({ filename, evidence });
      }
    }
  }
  return result.sort((left, right) => left.filename.localeCompare(right.filename));
}
