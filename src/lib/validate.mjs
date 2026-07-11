// Офлайн-линтер статьи перед публикацией. errors — блокируют publish_article,
// warnings — печатаются. Правила зеркалят поведение бэкенда (см. site-contract.md):
// title из «# H1», детект обложки MarkdownUtil.firstImageUrl, excerpt ≤160.
// Slug НЕ предсказываем: сервер добавляет дату создания и счётчик коллизий —
// финальный slug известен только из ответа POST.

import { extractFaq, stripMd } from "./faq.mjs";

const IMG_EXT_RE = /\.(jpe?g|png|gif|webp|avif|svg)(\?\S*)?$/i;

// Зеркало MarkdownUtil.firstImageUrl: порядок поиска ![]() → <img> → голый URL с расширением.
export const firstImageUrl = (content) => {
  const s = String(content || "");
  const md = /!\[[^\]]*\]\(\s*(\S+?)(?:\s+"[^"]*")?\s*\)/.exec(s);
  if (md) return md[1];
  const img = /<img[^>]+src=["']([^"']+)["']/i.exec(s);
  if (img) return img[1];
  // Как на сервере: image-URL ищется где угодно (в т.ч. внутри [ссылки](…)) и
  // lazy-обрезается до расширения — хвостовая пунктуация/путь после не мешают.
  const bare = /(https?:\/\/\S+?\.(?:jpe?g|png|gif|webp|avif|svg))/i.exec(s);
  return bare ? bare[1] : null;
};

const countWords = (plain) => (plain ? plain.split(/\s+/).filter(Boolean).length : 0);

/**
 * @param {object} p
 * @param {string} p.content — Markdown-тело
 * @param {string} [p.title] — явный заголовок (опционален при ведущем «# H1»)
 * @param {string} [p.articlePath="/articles"] — публичный префикс для подсчёта внутренних ссылок
 * @param {string} [p.baseUrl] — абсолютные ссылки на свой сайт тоже считаются внутренними
 * @param {string[]} [p.tags]
 * @returns {{errors: string[], warnings: string[], facts: object}}
 */
export function validateArticle({ content, title, articlePath = "/articles", baseUrl, tags } = {}) {
  const errors = [];
  const warnings = [];
  const body = String(content || "");
  const trimmed = body.trim();

  if (!trimmed) {
    return {
      errors: ["content пуст — статья не может быть опубликована."],
      warnings,
      facts: { title: (title || "").trim(), words: 0, faqPairs: 0, cover: null, internalLinks: 0 },
    };
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0].trim();
  const h1 = /^#\s+(.+)$/.exec(firstLine);
  const explicitTitle = (title || "").trim();

  if (!explicitTitle && !h1) {
    errors.push("Нет заголовка: передай title ЛИБО начни content со строки «# Заголовок» (сервер возьмёт её и вырежет из тела).");
  }
  if (explicitTitle && h1) {
    errors.push("Двойной заголовок: передан явный title И content начинается с «# …» — строка H1 останется в теле, на странице будет два заголовка. Убери одно из двух.");
  }

  const effectiveTitle = explicitTitle || (h1 ? h1[1].trim() : "");
  const bodyWithoutH1 = h1 && !explicitTitle ? trimmed.split(/\r?\n/).slice(1).join("\n") : trimmed;

  if (effectiveTitle.length > 60) {
    warnings.push(`Title ${effectiveTitle.length} символов (>60) — в выдаче будет обрезан.`);
  }
  if (effectiveTitle && !/[a-zа-яё0-9]/i.test(effectiveTitle)) {
    warnings.push("В заголовке нет букв/цифр — slug получится «no-title-<дата>».");
  }

  // Excerpt = plain-выжимка первых ~160 симв. Ловим обрезание на полуслове:
  // предупреждаем, если первый абзац длиннее 160 (description оборвётся).
  const firstPara = bodyWithoutH1.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).find((p) => p && !/^#{1,6}\s/.test(p) && !/^!\[/.test(p)) || "";
  const firstParaPlain = stripMd(firstPara);
  if (firstParaPlain.length > 160) {
    warnings.push(`Первый абзац ${firstParaPlain.length} символов — meta description (excerpt) обрежется на 160-м. Начни с ёмкого абзаца ≤160.`);
  }

  const faq = extractFaq(bodyWithoutH1);
  if (faq.length < 2) {
    warnings.push(faq.length === 0
      ? "Нет секции «## FAQ» — страница не получит FAQPage-разметку (вопросные запросы). Добавь «## FAQ» с ≥2 парами «### Вопрос?» → ответ."
      : "В «## FAQ» только одна пара — для FAQPage-разметки нужно ≥2.");
  }

  const cover = firstImageUrl(bodyWithoutH1);
  if (!cover) {
    warnings.push("В теле нет картинки-обложки — сайт сгенерирует фолбэк-обложку, но статья уязвима: любой будущий PUT стирает coverImage и пере-выводит его из тела. Надёжно: ![](url) первой строкой (upload_image даст url).");
    const bareUrl = /(?:^|\n)\s*(https?:\/\/\S+)\s*(?:\n|$)/.exec(bodyWithoutH1);
    if (bareUrl && !IMG_EXT_RE.test(bareUrl[1])) {
      warnings.push(`Голый URL без расширения картинки (${bareUrl[1].slice(0, 60)}…) сервер обложкой НЕ считает — оформи как ![](url).`);
    }
  } else if (!IMG_EXT_RE.test(cover) && !/^https?:\/\//.test(cover)) {
    warnings.push(`Обложка «${cover.slice(0, 60)}» — относительный путь; убедись, что URL доступен извне (og:image).`);
  }

  // Внутренние = относительные (](/articles/…) или абсолютные НА СВОЙ baseUrl;
  // чужие домены с /articles/ в пути внутренними не считаются.
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefix = baseUrl ? `(?:${esc(String(baseUrl).replace(/\/+$/, ""))})?` : "";
  const linkRe = new RegExp(`\\]\\(${prefix}${esc(articlePath)}/[^)\\s]+\\)`, "g");
  const internalLinks = (bodyWithoutH1.match(linkRe) || []).length;
  if (internalLinks < 2) {
    warnings.push(`Внутренних ссылок на ${articlePath}/… — ${internalLinks} (<2). Перелинковка — самый дешёвый SEO-сигнал; возьми цели из suggest_links. (На новом сайте с 0 статей — это нормально.)`);
  }

  if (Array.isArray(tags)) {
    if (tags.length > 6) warnings.push(`Тегов ${tags.length} (>6) — сервер оставит только 6.`);
    const long = tags.filter((t) => String(t).length > 40);
    if (long.length) warnings.push(`Теги длиннее 40 символов будут обрезаны: ${long.map((t) => `«${String(t).slice(0, 20)}…»`).join(", ")}.`);
  }

  const words = countWords(stripMd(bodyWithoutH1));

  return {
    errors,
    warnings,
    facts: { title: effectiveTitle, words, faqPairs: faq.length, cover, internalLinks },
  };
}
