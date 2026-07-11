// Пары «вопрос/ответ» из секции FAQ markdown-тела — ЗЕРКАЛО
// zaytsvFrontend/src/lib/articleFaq.ts (источник правды — фронт).
// Конвенция контента: секция «## FAQ», вопросы — «### Вопрос?», ответ — текст до
// следующего заголовка. ≥2 пар → фронт выводит FAQPage JSON-LD.

const FAQ_HEADING = /^(faq|часто\s+задава|вопрос|q\s*&\s*a|q&a)\b/i;
const HEADING = /^(#{1,6})\s+(.+?)\s*$/;

export const stripMd = (s) =>
  String(s)
    .replace(/`{1,3}([^`]*)`{1,3}/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();

export const extractFaq = (content) => {
  if (!content) return [];
  const lines = String(content).split(/\r?\n/);

  let start = -1;
  let sectionLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = HEADING.exec(lines[i]);
    if (m && FAQ_HEADING.test(m[2].trim())) {
      start = i + 1;
      sectionLevel = m[1].length;
      break;
    }
  }
  if (start === -1) return [];

  const items = [];
  let question = null;
  let buf = [];
  const flush = () => {
    if (question) {
      const answer = stripMd(buf.join("\n"));
      if (answer) items.push({ question: stripMd(question), answer });
    }
    question = null;
    buf = [];
  };

  for (let i = start; i < lines.length; i++) {
    const m = HEADING.exec(lines[i]);
    if (m) {
      if (m[1].length <= sectionLevel) { flush(); break; }
      flush();
      question = m[2].trim().replace(/[:：]\s*$/, "");
      continue;
    }
    if (question) buf.push(lines[i]);
  }
  flush();

  return items.filter((it) => it.question && it.answer);
};
