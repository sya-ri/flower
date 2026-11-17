import ts from "typescript";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { portable, configurationInput } from "flower-code-analysis";
import type { TypeScriptContext } from "@flower-code-analysis/typescript";

/**
 * A caller-owned binding retains entrypoint and namespace identity independently of its local name.
 */
export interface CloudflareBinding {
  /**
   * Namespace bindings require a stub before invoking a Durable Object method.
   */
  kind: "service" | "durable";
  /**
   * Deployed Worker name declared by the caller's configuration.
   */
  service: string;
  /**
   * Exported class name, or default when the service binding omits an entrypoint.
   */
  entrypoint: string;
  /**
   * Named environments require explicit deployment selection rather than suffix guessing.
   */
  environment?: string;
}

/**
 * Static deployment metadata is interpreted only inside the optional Cloudflare add-on.
 */
export interface CloudflareDeployment {
  /**
   * Configured persistent resources retain caller binding and physical resource identity.
   */
  resources?: Map<string, CloudflareResource | null>;
  /**
   * Workspace-relative directory owning this configuration and its source files.
   */
  root: string;
  /**
   * Declared deployment name; invalid configurations have no usable name.
   */
  name: string;
  /**
   * Captured main source file, never an executed build output.
   */
  main?: ts.SourceFile;
  /**
   * Duplicate binding names remain ambiguous instead of selecting an arbitrary target.
   */
  bindings: Map<string, CloudflareBinding | null>;

  /**
   * Public literal variables from the selected deployment; secret values are never read.
   */
  vars?: ReadonlyMap<string, string>;
}

/**
 * Storage declarations identify resources without reading credentials or contacting a provider.
 */
export interface CloudflareResource {
  /**
   * Platform resource family, independent of its graph display lane.
   */
  kind: "r2" | "d1";

  /**
   * Configured bucket name or database identifier within the captured deployment scope.
   */
  identity: string;
}

/**
 * Configuration is untrusted data, including nested dictionaries and array entries.
 */
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read nearest JSON or JSONC deployment metadata without evaluating target configuration code.
 */
export function cloudflareConfigurations(
  c: TypeScriptContext,
): Map<ts.SourceFile, CloudflareDeployment> {
  const root = realpathSync(c.workspace.root);
  const cache = new Map<string, CloudflareDeployment | undefined>();

  /**
   * Stop at the workspace boundary and reject symlinked configuration outside captured ownership.
   */
  function configuration(directory: string): CloudflareDeployment | undefined {
    const path = relative(c.workspace.root, directory);
    if (isAbsolute(path) || path === ".." || path.startsWith("../") || path.startsWith("..\\"))
      return;
    if (cache.has(directory)) return cache.get(directory);
    let deployment: CloudflareDeployment | undefined;
    for (const name of ["wrangler.jsonc", "wrangler.json"]) {
      const filename = resolve(directory, name);
      let text: string;
      try {
        const actual = realpathSync(filename);
        const outside = relative(root, actual);
        if (
          isAbsolute(outside) ||
          outside === ".." ||
          outside.startsWith("../") ||
          outside.startsWith("..\\") ||
          statSync(actual).size > 1024 * 1024
        ) {
          deployment = { root: portable(path) || ".", name: "", bindings: new Map() };
          c.fragment.diagnostics.push({
            code: "CLOUDFLARE_CONFIG",
            file: portable(relative(c.workspace.root, filename)),
            message:
              "Deployment metadata is outside the workspace or exceeds the input size limit.",
          });
          break;
        }
        text = readFileSync(actual, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        deployment = { root: portable(path) || ".", name: "", bindings: new Map() };
        c.fragment.diagnostics.push({
          code: "CLOUDFLARE_CONFIG",
          file: portable(relative(c.workspace.root, filename)),
          message: "Deployment metadata could not be read.",
        });
        break;
      }
      const parsed = ts.parseConfigFileTextToJson(filename, text);
      const input = configurationInput(c.workspace.root, filename, text);
      if (input) {
        c.fragment.inputs ??= [];
        c.fragment.inputs.push(input);
      }
      deployment = { root: portable(path) || ".", name: "", bindings: new Map() };
      if (parsed.error || !record(parsed.config) || typeof parsed.config.name !== "string") {
        c.fragment.diagnostics.push({
          code: "CLOUDFLARE_CONFIG",
          file: portable(relative(c.workspace.root, filename)),
          message: "Deployment metadata requires a valid JSON object and Worker name.",
        });
        break;
      }
      const config = parsed.config;
      deployment.name = config.name as string;
      deployment.resources = new Map();
      for (const [key, kind, identityKey] of [
        ["r2_buckets", "r2", "bucket_name"],
        ["d1_databases", "d1", "database_id"],
      ] as const)
        if (Array.isArray(config[key]))
          for (const item of config[key]) {
            if (
              !record(item) ||
              typeof item.binding !== "string" ||
              typeof item[identityKey] !== "string"
            )
              continue;
            deployment.resources.set(
              item.binding,
              deployment.resources.has(item.binding)
                ? null
                : { kind, identity: item[identityKey] as string },
            );
          }
      if (record(config.vars))
        deployment.vars = new Map(
          Object.entries(config.vars).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      if (typeof config.main === "string") {
        const main = resolve(directory, config.main);
        deployment.main = c.files.find((file) => resolve(file.fileName) === main);
      }
      const bindings = deployment.bindings;

      /**
       * A repeated caller binding never silently replaces its earlier deployment identity.
       */
      function binding(name: string, value: CloudflareBinding) {
        bindings.set(name, bindings.has(name) ? null : value);
      }
      if (Array.isArray(config.services))
        for (const item of config.services)
          if (
            record(item) &&
            typeof item.binding === "string" &&
            typeof item.service === "string" &&
            (item.entrypoint === undefined || typeof item.entrypoint === "string")
          )
            binding(item.binding, {
              kind: "service",
              service: item.service,
              entrypoint: typeof item.entrypoint === "string" ? item.entrypoint : "default",
              ...(typeof item.environment === "string" ? { environment: item.environment } : {}),
            });
      const durable = record(config.durable_objects) ? config.durable_objects.bindings : undefined;
      if (Array.isArray(durable))
        for (const item of durable)
          if (
            record(item) &&
            typeof item.name === "string" &&
            typeof item.class_name === "string" &&
            (item.script_name === undefined || typeof item.script_name === "string")
          )
            binding(item.name, {
              kind: "durable",
              service: typeof item.script_name === "string" ? item.script_name : deployment.name,
              entrypoint: item.class_name,
              ...(typeof item.environment === "string" ? { environment: item.environment } : {}),
            });
      if (record(config.env))
        c.fragment.diagnostics.push({
          code: "CLOUDFLARE_ENVIRONMENT",
          file: portable(relative(c.workspace.root, filename)),
          message:
            "Only top-level deployment metadata is selected; named environment overrides are not applied.",
        });
      break;
    }
    if (!deployment) {
      for (const name of ["wrangler.toml", "cloudflare.config.ts"]) {
        try {
          statSync(resolve(directory, name));
        } catch {
          continue;
        }
        deployment = { root: portable(path) || ".", name: "", bindings: new Map() };
        c.fragment.diagnostics.push({
          code: "CLOUDFLARE_CONFIG_UNSUPPORTED",
          file: portable(relative(c.workspace.root, resolve(directory, name))),
          message:
            "This configuration format is not evaluated; provide explicit deployment metadata.",
        });
        break;
      }
    }
    deployment ??=
      directory === resolve(c.workspace.root) ? undefined : configuration(dirname(directory));
    cache.set(directory, deployment);
    return deployment;
  }
  const result = new Map<ts.SourceFile, CloudflareDeployment>();
  for (const file of c.files) {
    const owner = configuration(dirname(resolve(file.fileName)));
    if (owner) result.set(file, owner);
  }
  return result;
}
