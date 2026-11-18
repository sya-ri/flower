/**
 * A gateway translates a path into the route namespace of a named deployment.
 */
export interface HttpRewrite {
  /**
   * Incoming path template with named segments and an optional terminal rest capture.
   */
  from: string;

  /**
   * Target path template; new names remain placeholders for gateway-supplied segments.
   */
  to: string;

  /**
   * Name of the destination service in the workspace configuration.
   */
  service: string;

  /**
   * Exact gateway origin, required for matching an absolute URL.
   */
  origin?: string;
}

/**
 * A named segment accepts one path segment or captures the remaining segments.
 */
const variable = /^\{([a-zA-Z_][\w-]*)(\*)?\}$/;

/**
 * Validate the documented segment grammar before applying any rewrite.
 */
function parts(path: string): string[] {
  if (!path.startsWith("/") || path.includes("//") || /[?#\\]/.test(path))
    throw new Error(`Invalid HTTP rewrite path: ${path}`);
  const segments = path.split("/").slice(1).filter(Boolean);
  if (
    segments.some(
      (segment, index) =>
        segment === "." ||
        segment === ".." ||
        (/[{}*]/.test(segment) &&
          (!variable.test(segment) || (segment.endsWith("*}") && index !== segments.length - 1))),
    )
  )
    throw new Error(`Invalid HTTP rewrite segments: ${path}`);
  return segments;
}

/**
 * Precompile a rewrite once and require literal source segments to match.
 */
export function compileRewrite(input: HttpRewrite) {
  if (
    !input ||
    typeof input.from !== "string" ||
    typeof input.to !== "string" ||
    typeof input.service !== "string" ||
    !input.service ||
    (input.origin !== undefined && typeof input.origin !== "string")
  )
    throw new Error("Invalid HTTP rewrite");
  const from = parts(input.from);
  const to = parts(input.to);
  const url = input.origin === undefined ? undefined : new URL(input.origin);
  if (
    url &&
    (!["http:", "https:"].includes(url.protocol) ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password)
  )
    throw new Error("An HTTP rewrite origin must contain only its HTTP scheme and host");
  const origin = url?.origin;
  const names = from.flatMap((segment) => variable.exec(segment)?.[1] ?? []);
  if (
    new Set(names).size !== names.length ||
    to.some((segment) =>
      segment.endsWith("*}")
        ? !from.includes(segment)
        : variable.test(segment) && from.includes(segment.slice(0, -1) + "*}"),
    )
  )
    throw new Error(`Invalid HTTP rewrite captures: ${input.from} -> ${input.to}`);

  return {
    service: input.service,
    /**
     * Retain unknown but single-segment values when the gateway supplies a new variable.
     */
    apply(path: string, requestOrigin: string | undefined) {
      if (origin !== requestOrigin || !path.startsWith("/") || path.startsWith("//")) return;
      const incoming = path === "/" ? [] : path.replace(/\/$/, "").split("/").slice(1);
      const captured = new Map<string, string[]>();
      for (const [index, segment] of from.entries()) {
        const placeholder = variable.exec(segment);
        if (placeholder?.[2]) {
          captured.set(placeholder[1], incoming.slice(index));
          break;
        }
        if (!incoming[index] || (!placeholder && segment !== incoming[index])) return;
        if (placeholder) captured.set(placeholder[1], [incoming[index]]);
      }
      if (!from.at(-1)?.endsWith("*}") && from.length !== incoming.length) return;
      const rewritten =
        "/" +
        to
          .flatMap((segment) => {
            const placeholder = variable.exec(segment);
            return placeholder ? (captured.get(placeholder[1]) ?? [segment]) : [segment];
          })
          .join("/");
      return {
        path: rewritten,
        evidence: `Gateway rewrite ${input.from} → ${input.to} (${input.service})`,
      };
    },
  };
}
