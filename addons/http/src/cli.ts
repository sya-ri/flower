#!/usr/bin/env node
import { serveResolver } from "flower-code-analysis";
import { readFile } from "node:fs/promises";
import { createHttpResolver } from "./index.ts";
import type { HttpRewrite } from "./index.ts";

/**
 * Explicit external origins distinguish known integrations from incomplete deployment mappings.
 */
const origins: string[] = [];

/**
 * Explicit relative prefixes identify paths served by the captured application.
 */
const applicationPaths: string[] = [];

/**
 * Resolver options remain literal arguments in the trusted command array.
 */
const args = process.argv.slice(2);
/**
 * An optional declarative file supplies ordered gateway patterns.
 */
let rewrites: HttpRewrite[] | undefined;

for (let index = 0; index < args.length; index += 2) {
  const value = args[index + 1];
  if (args[index] === "--external-origin" && value) origins.push(value);
  else if (args[index] === "--application-path" && value) applicationPaths.push(value);
  else if (args[index] === "--rewrite-config" && value && !rewrites) {
    const config: unknown = JSON.parse(await readFile(value, "utf8"));
    if (
      !config ||
      typeof config !== "object" ||
      !("rewrites" in config) ||
      !Array.isArray(config.rewrites)
    )
      throw new Error("Expected an HTTP rewrites array");
    rewrites = config.rewrites;
  } else
    throw new Error(
      "Usage: flower-http [--external-origin https://service.example] [--application-path /api] [--rewrite-config rewrites.json]",
    );
}
await serveResolver(createHttpResolver(origins, applicationPaths, rewrites));
