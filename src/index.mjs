#!/usr/bin/env node
/**
 * seo-factory-mcp — SEO контент-фабрика и цикл роста для любого сайта,
 * реализующего article-API контракт (см. skills/seo-content-factory/reference/site-contract.md).
 * Без внешних зависимостей (голый JSON-RPC по stdio).
 *
 * Multi-site: конфиг ~/.seo-factory-mcp/config.json (пишется тулом add_site),
 * env SEO_FACTORY_BASE_URL/SEO_FACTORY_TOKEN — seed одного сайта (алиас "default",
 * в памяти). Каталог конфига: env SEO_FACTORY_CONFIG_DIR (для тестов).
 *
 * Позиции/запросы/переобход НЕ здесь — это yandex-marketing MCP; скиллы
 * seo-content-factory и seo-growth-loop оркестрируют оба.
 */

import { createInterface } from "node:readline";
import fs from "node:fs";
import path from "node:path";

import { loadConfig, saveConfig, resolveSite, normalizeSite, configDir, cleanEnv } from "./lib/config.mjs";
import { api, ApiError, uploadImage, publicUrl, tokensPage, resolveHome } from "./lib/api.mjs";
import { similarityScore, findOrphans, isHidden } from "./lib/scoring.mjs";
import { stripMd } from "./lib/faq.mjs";
import { validateArticle, firstImageUrl } from "./lib/validate.mjs";

const VERSION = "0.1.0";

const okResult = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const errResult = (e) => ({ isError: true, content: [{ type: "text", text: "❌ " + (e?.message || String(e)) }] });

const NO_AUTH_HELP =
  "Не настроен ни один сайт.\n\n" +
  "Как подключить (помоги пользователю по шагам):\n" +
  "1) Открой <адрес сайта>/articles/api и войди в аккаунт.\n" +
  "2) Создай токен (вид zmcp_...) — он показывается один раз.\n" +
  "3) Пришли сюда адрес сайта и токен — я вызову add_site.\n\n" +
  "⚠️ Токен даёт полный доступ к аккаунту (не только к статьям) — не публикуй его.\n" +
  "Быстрый старт без токена: env SEO_FACTORY_BASE_URL (+ SEO_FACTORY_TOKEN) — сайт «default»; " +
  "read-only тулы (list_articles, get_article, audit_orphans, audit_content, suggest_links, match_queries) работают и без токена.";

function needSite(alias) {
  const cfg = loadConfig();
  const r = resolveSite(cfg, alias);
  if (r.error === "no-sites") throw new Error(NO_AUTH_HELP);
  if (r.error === "unknown") throw new Error(`Сайт «${r.tried}» не настроен. Известные: ${r.known.join(", ")}. Добавь через add_site.`);
  return r;
}

function saveJson(saveToFile, obj) {
  const abs = resolveHome(saveToFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(obj, null, 2));
  return abs;
}

// content инлайном или файлом (~ поддерживается) — большие статьи не гоняем через контекст.
function readContent(a) {
  if (a.contentFile) {
    const abs = resolveHome(a.contentFile);
    try { return fs.readFileSync(abs, "utf8"); } catch { throw new Error(`Файл не найден: ${abs}`); }
  }
  if (typeof a.content === "string" && a.content.trim()) return a.content;
  throw new Error("Передай content (Markdown) или contentFile (путь к .md).");
}

async function fetchList(site) {
  const raw = await api(site, "/api/articles/list");
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.articles) ? raw.articles : [];
  return list.filter((a) => a?.slug);
}

// Кандидаты для графа перелинковки: без скрытых на сайте статей (они 404 для посетителей).
const visible = (list, site) => list.filter((a) => !isHidden(a, site.hiddenTags));

// slug|id → полная статья (публичные GET; владение проверит сам PUT/DELETE).
async function resolveArticle(site, a, notFoundHint = "") {
  if (a.id) return await api(site, `/api/articles/${encodeURIComponent(a.id)}`);
  if (a.slug) {
    try {
      return await api(site, `/api/articles/by-slug/${encodeURIComponent(a.slug)}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new Error(`Статья «${a.slug}» не найдена.${notFoundHint}`);
      throw e;
    }
  }
  throw new Error("Передай slug или id статьи.");
}

function runValidation(a, site, content) {
  const v = validateArticle({ content, title: a.title, articlePath: site.articlePath, baseUrl: site.baseUrl, tags: a.tags });
  if (v.errors.length && a.skipValidation !== true) {
    throw new Error("Валидация не пройдена (обход: skipValidation:true):\n- " + v.errors.join("\n- ") +
      (v.warnings.length ? "\n\nПредупреждения:\n- " + v.warnings.join("\n- ") : ""));
  }
  return v;
}

const TOOLS = [
  {
    name: "setup",
    description: "Статус конфига и авторизации по всем сайтам (живой лёгкий probe GET /api/account/mcp-tokens на каждый) + инструкция подключения, если пусто. Вызывай первым при ошибках доступа или если пользователь не знает, с чего начать.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "add_site",
    description: "Добавить/обновить сайт в конфиге (существующий alias перезаписывается — так ротируется токен). Валидирует живьём: GET /api/articles/list (сайт реализует контракт) и, если передан token, GET /api/account/mcp-tokens (токен жив). Невалидное НЕ сохраняется. Первый сайт становится дефолтным. yandexHost принимает и URL, и host_id Вебмастера (https:site.ru:443 — двоеточия не опечатка), нормализуется сам. hiddenTags — темы, скрытые на самом сайте (напр. VPN на zaytsv.ru из-за РКН): исключаются из перелинковки/аудитов.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "Короткое имя сайта, напр. zaytsv" },
        baseUrl: { type: "string", description: "https://site.ru (без хвостового /)" },
        token: { type: "string", description: "PAT вида zmcp_... с <baseUrl>/articles/api. Можно опустить — read-only тулы работают без него" },
        articlePath: { type: "string", description: "Публичный префикс статей, по умолчанию /articles" },
        yandexHost: { type: "string", description: "host_id Яндекс.Вебмастера или просто URL — для скилла seo-growth-loop" },
        metrikaCounter: { type: "number", description: "Номер счётчика Метрики (для скиллов)" },
        hiddenTags: { type: "array", items: { type: "string" }, description: "Теги/темы, скрытые на сайте (статьи отдаются API, но 404 для посетителей). Для zaytsv.ru: [\"vpn\",\"vless\"] — фронт прячет обе темы" },
        default: { type: "boolean", description: "Сделать сайт дефолтным" },
      },
      required: ["alias", "baseUrl"],
    },
  },
  {
    name: "list_articles",
    description: "Лёгкий список статей сайта (GET /api/articles/list — без content; поля: id, slug, title, excerpt, coverImage, tags, viewCount, authorName, createdAt; updatedAt там НЕТ). Фильтры на клиенте: tag (вхождение в теги, без регистра), query (подстрока заголовка). Скрытые на сайте статьи помечаются hidden:true. Пагинации на сервере нет — приходит всё; на большом сайте передай saveToFile.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string", description: "Алиас сайта (по умолчанию — дефолтный)" },
        tag: { type: "string" },
        query: { type: "string" },
        saveToFile: { type: "string", description: "Путь: полный JSON на диск, в чат — сводка" },
      },
    },
  },
  {
    name: "get_article",
    description: "Полная статья по slug (публичный GET /api/articles/by-slug/{slug}): title, content (Markdown), excerpt, coverImage, tags, viewCount, id (нужен для update/delete), даты (LocalDateTime без таймзоны). Для больших статей — saveToFile.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        slug: { type: "string" },
        saveToFile: { type: "string", description: "Путь: записать статью (JSON) на диск, в чат — сводка" },
      },
      required: ["slug"],
    },
  },
  {
    name: "publish_article",
    description: "Опубликовать НОВУЮ статью (POST /api/articles). Сначала гоняет validate_article: errors блокируют (обход skipValidation:true), warnings печатаются. content — Markdown; title можно не передавать, если content начинается с «# Заголовок» (сервер возьмёт и вырежет строку). ⚠️ Slug генерирует сервер (транслит + дата + счётчик коллизий) — узнаёшь его ТОЛЬКО из ответа; внутренние ссылки на новую статью ставь после публикации. Обложка = первая картинка в теле (![](url), <img> или голый URL с расширением) — иначе фолбэк-генератор сайта. IndexNow сервер пингует сам (fire-and-forget). Большой текст передавай через contentFile.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        content: { type: "string", description: "Markdown-тело" },
        contentFile: { type: "string", description: "Путь к .md вместо инлайн-content (поддерживается ~)" },
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" }, description: "До 6 тегов по 40 симв (сервер нормализует)" },
        skipValidation: { type: "boolean" },
      },
    },
  },
  {
    name: "update_article",
    description: "Обновить статью (resolve по slug через публичный /by-slug → PUT /api/articles/{id}). Это НЕ upsert: нет статьи → ошибка с подсказкой про publish_article. ⚠️ ГЛАВНАЯ ГОТЧА: PUT стирает excerpt/coverImage/authorName и пере-выводит их из НОВОГО content — если у статьи была обложка, а в новом теле нет первой картинки, обложка пропадёт; тул это ловит и блокирует (обход skipValidation:true). Slug при PUT стабилен. tags: не передал — сохранились старые; передал [] — стёр. 403 = статья не найдена ИЛИ принадлежит другому аккаунту (бэкенд не различает).",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        slug: { type: "string", description: "Slug статьи (или передай id)" },
        id: { type: "string" },
        content: { type: "string" },
        contentFile: { type: "string" },
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        skipValidation: { type: "boolean" },
      },
    },
  },
  {
    name: "delete_article",
    description: "⚠️ Удалить статью (DELETE /api/articles/{id}; resolve по slug). Требует confirm:true. 404 — нет статьи, 403 — чужая (админ-аккаунт может удалять чужие). После удаления IndexNow НЕ уведомляется — URL останется в индексе; при необходимости снять через Вебмастер.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        slug: { type: "string" },
        id: { type: "string" },
        confirm: { type: "boolean", description: "Обязательно true — операция необратима" },
      },
    },
  },
  {
    name: "upload_image",
    description: "Загрузить картинку статьи (POST /api/media/article-image, multipart): jpg/png/webp/gif/avif/svg, ≤10 МБ. Возвращает {url}. Вставь «![](url)» ПЕРВОЙ строкой тела — станет обложкой и переживёт будущие PUT (см. готчу update_article).",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        filePath: { type: "string", description: "Путь к локальному файлу картинки (поддерживается ~)" },
      },
      required: ["filePath"],
    },
  },
  {
    name: "validate_article",
    description: "Офлайн-линтер статьи БЕЗ сети: errors (пустой content; нет title и нет «# H1»; двойной H1) и warnings (title>60; первый абзац>160 — обрежется excerpt/description; нет «## FAQ» с ≥2 парами «### Вопрос» — не будет FAQPage-разметки; нет картинки-обложки в теле; голый URL без расширения — сервер не увидит обложку; <2 внутренних ссылок; заголовок без букв/цифр → slug no-title; тегов >6/длиннее 40). Возвращает и facts: слова, FAQ-пары, обложка, ссылки. Прогоняется автоматически внутри publish_article/update_article.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string", description: "Для articlePath при подсчёте внутренних ссылок (не обязателен)" },
        content: { type: "string" },
        contentFile: { type: "string" },
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "audit_orphans",
    description: "Статьи-сироты: на кого не ссылается ни одна «Читайте также» (тот же тематический скоринг, что на фронте: теги ×3 + слова заголовка ×1; count = размер блока на сайте, по умолчанию 3). Сирота = поисковик считает страницу неважной. К каждой сироте — до 2 статей-доноров, куда добавить входящую ссылку. Скрытые на сайте статьи (hiddenTags) исключены из графа. На большом сайте — saveToFile.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        count: { type: "number", description: "Число ссылок в блоке «Читайте также» на сайте (default 3) — влияет на граф" },
        saveToFile: { type: "string" },
      },
    },
  },
  {
    name: "audit_content",
    description: "Контент-аудит по ПОЛНЫМ телам (GET /api/articles/all — тяжёлый, на 400+ статьях мегабайты: всегда передавай saveToFile). По каждой статье: есть ли «## FAQ» (≥2 пар), длина < minWords, title>60, нет картинки-обложки в теле (уязвима к PUT-готче), <2 внутренних ссылок. В чат — сводка с приоритетами, полный список — в файл.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        minWords: { type: "number", description: "Порог «короткой» статьи (default 300)" },
        saveToFile: { type: "string" },
      },
    },
  },
  {
    name: "suggest_links",
    description: "Перелинковка для одной статьи: тематически близкие (score>0, теги ×3 + слова заголовка ×1) с готовыми markdown-сниппетами [title](<articlePath>/<slug>). Скоринг симметричен, поэтому список один: используй его и как ЦЕЛИ (на кого сослаться из этой статьи), и как ДОНОРОВ (в чьи тела добавить ссылку на эту статью через update_article).",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        slug: { type: "string" },
        topN: { type: "number", description: "Сколько вернуть (default 5)" },
        saveToFile: { type: "string" },
      },
      required: ["slug"],
    },
  },
  {
    name: "match_queries",
    description: "Мост «Вебмастер → контент-план»: сопоставить поисковые запросы со статьями сайта. Вход: queries — массив строк ИЛИ объектов {query, shows?, position?}; queriesFile — JSON-файл того же формата (пиши его сам из ответа yd_webmaster_search_queries_popular: query_text→query, TOTAL_SHOWS→shows, AVG_SHOW_POSITION→position; фильтруй позиции 8–30 ДО вызова). По каждому запросу: score против всех статей → вердикт boost (дожать существующую, best.slug) или new (написать новую). Сортировка по shows desc.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        queries: { type: "array", items: {}, description: "Строки или {query, shows?, position?}" },
        queriesFile: { type: "string", description: "Путь к JSON-файлу с тем же массивом" },
        saveToFile: { type: "string" },
      },
    },
  },
];

async function handleCall(params) {
  const a = (params && params.arguments) || {};
  switch (params && params.name) {
    case "setup": {
      const cfg = loadConfig();
      const aliases = Object.keys(cfg.sites);
      if (!aliases.length) return okResult(NO_AUTH_HELP);
      const lines = [];
      for (const alias of aliases) {
        const s = cfg.sites[alias];
        let auth;
        if (!s.token) auth = "без токена (read-only)";
        else {
          try { await api(s, "/api/account/mcp-tokens"); auth = "✅ токен жив"; }
          catch (e) { auth = e instanceof ApiError && e.status === 401 ? "❌ токен не принят (отозван?)" : `⚠️ probe не прошёл: ${(e.message || "").split("\n")[0]}`; }
        }
        lines.push(`• ${alias}${alias === cfg.defaultSite ? " (дефолт)" : ""}: ${s.baseUrl}${s.articlePath} — ${auth}` +
          (s.yandexHost ? ` | Вебмастер: ${s.yandexHost}` : " | Вебмастер не привязан (yandexHost)") +
          (s.hiddenTags.length ? ` | скрытые темы: ${s.hiddenTags.join(", ")}` : ""));
      }
      lines.push(`\nКонфиг: ${path.join(configDir(), "config.json")}. Правится тулом add_site (или руками).`);
      return okResult(lines.join("\n"));
    }

    case "add_site": {
      if (!a.alias || !a.baseUrl) throw new Error("Нужны alias и baseUrl.");
      const site = normalizeSite(a);
      // 1) сайт реализует контракт
      let listLen;
      try {
        const list = await api({ ...site, token: "" }, "/api/articles/list");
        listLen = Array.isArray(list) ? list.length : Array.isArray(list?.articles) ? list.articles.length : null;
        if (listLen === null) throw new Error("ответ не похож на список статей");
      } catch (e) {
        throw new Error(`Сайт не прошёл проверку контракта (GET /api/articles/list): ${(e.message || "").split("\n")[0]}\nНичего не сохранено.`);
      }
      // 2) токен жив (если передан)
      if (site.token) {
        try { await api(site, "/api/account/mcp-tokens"); }
        catch (e) {
          throw new Error(`Токен не прошёл проверку (GET /api/account/mcp-tokens): ${(e.message || "").split("\n")[0]}\nНичего не сохранено. Создай токен на ${tokensPage(site)}.`);
        }
      }
      if (a.alias === "default") throw new Error("Алиас «default» зарезервирован под env-seed (SEO_FACTORY_BASE_URL) — выбери другой, напр. имя сайта.");
      const cfg = loadConfig();
      const dupe = Object.entries(cfg.sites).find(([al, s]) => al !== a.alias && s.baseUrl === site.baseUrl);
      cfg.sites[a.alias] = site;
      if (a.default === true || !cfg.defaultSite || cfg.defaultSite === "default" || Object.keys(cfg.sites).length === 1) cfg.defaultSite = a.alias;
      const file = saveConfig(cfg);
      return okResult(`✅ Сайт «${a.alias}» сохранён (${file}). Статей на сайте: ${listLen}. ` +
        (site.token ? "Токен проверен живым вызовом." : `Токен не задан — read-only. Для публикации создай на ${tokensPage(site)}.`) +
        (dupe ? `\n⚠️ Тот же baseUrl уже есть под алиасом «${dupe[0]}» — возможно, дубль.` : "") +
        (cfg.defaultSite === a.alias ? "\nСайт назначен дефолтным." : ""));
    }

    case "list_articles": {
      const { site } = needSite(a.site);
      let list = await fetchList(site);
      const total = list.length;
      if (a.tag) list = list.filter((x) => Array.isArray(x.tags) && x.tags.some((t) => String(t || "").toLowerCase().includes(a.tag.toLowerCase())));
      if (a.query) list = list.filter((x) => (x.title || "").toLowerCase().includes(a.query.toLowerCase()));
      const items = list.map((x) => ({
        slug: x.slug, title: x.title, tags: x.tags, viewCount: x.viewCount,
        createdAt: x.createdAt, hidden: isHidden(x, site.hiddenTags) || undefined,
      }));
      const byTag = {};
      for (const x of items) for (const t of x.tags || []) if (t) byTag[t] = (byTag[t] || 0) + 1;
      const summary = { site: site.baseUrl, total, matched: items.length, hidden: items.filter((x) => x.hidden).length, byTag };
      if (a.saveToFile) {
        const abs = saveJson(a.saveToFile, { ...summary, articles: items });
        return okResult({ ...summary, savedTo: abs });
      }
      return okResult({ ...summary, articles: items });
    }

    case "get_article": {
      const { site } = needSite(a.site);
      const art = await resolveArticle(site, { slug: a.slug });
      const out = { ...art, publicUrl: publicUrl(site, art.slug) };
      if (a.saveToFile) {
        const abs = saveJson(a.saveToFile, out);
        return okResult({ savedTo: abs, id: art.id, slug: art.slug, title: art.title, words: stripMd(art.content || "").split(/\s+/).filter(Boolean).length, tags: art.tags });
      }
      return okResult(out);
    }

    case "publish_article": {
      const { site } = needSite(a.site);
      const content = readContent(a);
      const v = runValidation(a, site, content);
      const created = await api(site, "/api/articles", { method: "POST", body: { title: a.title, content, tags: a.tags } });
      return okResult({
        id: created.id, slug: created.slug, url: publicUrl(site, created.slug),
        indexNow: "поставлен в очередь бэкендом (fire-and-forget)",
        warnings: v.warnings, facts: v.facts,
        hint: "Slug финальный — теперь можно ставить внутренние ссылки на эту статью (suggest_links покажет доноров).",
      });
    }

    case "update_article": {
      const { site } = needSite(a.site);
      const content = readContent(a);
      const old = await resolveArticle(site, a, " Для новой статьи используй publish_article (авто-создание запрещено: POST сгенерирует ДРУГОЙ slug и получится дубль).");
      const v = runValidation(a, site, content);
      if (old.coverImage && !firstImageUrl(content) && a.skipValidation !== true) {
        throw new Error(`У статьи есть обложка (${old.coverImage}), а в новом content нет первой картинки — PUT сотрёт coverImage (сервер пере-выводит его из тела). ` +
          `Добавь «![](${old.coverImage})» первой строкой или обойди через skipValidation:true, если обложка больше не нужна.`);
      }
      let updated;
      try {
        updated = await api(site, `/api/articles/${encodeURIComponent(old.id)}`, { method: "PUT", body: { title: a.title, content, tags: a.tags } });
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) {
          throw new Error(`HTTP 403 — статья не найдена ИЛИ принадлежит другому аккаунту (бэкенд отдаёт 403 на оба случая). Проверь, что токен от владельца статьи «${old.slug}».`);
        }
        throw e;
      }
      return okResult({
        id: updated.id, slug: updated.slug, url: publicUrl(site, updated.slug),
        indexNow: "поставлен в очередь бэкендом", warnings: v.warnings, facts: v.facts,
      });
    }

    case "delete_article": {
      if (a.confirm !== true) throw new Error("Удаление необратимо — вызови ещё раз с confirm:true.");
      const { site } = needSite(a.site);
      const old = await resolveArticle(site, a);
      let res;
      try {
        res = await api(site, `/api/articles/${encodeURIComponent(old.id)}`, { method: "DELETE" });
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) throw new Error("HTTP 403 — статья принадлежит другому аккаунту (удалять чужие может только админ).");
        if (e instanceof ApiError && e.status === 404) throw new Error("HTTP 404 — статья уже удалена.");
        throw e;
      }
      return okResult({ ...res, note: "⚠️ IndexNow об удалении НЕ уведомлён — URL останется в индексе; при необходимости сними страницу через Яндекс.Вебмастер." });
    }

    case "upload_image": {
      const { site } = needSite(a.site);
      if (!site.token) throw new Error(`Загрузка требует токен. Создай на ${tokensPage(site)} и пришли мне — вызову add_site.`);
      const saved = await uploadImage(site, a.filePath);
      return okResult({ ...saved, hint: "Вставь «![](" + (saved?.url || "url") + ")» ПЕРВОЙ строкой тела — станет обложкой и переживёт PUT." });
    }

    case "validate_article": {
      let articlePath = "/articles", baseUrl;
      try {
        const r = a.site ? needSite(a.site) : resolveSite(loadConfig());
        if (r.site) { articlePath = r.site.articlePath; baseUrl = r.site.baseUrl; }
      } catch { /* офлайн-режим без конфига — дефолтный articlePath */ }
      const content = readContent(a);
      return okResult(validateArticle({ content, title: a.title, articlePath, baseUrl, tags: a.tags }));
    }

    case "audit_orphans": {
      const { site } = needSite(a.site);
      const all = await fetchList(site);
      const arts = visible(all, site).map((x) => ({ slug: x.slug, title: x.title || "", tags: Array.isArray(x.tags) ? x.tags : undefined }));
      const orphans = findOrphans(arts, a.count || 3);
      const summary = {
        site: site.baseUrl, total: all.length, hiddenExcluded: all.length - arts.length,
        orphans: orphans.length,
        note: "Сирота = 0 входящих ссылок из «Читайте также». Добавь ссылку на неё в тело статей-доноров (update_article; помни про обложку).",
      };
      if (a.saveToFile) {
        const abs = saveJson(a.saveToFile, { ...summary, items: orphans });
        return okResult({ ...summary, savedTo: abs, top10: orphans.slice(0, 10) });
      }
      return okResult({ ...summary, items: orphans });
    }

    case "audit_content": {
      const { site } = needSite(a.site);
      const raw = await api(site, "/api/articles/all", { timeoutMs: 120000 });
      const list = (Array.isArray(raw) ? raw : raw?.articles || []).filter((x) => x?.slug && !isHidden(x, site.hiddenTags));
      const minWords = a.minWords || 300;
      const items = list.map((x) => {
        const v = validateArticle({ content: x.content || "", title: x.title, articlePath: site.articlePath, baseUrl: site.baseUrl });
        return {
          slug: x.slug, title: x.title, words: v.facts.words,
          issues: [
            v.facts.faqPairs < 2 && "no-faq",
            v.facts.words < minWords && "short",
            (x.title || "").length > 60 && "long-title",
            !v.facts.cover && "no-cover-in-body",
            v.facts.internalLinks < 2 && "few-internal-links",
          ].filter(Boolean),
        };
      }).filter((x) => x.issues.length);
      const counts = {};
      for (const it of items) for (const i of it.issues) counts[i] = (counts[i] || 0) + 1;
      const summary = {
        site: site.baseUrl, checked: list.length, withIssues: items.length, issueCounts: counts,
        priority: "few-internal-links/no-faq — самый дешёвый прирост; no-cover-in-body — статьи, у которых PUT снесёт обложку; short — кандидаты на дожим.",
      };
      if (a.saveToFile) {
        const abs = saveJson(a.saveToFile, { ...summary, items });
        return okResult({ ...summary, savedTo: abs });
      }
      return okResult({ ...summary, items: items.slice(0, 25), truncated: items.length > 25 ? `показаны 25 из ${items.length} — передай saveToFile` : undefined });
    }

    case "suggest_links": {
      const { site } = needSite(a.site);
      const all = visible(await fetchList(site), site);
      const current = all.find((x) => x.slug === a.slug);
      if (!current) throw new Error(`Статья «${a.slug}» не найдена в /list (или скрыта hiddenTags).`);
      const topN = a.topN || 5;
      const related = all
        .filter((x) => x.slug !== a.slug)
        .map((x) => ({ slug: x.slug, title: x.title, score: similarityScore(current, x) }))
        .filter((x) => x.score > 0)
        .sort((x, y) => y.score - x.score)
        .slice(0, topN)
        .map((x) => ({ ...x, snippet: `[${x.title}](${site.articlePath}/${encodeURIComponent(x.slug)})` }));
      const out = {
        article: { slug: a.slug, title: current.title },
        related,
        note: "Скоринг симметричен: эти же статьи — и цели для ссылок ИЗ текущей, и доноры для ссылок НА текущую (правь их тела через update_article; сниппет для доноров: " + `[${current.title}](${site.articlePath}/${encodeURIComponent(a.slug)})` + ").",
      };
      if (a.saveToFile) return okResult({ savedTo: saveJson(a.saveToFile, out), count: related.length });
      return okResult(out);
    }

    case "match_queries": {
      const { site } = needSite(a.site);
      let queries = a.queries;
      if (a.queriesFile) {
        const abs = resolveHome(a.queriesFile);
        try { queries = JSON.parse(fs.readFileSync(abs, "utf8")); } catch (e) { throw new Error(`queriesFile не читается как JSON: ${abs}. ${e.message}`); }
      }
      if (!Array.isArray(queries) || !queries.length) throw new Error("Передай queries (массив строк или {query, shows?, position?}) или queriesFile.");
      const norm = queries
        .filter((q) => q != null)
        .map((q) => typeof q === "string" ? { query: q } : { query: q.query || q.query_text || "", shows: q.shows ?? null, position: q.position ?? null })
        .filter((q) => q.query);
      const arts = visible(await fetchList(site), site).map((x) => ({ slug: x.slug, title: x.title || "", tags: Array.isArray(x.tags) ? x.tags : undefined }));
      const BOOST_THRESHOLD = 3; // уровень совпадения по тегу
      const items = norm.map((q) => {
        const scored = arts
          .map((x) => ({ slug: x.slug, title: x.title, score: similarityScore({ title: q.query }, x) }))
          .sort((x, y) => y.score - x.score);
        const best = scored[0] || null;
        return {
          query: q.query, shows: q.shows, position: q.position,
          verdict: best && best.score >= BOOST_THRESHOLD ? "boost" : "new",
          best: best && best.score > 0 ? { slug: best.slug, title: best.title, score: best.score } : null,
          candidates: scored.slice(0, 3).filter((x) => x.score > 0),
        };
      }).sort((x, y) => (y.shows || 0) - (x.shows || 0));
      const summary = {
        site: site.baseUrl, queries: items.length,
        boost: items.filter((x) => x.verdict === "boost").length,
        new: items.filter((x) => x.verdict === "new").length,
        note: "boost = есть близкая статья, дожми её (обнови контент под запрос, добавь FAQ-пару, поставь внутренние ссылки, отправь на переобход); new = писать новую через скилл seo-content-factory.",
      };
      if (a.saveToFile) {
        const abs = saveJson(a.saveToFile, { ...summary, items });
        return okResult({ ...summary, savedTo: abs, top10: items.slice(0, 10) });
      }
      return okResult({ ...summary, items });
    }

    default:
      throw new Error(`Неизвестный инструмент: ${params && params.name}`);
  }
}

// ---- JSON-RPC stdio (MCP) ----
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  line = line.trim();
  if (!line) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (!req || typeof req !== "object") return; // "null"/скаляр в stdin не должен ронять сервер
  const { id, method, params } = req;
  const reply = (msg) => { if (id !== undefined && id !== null) send(msg); };
  try {
    if (method === "initialize") {
      reply({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "seo-factory-mcp", version: VERSION } } });
    } else if (method === "tools/list") {
      reply({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      let result;
      try { result = await handleCall(params); } catch (e) { result = errResult(e); }
      reply({ jsonrpc: "2.0", id, result });
    } else if (method === "ping") {
      reply({ jsonrpc: "2.0", id, result: {} });
    } else if (id !== undefined && id !== null) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (e) {
    if (id !== undefined && id !== null) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e?.message || e) } });
  }
});

{
  const cfg = loadConfig();
  const n = Object.keys(cfg.sites).length;
  process.stderr.write(`[seo-factory-mcp] MCP ${VERSION}. Конфиг: ${path.join(configDir(), "config.json")}. ` +
    `Сайтов: ${n}${n ? `, дефолт: ${cfg.defaultSite}` : " (вызови setup)"}.` +
    `${cleanEnv(process.env.SEO_FACTORY_BASE_URL) ? " env-seed: " + cleanEnv(process.env.SEO_FACTORY_BASE_URL) : ""}\n`);
}
