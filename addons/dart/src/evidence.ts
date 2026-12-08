import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { InvocationCondition } from "flower-code-analysis";

/**
 * A source span recorded by the analyzer, with one-based lines and columns.
 */
export interface DartSpan {
  /**
   * Source path relative to the recorded project root, or absolute when the file lies outside it.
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
   * Line at the end.
   */
  endLine?: number;
  /**
   * Column at the end.
   */
  endColumn?: number;
}

/**
 * A branch, loop, or catch block around a call or closure inside its declaration.
 */
export type DartCondition = Omit<
  InvocationCondition,
  "file" | "line" | "column" | "endLine" | "endColumn"
> &
  DartSpan;

/**
 * A constant value the analyzer evaluated: a literal, a list, `{ entries }` for a map, `{ type,
 * enum }` for an enum value, or `{ type, fields }` for an object.
 */
export type DartConstant =
  | string
  | number
  | boolean
  | null
  | DartConstant[]
  | {
      /**
       * Identity of the value's class.
       */
      type?: string;
      /**
       * Name of an enum value.
       */
      enum?: string;
      /**
       * Field values of an object, including inherited ones.
       */
      fields?: Record<string, DartConstant>;
      /**
       * Key and value pairs of a map.
       */
      entries?: [DartConstant, DartConstant][];
    };

/**
 * An annotation with its evaluated value.
 */
export interface DartAnnotation {
  /**
   * Identity of the annotation's class.
   */
  type?: string;
  /**
   * The annotation's constant value.
   */
  value?: DartConstant;
}

/**
 * A static type and the classes it mentions, including type arguments.
 */
export interface DartType {
  /**
   * Type as Dart displays it.
   */
  display: string;
  /**
   * Identities of the classes in the type.
   */
  mentions: string[];
}

/**
 * A class, mixin, enum, extension, or extension type.
 */
export interface DartClass extends DartSpan {
  /**
   * Identity: library URI and name.
   */
  id: string;
  /**
   * Declared name.
   */
  name: string;
  /**
   * Declaration kind, such as `class` or `mixin`.
   */
  kind: string;
  /**
   * Identities of every supertype, or of the type an extension extends.
   */
  supertypes: string[];
  /**
   * Annotations on the class.
   */
  annotations: DartAnnotation[];
}

/**
 * A function, method, constructor, accessor, closure, or variable initializer.
 */
export interface DartDeclaration extends DartSpan {
  /**
   * Identity shared by calls in every library.
   */
  id: string;
  /**
   * Declared name; closures are `<closure>`.
   */
  name: string;
  /**
   * Declaration role.
   */
  kind: "function" | "method" | "constructor" | "getter" | "setter" | "closure" | "initializer";
  /**
   * Identity of the containing class.
   */
  owner?: string;
  /**
   * Enclosing declaration of a closure or local function.
   */
  parent?: string;
  /**
   * Call that receives a closure as an argument.
   */
  call?: number;
  /**
   * Parameter of that call receiving the closure.
   */
  parameter?: string;
  /**
   * Guards where a closure is passed, outermost first, with a `loop` when the function receiving
   * it runs it for each element.
   */
  conditions?: DartCondition[];
  /**
   * Getter identity of the variable an initializer belongs to.
   */
  property?: string;
  /**
   * Whether the declaration has no body.
   */
  abstract?: boolean;
  /**
   * Whether the declaration is static or top-level.
   */
  static?: boolean;
  /**
   * Whether a constructor is a factory.
   */
  factory?: boolean;
  /**
   * Whether a constructor takes nothing and does nothing, as a private `Util._()` does.
   */
  empty?: boolean;
  /**
   * Identities of the supertype members this member overrides.
   */
  overrides?: string[];
  /**
   * Declared return type, or the variable's type for an initializer.
   */
  returns?: DartType;
  /**
   * Annotations on the declaration.
   */
  annotations?: DartAnnotation[];
  /**
   * Evaluated value of a constant variable.
   */
  constant?: DartConstant;
  /**
   * Whether the language provides the declaration rather than the source, as it does an enum's
   * `values`.
   */
  generated?: boolean;
}

/**
 * A value argument of a recorded call.
 */
export interface DartArgument {
  /**
   * Name of the parameter receiving the argument, or the position when it is unknown.
   */
  name: string;
  /**
   * Static type of the argument expression.
   */
  type?: string;
  /**
   * Value of a literal argument.
   */
  value?: string | number | boolean;
  /**
   * Whether the argument is a closure recorded as its own declaration.
   */
  closure?: boolean;
  /**
   * Identities the argument reads directly, such as a variable or a static getter.
   */
  references?: string[];
  /**
   * Parts of a string interpolation: literal text, a parameter of the calling function, or a
   * dynamic part.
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
  /**
   * Parameter of the calling function that the argument passes on unchanged.
   */
  parameter?: string;
  /**
   * Position of the recorded call the argument is, in the same evidence file.
   */
  call?: number;
}

/**
 * A call, getter or setter access, constructor call, or tear-off resolved by the analyzer.
 */
export interface DartCall extends DartSpan {
  /**
   * Position of the call in its evidence file, referenced by closures.
   */
  id: number;
  /**
   * Declaration containing the call.
   */
  from: string;
  /**
   * Identity of the resolved declaration.
   */
  target: string;
  /**
   * Name of the target.
   */
  name: string;
  /**
   * Identity of the class declaring the target.
   */
  owner?: string;
  /**
   * URI of the library declaring the target, or its path below the recorded root when it has only a
   * `file:` URI, as a test file outside every package does.
   */
  library?: string;
  /**
   * Access role.
   */
  kind: "call" | "get" | "set" | "constructor" | "reference";
  /**
   * Whether the target lies outside the recorded files.
   */
  external?: boolean;
  /**
   * Source file declaring the target, when it lies below the recorded root.
   */
  targetFile?: string;
  /**
   * Static type of the call's result.
   */
  type?: DartType;
  /**
   * Arguments in source order.
   */
  arguments?: DartArgument[];
  /**
   * How the code uses the call's value: awaited, returned, discarded, or captured.
   */
  completion?: string;
  /**
   * Branches, loops, and catch blocks around the call inside its declaration, outermost first.
   */
  conditions?: DartCondition[];
}

/**
 * One recording run's evidence file.
 */
export interface DartEvidence {
  /**
   * Format identity.
   */
  schema: "flower-dart/1";
  /**
   * Recorded source files with their digests.
   */
  files: {
    /**
     * Source path relative to the recorded root.
     */
    path: string;
    /**
     * SHA-256 of the analyzed file.
     */
    sha256: string;
    /**
     * Library URI of the file, or its path below the recorded root when it has only a `file:` URI.
     */
    library: string;
    /**
     * Whether the file says a code generator wrote it.
     */
    generated?: boolean;
  }[];
  /**
   * Classes declared in the recorded files.
   */
  classes: DartClass[];
  /**
   * Functions and other executable declarations.
   */
  declarations: DartDeclaration[];
  /**
   * Resolved calls.
   */
  calls: DartCall[];
}

/**
 * Read every evidence file below a directory, or one evidence file, in a stable order.
 */
export async function readEvidence(path: string): Promise<DartEvidence[]> {
  const result: [string, DartEvidence][] = [];
  const pending = [resolve(path)];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.endsWith(".json")) {
      const evidence = JSON.parse(await readFile(current, "utf8")) as DartEvidence;
      if (evidence.schema !== "flower-dart/1")
        throw new Error(`Unsupported Dart evidence: ${current}`);
      result.push([current, evidence]);
      continue;
    }
    for (const entry of await readdir(current, { withFileTypes: true }))
      if (entry.isDirectory() || (entry.isFile() && entry.name.endsWith(".json")))
        pending.push(join(current, entry.name));
  }
  return result
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, evidence]) => evidence);
}
