// Тематический скоринг статей — ЗЕРКАЛО zaytsvFrontend/src/lib/relatedArticles.ts
// и src/utils/articleTags.ts (источник правды — фронт; веса и стоп-лист держать в синхроне).
// Общие теги ×3 + общие слова заголовка ×1; «Разное» (нет совпавших правил) — не сигнал.

const STOPWORDS = new Set([
  "и", "в", "во", "на", "с", "со", "по", "для", "как", "что", "это", "этот",
  "эта", "эти", "или", "же", "бы", "из", "от", "до", "за", "под", "над", "при",
  "об", "не", "ни", "да", "ли", "то", "так", "вы", "ты", "мы", "он", "она",
  "они", "его", "её", "их", "все", "всё", "чем", "кто", "где", "когда", "чтобы",
  "если", "есть", "был", "была", "было", "быть", "your", "the", "and", "for",
  "with", "how", "what", "why", "you", "this", "that", "are", "was", "from",
]);

// Правила вывода тегов из заголовка (зеркало articleTags.ts, теги в нижнем регистре).
// Для чужого сайта явные теги статей всё равно приоритетны — правила лишь фолбэк.
const RULES = [
  ["chatgpt", /chatgpt|(?:^|[^a-z])gpt|gemini|claude(?!\s*code)/i],
  ["нейросети и ии", /нейросет|нейронн|искусственн|генеративн|промпт|midjourney|(?:^|[^а-яё])ии(?:[^а-яё]|$)/i],
  ["mcp и агенты", /(?:^|[^a-z])mcp|ии-агент|claude\s*code|cursor/i],
  ["ии-обзвон", /обзвон|голосов|callbot|колл-центр/i],
  ["telegram-боты", /телеграм|telegram|конструктор\s*бот|воронк|рассылк|чат-?бот|(?:^|[^а-яё])бот/i],
  ["vpn", /(?:^|[^a-z])vpn|vless/i],
  ["автопостинг", /автопост|кросспостинг|контент-план/i],
  ["разработка", /разработк|под\s*ключ|amocrm|интеграц/i],
  ["безопасность", /безопасн|приватн|гигиен|кибербул/i],
  ["бизнес", /бизнес|маркетинг|продаж|предприним|конверси/i],
];

const TAG_WEIGHT = 3;
const TITLE_WEIGHT = 1;

export const tokenize = (text) => {
  const out = new Set();
  for (const raw of String(text || "").toLowerCase().split(/[^a-zа-яё0-9]+/i)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    out.add(raw);
  }
  return out;
};

export const deriveTags = (title, max = 2) => {
  const text = String(title || "");
  const tags = [];
  for (const [tag, re] of RULES) {
    if (re.test(text)) {
      tags.push(tag);
      if (tags.length >= max) break;
    }
  }
  return tags; // без фолбэка — «Разное» не тематический сигнал
};

export const effectiveTags = (item) => {
  const explicit = Array.isArray(item.tags) ? item.tags.filter(Boolean) : [];
  const tags = explicit.length ? explicit : deriveTags(item.title);
  return tags.map((t) => String(t).toLowerCase()).filter((t) => t !== "разное");
};

export const similarityScore = (a, b) => {
  const aTags = new Set(effectiveTags(a));
  let score = 0;
  for (const t of effectiveTags(b)) if (aTags.has(t)) score += TAG_WEIGHT;
  const aTok = tokenize(a.title);
  for (const t of tokenize(b.title)) if (aTok.has(t)) score += TITLE_WEIGHT;
  return score;
};

// Как фронтовый виджет: сортировка по score, при нехватке связанных добор по
// исходному порядку — блок всегда заполнен (граф сирот обязан это учитывать).
export const pickRelated = (current, candidates, count = 3) =>
  candidates
    .filter((c) => c.slug && c.slug !== current.slug)
    .map((c, i) => ({ c, i, score: similarityScore(current, c) }))
    .sort((x, y) => y.score - x.score || x.i - y.i)
    .slice(0, count)
    .map((s) => s.c);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Скрытые на сайте статьи (напр. VPN на zaytsv.ru из-за РКН): API их отдаёт, фронт 404-ит.
// Матчим по явным тегам И по тексту заголовка/описания (обобщение isVpnArticle фронта).
export const isHidden = (article, hiddenTags) => {
  if (!Array.isArray(hiddenTags) || !hiddenTags.length) return false;
  const text = `${article.title || ""} ${article.excerpt || ""}`;
  return hiddenTags.some((h) => {
    const low = String(h).toLowerCase();
    if (Array.isArray(article.tags) && article.tags.some((t) => String(t).toLowerCase().includes(low))) return true;
    // граница [^a-z] — как у фронтового VPN_RE (кириллица перед словом = граница)
    return new RegExp(`(?:^|[^a-z])${escapeRe(low)}`, "i").test(text);
  });
};

/**
 * Граф «Читайте также»: кто на кого ссылается при данном count (= N виджета фронта).
 * Возвращает сирот (0 входящих) с донорами — статьями, которым сирота тематически ближе всего.
 */
export const findOrphans = (articles, count = 3) => {
  const inbound = new Map(articles.map((a) => [a.slug, 0]));
  for (const a of articles) {
    for (const t of pickRelated(a, articles, count)) {
      inbound.set(t.slug, (inbound.get(t.slug) || 0) + 1);
    }
  }
  return articles
    .filter((a) => (inbound.get(a.slug) || 0) === 0)
    .map((o) => ({
      slug: o.slug,
      title: o.title,
      suggestedHosts: articles
        .filter((h) => h.slug !== o.slug)
        .map((h) => ({ slug: h.slug, title: h.title, score: similarityScore(h, o) }))
        .filter((h) => h.score > 0)
        .sort((x, y) => y.score - x.score)
        .slice(0, 2),
    }));
};
