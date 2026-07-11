// Юниты чистых функций. Эталонные примеры скоринга/FAQ совпадают с тестами
// zaytsvFrontend (Layer 1) — дрейф зеркала ловится здесь.
// ВАЖНО: SEO_FACTORY_CONFIG_DIR уводится в temp ДО импорта config.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seo-factory-test-"));
process.env.SEO_FACTORY_CONFIG_DIR = tmp;
delete process.env.SEO_FACTORY_BASE_URL;
delete process.env.SEO_FACTORY_TOKEN;

const { tokenize, deriveTags, similarityScore, pickRelated, findOrphans, isHidden } = await import("../src/lib/scoring.mjs");
const { extractFaq } = await import("../src/lib/faq.mjs");
const { validateArticle, firstImageUrl } = await import("../src/lib/validate.mjs");
const config = await import("../src/lib/config.mjs");

// ── scoring ──────────────────────────────────────────────────────────────────
test("tokenize: нижний регистр, без коротких и стоп-слов", () => {
  const t = tokenize("Как выбрать VPN для бизнеса и не пожалеть");
  assert.ok(t.has("выбрать") && t.has("vpn") && t.has("бизнеса"));
  assert.ok(!t.has("и") && !t.has("не"));
});

test("deriveTags: телеграм-бот → тег, «Разное» не возвращается", () => {
  assert.deepEqual(deriveTags("Конструктор Telegram-ботов: как выбрать"), ["telegram-боты"]);
  assert.deepEqual(deriveTags("Рецепт борща на зиму"), []);
});

test("similarityScore: общий тег=3, слово заголовка=1, несвязанные=0", () => {
  const a = { title: "Salebot или Zaytsv: что выбрать", tags: ["Telegram-боты"] };
  const b = { title: "Все функции бот-конструктора", tags: ["Telegram-боты"] };
  const c = { title: "Рецепт борща на зиму", tags: [] };
  assert.ok(similarityScore(a, b) >= 3);
  assert.equal(similarityScore(a, c), 0);
  const d = { title: "ИП или самозанятость: что выбрать", tags: [] };
  assert.ok(similarityScore(a, d) >= 1); // «выбрать»
});

test("pickRelated: тематические раньше, борщ последним, блок добит до count", () => {
  const cur = { slug: "x", title: "Telegram-бот для продаж", tags: ["Telegram-боты"] };
  const cands = [
    { slug: "борщ", title: "Рецепт борща", tags: [] },
    { slug: "бот2", title: "Воронка в Telegram-боте", tags: ["Telegram-боты"] },
    { slug: "бот3", title: "Рассылки в Telegram", tags: ["Telegram-боты"] },
  ];
  const picked = pickRelated(cur, cands, 3);
  assert.equal(picked.length, 3);
  assert.equal(picked[2].slug, "борщ");
});

test("findOrphans: изолированная статья — сирота с донорами score>0", () => {
  const arts = [
    { slug: "a", title: "Telegram-боты для бизнеса", tags: ["Telegram-боты"] },
    { slug: "b", title: "Воронки в Telegram-ботах", tags: ["Telegram-боты"] },
    { slug: "c", title: "Рассылки в Telegram-ботах", tags: ["Telegram-боты"] },
    { slug: "d", title: "Рецепт борща классический", tags: [] },
  ];
  // при count=1 каждый бот ссылается на одного из ботов; на борщ не ссылается никто
  const orphans = findOrphans(arts, 1);
  assert.ok(orphans.some((o) => o.slug === "d"));
  const d = orphans.find((o) => o.slug === "d");
  assert.equal(d.suggestedHosts.length, 0); // тема-одиночка
});

test("isHidden: по явному тегу и по слову в заголовке; граница как у фронта", () => {
  assert.ok(isHidden({ title: "х", tags: ["VPN"] }, ["VPN"]));
  assert.ok(isHidden({ title: "Как настроить VPN на телефоне" }, ["vpn"]));
  assert.ok(!isHidden({ title: "Telegram-боты" }, ["vpn"]));
  assert.ok(!isHidden({ title: "Как настроить VPN" }, []));
  assert.ok(isHidden({ title: "НастроитьVPN за минуту" }, ["vpn"])); // кириллица перед словом = граница (как VPN_RE фронта)
  assert.ok(!isHidden({ title: "SuperVPN обзор" }, ["vpn"])); // латинская буква перед — не граница
  assert.ok(isHidden({ title: "Протокол VLESS: обзор" }, ["vpn", "vless"]));
});

// ── faq ──────────────────────────────────────────────────────────────────────
test("extractFaq: две пары, markdown вычищен, конец секции по заголовку уровня", () => {
  const md = `# Статья
Текст.
## FAQ
### Сколько это стоит?
**Бесплатно** для [всех](https://x.y).
### Как начать?
Просто \`начни\`.
## Другая секция
Не FAQ.`;
  const faq = extractFaq(md);
  assert.equal(faq.length, 2);
  assert.equal(faq[0].answer, "Бесплатно для всех.");
  assert.equal(faq[1].answer, "Просто начни.");
});

test("extractFaq: нет секции → []", () => {
  assert.deepEqual(extractFaq("# Просто статья\nБез FAQ."), []);
});

// ── validate ─────────────────────────────────────────────────────────────────
test("firstImageUrl: ![]() → <img> → голый URL с расширением; CDN без расширения не детектится", () => {
  assert.equal(firstImageUrl("текст ![alt](https://a.b/c.png) хвост"), "https://a.b/c.png");
  assert.equal(firstImageUrl('<img src="https://a.b/c.webp">'), "https://a.b/c.webp");
  assert.equal(firstImageUrl("вот https://a.b/c.jpg и всё"), "https://a.b/c.jpg");
  assert.equal(firstImageUrl("вот https://cdn.x/img?id=abc и всё"), null);
  // как сервер: URL внутри обычной ссылки и с хвостом после расширения тоже детектится
  assert.equal(firstImageUrl("см [картинку](https://a.b/pic.png)"), "https://a.b/pic.png");
  assert.equal(firstImageUrl("фото https://a.b/pic.png, дальше текст"), "https://a.b/pic.png");
});

test("validate: чужие домены не считаются внутренними ссылками, свой baseUrl — считается", () => {
  const content = "# T\n[чужая](https://habr.com/articles/123) [вложенный](https://x.y/foo/articles/bar)";
  assert.equal(validateArticle({ content }).facts.internalLinks, 0);
  const own = "# T\n[отн](/articles/a) [абс](https://my.site/articles/b) [чужая](https://habr.com/articles/c)";
  assert.equal(validateArticle({ content: own, baseUrl: "https://my.site" }).facts.internalLinks, 2);
});

test("validate: пустой content — facts с нулями (аудит видит пустышку)", () => {
  const v = validateArticle({ content: "" });
  assert.equal(v.errors.length, 1);
  assert.equal(v.facts.words, 0);
  assert.equal(v.facts.faqPairs, 0);
  assert.equal(v.facts.internalLinks, 0);
});

const FULL_OK = `![обложка](https://a.b/c.png)
Ёмкий первый абзац про телеграм-ботов короче ста шестидесяти символов.

Смотри также [статью](/articles/one) и [ещё](/articles/two).

## FAQ
### Вопрос один?
Ответ один.
### Вопрос два?
Ответ два.`;

test("validate: валидная статья с H1-титулом — без ошибок и предупреждений", () => {
  const v = validateArticle({ content: "# Заголовок\n" + FULL_OK });
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings, []);
  assert.equal(v.facts.faqPairs, 2);
  assert.equal(v.facts.internalLinks, 2);
  assert.equal(v.facts.cover, "https://a.b/c.png");
});

test("validate errors: пустой content; нет заголовка; двойной H1", () => {
  assert.equal(validateArticle({ content: "  " }).errors.length, 1);
  assert.ok(validateArticle({ content: "просто текст" }).errors[0].includes("Нет заголовка"));
  assert.ok(validateArticle({ content: "# H1\nтекст", title: "Явный" }).errors[0].includes("Двойной"));
});

test("validate warnings: title>60, нет FAQ, нет обложки, мало ссылок, длинный первый абзац", () => {
  const v = validateArticle({ content: "# " + "О".repeat(65) + "\n" + "Очень длинный первый абзац. ".repeat(10) });
  const all = v.warnings.join(" | ");
  assert.ok(all.includes(">60"));
  assert.ok(all.includes("FAQ"));
  assert.ok(all.includes("обложк"));
  assert.ok(all.includes("Внутренних ссылок"));
  assert.ok(all.includes("160"));
});

test("validate: articlePath учитывается в подсчёте ссылок", () => {
  const v = validateArticle({ content: "# T\n[a](/blog/one) [b](/blog/two)", articlePath: "/blog" });
  assert.equal(v.facts.internalLinks, 2);
});

test("validate: тегов >6 и длинные — предупреждения", () => {
  const v = validateArticle({ content: "# T\nтекст", tags: ["1", "2", "3", "4", "5", "6", "7", "О".repeat(45)] });
  assert.ok(v.warnings.some((w) => w.includes(">6")));
  assert.ok(v.warnings.some((w) => w.includes("40")));
});

// ── config ───────────────────────────────────────────────────────────────────
test("config: cleanEnv отбрасывает ${-шаблоны Claude Code", () => {
  assert.equal(config.cleanEnv("${SEO_FACTORY_TOKEN}"), "");
  assert.equal(config.cleanEnv("  zmcp_abc  "), "zmcp_abc");
});

test("config: normalizeYandexHost — URL и host_id", () => {
  assert.equal(config.normalizeYandexHost("https://zaytsv.ru"), "https:zaytsv.ru:443");
  assert.equal(config.normalizeYandexHost("https:zaytsv.ru:443"), "https:zaytsv.ru:443");
  assert.equal(config.normalizeYandexHost("http://x.y"), "http:x.y:80");
  assert.equal(config.normalizeYandexHost("zaytsv.ru"), "https:zaytsv.ru:443");
});

test("config: env-seed живёт в памяти, add_site-подобный save его не персистит", () => {
  process.env.SEO_FACTORY_BASE_URL = "https://seed.example";
  let cfg = config.loadConfig();
  assert.equal(cfg.sites.default.baseUrl, "https://seed.example");
  assert.equal(cfg.defaultSite, "default");
  // сохраняем реальный сайт — default при add_site удаляется (логика тула), здесь просто save
  delete cfg.sites.default;
  cfg.sites.real = config.normalizeSite({ baseUrl: "https://real.example/", token: "zmcp_x" });
  cfg.defaultSite = "real";
  config.saveConfig(cfg);
  const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8"));
  assert.ok(!onDisk.sites.default);
  assert.equal(onDisk.sites.real.baseUrl, "https://real.example"); // хвостовой / срезан
  // env-seed больше не добавляется: alias default свободен, но файл содержит real → default остаётся real
  cfg = config.loadConfig();
  assert.equal(cfg.defaultSite, "real");
  assert.equal(cfg.sites.default.baseUrl, "https://seed.example"); // seed всё ещё виден в памяти
  delete process.env.SEO_FACTORY_BASE_URL;
});

test("config: resolveSite — no-sites / unknown(+tried) / дефолт", () => {
  assert.equal(config.resolveSite({ defaultSite: null, sites: {} }).error, "no-sites");
  const cfg = { defaultSite: "a", sites: { a: { baseUrl: "x" } } };
  assert.equal(config.resolveSite(cfg).alias, "a");
  const u = config.resolveSite(cfg, "b");
  assert.equal(u.error, "unknown");
  assert.equal(u.tried, "b");
  // битый defaultSite: tried = резолвнутый ключ, не undefined
  assert.equal(config.resolveSite({ defaultSite: "ghost", sites: { a: { baseUrl: "x" } } }).tried, "ghost");
});

test("config: saveConfig не персистит env-seed сайт «default»", () => {
  const cfg = { defaultSite: "real", sites: {
    default: config.normalizeSite({ baseUrl: "https://seed.example", token: "zmcp_seed" }),
    real: config.normalizeSite({ baseUrl: "https://real.example" }),
  } };
  config.saveConfig(cfg);
  const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8"));
  assert.ok(!onDisk.sites.default, "env-seed утёк на диск");
  assert.ok(onDisk.sites.real);
});
