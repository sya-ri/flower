#!/usr/bin/env node
import { serveResolver } from "flower-code-analysis";
import { httpResolver } from "./index.ts";
await serveResolver(httpResolver);
