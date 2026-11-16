#!/usr/bin/env node
import { serveResolver } from "flower-code-analysis";
import { createHttpResolver } from "./index.ts";

/**
 * Explicit external origins distinguish known integrations from incomplete deployment mappings.
 */
const origins: string[] = [];

/**
 * Resolver options remain literal arguments in the trusted command array.
 */
const args = process.argv.slice(2);

for (let index = 0; index < args.length; index += 2) {
  if (args[index] !== "--external-origin" || !args[index + 1])
    throw new Error("Usage: flower-http [--external-origin https://service.example]");
  origins.push(args[index + 1]);
}
await serveResolver(createHttpResolver(origins));
