import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseSnapshot } from "../src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("one executable TypeScript adapter composes routing, server HTTP and declaration providers", async (t) => {
  const express = resolve("addons/express/dist/index.js") + "#expressRules";
  const server = resolve("addons/fetch/dist/index.js") + "#serverHttpRules";
  const axios = resolve("addons/axios/dist/index.js") + "#axiosRules";
  const root = await sourceWorkspace({
    "gateway/main.ts": `
      import got from "got";
      import * as undici from "undici";
      import { Client } from "undici";
      import axios from "axios";
      import { client as sdk } from "transport-sdk";
      const client = got.extend({ prefixUrl: "https://inventory.example/v1" });
      const pool = new Client("https://inventory.example");
      const alias = sdk;
      declare const destination: string;
      export async function read() {
        await got("https://inventory.example/v1/items", { method: "GET" });
        await client.get("items");
        await client("https://inventory.example/v1/items", { prefixUrl: "" });
        await undici.request("https://inventory.example/v1/items");
        await pool.request({ path: "/v1/items", method: "GET" });
        await axios.create({ baseURL: "https://inventory.example/v1" }).get("items");
        await alias.post({ service: "inventory", path: "/items?secret=VALUE" });
        await alias.send("scope", { target: "inventory", resource: "/items", verb: "GET" });
        await alias.post({ service: destination, path: "/items" });
        await got(destination);
        const unrelated = { post: (input: unknown) => input };
        unrelated.post({ service: "inventory", path: "/items" });
        Buffer.from("data");
      }
    `,
    "inventory/main.ts": `import express from "express"; const api = express(); api.route("/items").get(list).post(add); function list(){} function add(){}`,
    ".flower/http.json": JSON.stringify({
      [server]: [
        {
          module: "transport-sdk",
          export: "client",
          member: "post",
          serviceProperty: "service",
          pathProperty: "path",
          method: "POST",
        },
        {
          module: "transport-sdk",
          export: "client",
          member: "send",
          argument: 1,
          serviceProperty: "target",
          pathProperty: "resource",
          methodProperty: "verb",
        },
      ],
    }),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "flower.config.json"),
    JSON.stringify({
      addons: [
        {
          id: "typescript",
          extensions: [".ts"],
          discovery: true,
          timeoutMs: 60_000,
          command: [
            process.execPath,
            resolve("addons/typescript/dist/cli.js"),
            "--rules",
            express,
            "--rules",
            server,
            "--rules",
            axios,
            "--declarations",
            resolve("addons/node/dist/index.js") + "#nodeDeclarations",
            "--rule-options",
            "./.flower/http.json",
          ],
        },
      ],
      services: [
        { name: "gateway", root: "gateway" },
        {
          name: "inventory",
          root: "inventory",
          addresses: { http: ["https://inventory.example/v1"] },
        },
      ],
      resolvers: [
        { protocol: "http", command: [process.execPath, resolve("addons/http/dist/cli.js")] },
      ],
    }),
  );
  const report = join(root, "report.html");
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["dist/cli.js", "analyze", root, "--allow-addons", "--progress", "--out", report],
    { windowsHide: true },
  );
  assert.equal(JSON.parse(stdout).coverage.analyzed, 2);
  assert.match(stderr, /TypeScript: extracting calls 1\/2/);
  assert.equal(stderr.match(/building compiler program/g)?.length, 1);
  const snapshot = parseSnapshot(JSON.parse(await readFile(join(root, "report.json"), "utf8")));
  assert.ok(snapshot.provenance?.inputs.some((input) => input.file === ".flower/http.json"));
  const apis = new Set(snapshot.nodes.filter((node) => node.kind === "api").map((node) => node.id));
  const calls = snapshot.edges.filter((edge) => edge.protocol === "http" && apis.has(edge.to));
  assert.deepEqual(calls.map((edge) => edge.evidence).sort(), [
    "axios-request",
    "configured-http-contract",
    "configured-http-contract",
    "got-request",
    "got-request",
    "got-request",
    "undici-client-request",
    "undici-request",
  ]);
  const sdk = calls.filter((edge) => edge.evidence === "configured-http-contract");
  assert.deepEqual(
    sdk.map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label).sort(),
    ["GET /items", "POST /items"],
  );
  assert.equal(
    snapshot.unresolved.filter((item) => item.expression === "http:POST {dynamic}").length,
    1,
  );
  assert.equal(
    snapshot.unresolved.filter((item) => item.expression === "http:GET {dynamic}").length,
    1,
  );
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "Buffer.from"));
});
