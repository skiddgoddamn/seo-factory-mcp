// Слоёный multi-site конфиг. Источник правды — файл (пишется тулом add_site);
// env SEO_FACTORY_BASE_URL / SEO_FACTORY_TOKEN — seed для quickstart одного сайта,
// мержится В ПАМЯТИ (в файл не пишется). Каталог переопределяется env
// SEO_FACTORY_CONFIG_DIR — обязательно для тестов/smoke, чтобы не трогать живой конфиг.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";

export const configDir = () =>
  process.env.SEO_FACTORY_CONFIG_DIR || path.join(os.homedir(), ".seo-factory-mcp");
const configFile = () => path.join(configDir(), "config.json");

// Если env-переменная не задана, Claude Code подставляет шаблон "${VAR}" литералом —
// такое значение нельзя считать настоящим (иначе оно перекроет файл — вечный 401).
export const cleanEnv = (v) => {
  const s = (v || "").trim();
  return s && !s.startsWith("${") ? s : "";
};

const DEFAULT_ARTICLE_PATH = "/articles";

export function normalizeSite(s) {
  const baseUrl = String(s.baseUrl || "").trim().replace(/\/+$/, "");
  let articlePath = String(s.articlePath || DEFAULT_ARTICLE_PATH).trim();
  if (!articlePath.startsWith("/")) articlePath = "/" + articlePath;
  articlePath = articlePath.replace(/\/+$/, "");
  return {
    baseUrl,
    articlePath,
    tokensPath: s.tokensPath ? "/" + String(s.tokensPath).trim().replace(/^\/+|\/+$/g, "") : null,
    token: (s.token || "").trim(),
    yandexHost: s.yandexHost ? normalizeYandexHost(s.yandexHost) : null,
    metrikaCounter: s.metrikaCounter ?? null,
    hiddenTags: Array.isArray(s.hiddenTags) ? s.hiddenTags.filter(Boolean) : [],
  };
}

// host_id Вебмастер-API выглядит как "https:example.com:443" (двоеточия — не опечатка).
// Принимаем и обычный URL — нормализуем сами, чтобы скиллы подставляли значение в yd_webmaster_* как есть.
export function normalizeYandexHost(input) {
  const s = String(input).trim();
  if (/^https?:[^/]/.test(s)) return s; // уже host_id
  try {
    const u = new URL(s.includes("://") ? s : `https://${s}`);
    const scheme = u.protocol.replace(":", "");
    const port = u.port || (scheme === "http" ? "80" : "443");
    return `${scheme}:${u.hostname}:${port}`;
  } catch {
    return s;
  }
}

export function loadConfig() {
  let cfg = { defaultSite: null, sites: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), "utf8"));
    if (raw && typeof raw === "object") {
      cfg.defaultSite = raw.defaultSite ?? null;
      for (const [alias, s] of Object.entries(raw.sites || {})) cfg.sites[alias] = normalizeSite(s);
    }
  } catch { /* нет файла — ок */ }

  const envBase = cleanEnv(process.env.SEO_FACTORY_BASE_URL);
  if (envBase && !cfg.sites.default) {
    cfg.sites.default = normalizeSite({
      baseUrl: envBase,
      token: cleanEnv(process.env.SEO_FACTORY_TOKEN),
    });
    if (!cfg.defaultSite) cfg.defaultSite = "default";
  }
  if (!cfg.defaultSite) {
    const aliases = Object.keys(cfg.sites);
    if (aliases.length) cfg.defaultSite = aliases[0];
  }
  return cfg;
}

export function saveConfig(cfg) {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  // env-seed сайт («default») не персистим — он живёт только в памяти;
  // add_site запрещает алиас default, так что тут всегда именно seed.
  const sites = { ...cfg.sites };
  delete sites.default;
  const file = configFile();
  fs.writeFileSync(file, JSON.stringify({ defaultSite: cfg.defaultSite, sites }, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* windows */ }
  return file;
}

export function resolveSite(cfg, alias) {
  const aliases = Object.keys(cfg.sites);
  if (!aliases.length) return { error: "no-sites" };
  const key = alias || cfg.defaultSite;
  const site = cfg.sites[key];
  if (!site) return { error: "unknown", tried: key, known: aliases };
  return { alias: key, site };
}
