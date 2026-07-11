#!/usr/bin/env node
// Smoke: спавнит сервер по stdio, проверяет initialize, ровно 13 тулов с ключевыми
// именами и NO_AUTH_HELP-онбординг у setup при пустом конфиге.
// Конфиг уводится в temp (SEO_FACTORY_CONFIG_DIR) — живой конфиг машины не трогаем.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import fs from "node:fs";
import os from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(join(os.tmpdir(), "seo-factory-smoke-"));

const env = { ...process.env, SEO_FACTORY_CONFIG_DIR: tmp };
delete env.SEO_FACTORY_BASE_URL;
delete env.SEO_FACTORY_TOKEN;

const child = spawn(process.execPath, [join(root, "src", "index.mjs")], {
  env, stdio: ["pipe", "pipe", "inherit"],
});

const EXPECT_TOOLS = 13;
const KEY_NAMES = [
  "setup", "add_site",
  "list_articles", "get_article", "publish_article", "update_article", "delete_article", "upload_image",
  "validate_article", "audit_orphans", "audit_content", "suggest_links", "match_queries",
];

const got = {};
const timer = setTimeout(() => fail("timeout (нет ответов за 8с)"), 8000);

const rl = createInterface({ input: child.stdout });
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m && m.id != null) got[m.id] = m;
  if (got[1] && got[2] && got[3]) finish();
});

function finish() {
  clearTimeout(timer);
  const init = got[1];
  const tools = got[2]?.result?.tools;
  const names = Array.isArray(tools) ? tools.map((t) => t.name) : [];
  const setupText = got[3]?.result?.content?.[0]?.text || "";
  const ok =
    init?.result?.serverInfo?.name === "seo-factory-mcp" &&
    Array.isArray(tools) && tools.length === EXPECT_TOOLS &&
    KEY_NAMES.every((n) => names.includes(n)) &&
    setupText.includes("add_site"); // NO_AUTH_HELP-онбординг при пустом конфиге
  child.kill();
  if (!ok) {
    console.error("SMOKE FAIL:", JSON.stringify({ init, toolCount: tools?.length, names, setupText }, null, 2));
    process.exit(1);
  }
  console.log(`smoke OK: ${init.result.serverInfo.name} v${init.result.serverInfo.version}, tools=${tools.length}, setup→онбординг ок`);
  process.exit(0);
}

function fail(reason) {
  console.error("SMOKE FAIL:", reason);
  child.kill();
  process.exit(1);
}

child.stdin.write("null\n"); // мусор в stdin не должен ронять сервер (регресс)
child.stdin.write("42\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "setup", arguments: {} } }) + "\n");
