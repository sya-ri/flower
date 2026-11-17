import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { discover, parseConfig } from "../src/workspace.ts";
import { sourceWorkspace } from "./helpers.ts";

test("explicit generated source inputs bypass Git ignores while retaining discovery exclusions and diagnostics", async (t) => {
  const root = await sourceWorkspace({
    ".gitignore": "generated/\n",
    "main.ts": "export function start(){}",
    "generated/routes.ts": "export function route(){}",
    "generated/skip.ts": "export function excluded(){}",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root], { windowsHide: true });
  assert.deepEqual(
    (await discover(root, {}, [".ts"])).files.map((file) => file.path),
    ["main.ts"],
  );
  const selected = await discover(
    root,
    {
      includeFiles: [
        "generated/routes.ts",
        "./generated/routes.ts",
        "generated/skip.ts",
        "generated/missing.ts",
      ],
      exclude: ["**/skip.ts"],
    },
    [".ts"],
  );
  assert.deepEqual(selected.files.map((file) => file.path).sort(), [
    "generated/routes.ts",
    "main.ts",
  ]);
  assert.ok(
    selected.diagnostics.some(
      (item) => item.code === "SOURCE_READ" && item.file === "generated/missing.ts",
    ),
  );
  assert.throws(() => parseConfig({ includeFiles: [42] }), /Invalid/);
  for (const path of ["../outside.ts", "C:\\outside.ts", "/outside.ts"])
    assert.throws(() => parseConfig({ includeFiles: [path] }), /inside/);
});
