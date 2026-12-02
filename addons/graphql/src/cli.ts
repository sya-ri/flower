#!/usr/bin/env node
import { serveResolver } from "flower-code-analysis";
import { createGraphqlResolver } from "./index.ts";

if (process.argv.length > 2) throw new Error("Usage: flower-graphql");
await serveResolver(createGraphqlResolver());
