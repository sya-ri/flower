#!/usr/bin/env node
import { serveResolver } from "flower-code-analysis";
import { createHttpResolver } from "./index.ts";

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

for (let index = 0; index < args.length; index += 2) {
  const value = args[index + 1];
  if (args[index] === "--external-origin" && value) origins.push(value);
  else if (args[index] === "--application-path" && value) applicationPaths.push(value);
  else
    throw new Error(
      "Usage: flower-http [--external-origin https://service.example] [--application-path /api]",
    );
}
await serveResolver(createHttpResolver(origins, applicationPaths));
