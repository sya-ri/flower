import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { sourceWorkspace } from "./helpers.ts";

/**
 * Exercise the distributed CLI entrypoint rather than private command functions.
 */
async function cli(...args: string[]) {
  return promisify(execFile)(process.execPath, ["dist/cli.js", ...args], {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

test("CLI analyzes, renders, traces and inspects a project without source embedding", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function start(){ return helper(); } function helper(){return unknownOperation('SOURCE_ONLY_MARKER');}`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    join(root, "flower.config.json"),
    JSON.stringify({
      addons: [
        {
          id: "typescript",
          command: [process.execPath, resolve("addons/typescript/dist/cli.js")],
          extensions: [".ts"],
        },
      ],
    }),
  );
  const html = join(root, "report.html"),
    json = join(root, "report.json");
  const run = await cli("analyze", root, "--out", html, "--json", json, "--allow-addons");
  assert.equal(JSON.parse(run.stdout).coverage.analyzed, 1);
  const snapshot = JSON.parse(await readFile(json, "utf8"));
  assert.equal(snapshot.sources, undefined);
  assert.ok(!(await readFile(html, "utf8")).includes("SOURCE_ONLY_MARKER"));
  const id = snapshot.nodes.find(
    (node: {
      /**
       * Display name used to find the test's entry symbol.
       */
      label: string;
    }) => node.label === "start",
  ).id;
  assert.equal(
    JSON.parse((await cli("trace", json, id, "--direction", "down")).stdout).nodes.length,
    2,
  );
  assert.equal(JSON.parse((await cli("inspect", json, "--node", id)).stdout).outgoing.length, 1);
  const bundle = JSON.parse(
    (await cli("investigate", json, id, "--max-nodes", "2", "--root", root)).stdout,
  );
  assert.equal(bundle.format, "flower-investigation");
  assert.equal(bundle.nodes.length, 2);
  assert.equal(bundle.freshness.status, "unchanged");
  assert.equal(JSON.parse((await cli("freshness", json, root)).stdout).status, "unchanged");
  await assert.rejects(cli("investigate", json, id, "--depth", "invalid"), /budget/);
  const unresolved = JSON.parse((await cli("inspect", json, "--unresolved")).stdout);
  assert.equal(unresolved[0].count, 1);
  assert.equal(unresolved[0].examples[0].expression, "unknownOperation");
  await assert.rejects(cli("inspect", json, "--node", id, "--unresolved"), /not both/);
  await cli("render", json, "--out", join(root, "again.html"));
  await assert.rejects(cli("trace", json, id, "--direction", "sideways"), /up, down or both/);
  await assert.rejects(cli("analyze", root, "--unknown"), /Unknown option/);
  await cli("analyze", root, "--out", join(root, "details.html"), "--details", "--allow-addons");
  assert.ok((await readFile(join(root, "details.html"), "utf8")).includes("SOURCE_ONLY_MARKER"));
});
