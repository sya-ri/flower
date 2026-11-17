import { jsxRules } from "../addons/jsx/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { honoRules } from "../addons/hono/src/index.ts";
import { expressRules } from "../addons/express/src/index.ts";
import { tanstackRules } from "../addons/tanstack/src/index.ts";
import { drizzleRules } from "../addons/drizzle/src/index.ts";
import { fetchRules } from "../addons/fetch/src/index.ts";
import { cloudflareRules } from "../addons/cloudflare/src/index.ts";
import { sqlRules } from "../addons/sql/src/index.ts";
/**
 * Compose optional analyzers in integration tests without making them core defaults.
 */
export const webRules = [
  jsxRules,
  reactRules,
  honoRules,
  expressRules,
  tanstackRules,
  drizzleRules,
  fetchRules,
  cloudflareRules,
  sqlRules,
];

/**
 * Include JSX dialects only when the integration fixture selects JSX analysis.
 */
export const scriptExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
