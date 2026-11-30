// Тонкий fetch-клиент article-API контракта (см. skills/*/reference/site-contract.md).
// Конверта нет: успех — голый JSON; {"error"} приходит ТОЛЬКО с 400; 401/403 —
// пустое тело или Spring /error JSON → ветвимся по HTTP-статусу, тело не парсим.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const tokensPage = (site) => `${site.baseUrl}${site.tokensPath || "/articles/api"}`;

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function api(site, apiPath, { method = "GET", body, timeoutMs = 60000 } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (site.token) headers.Authorization = `Bearer ${site.token}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res, text;
  try {
    res = await fetch(`${site.baseUrl}${apiPath}`, {
      method, headers, signal: ac.signal,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    text = await res.text(); // таймаут должен покрывать и чтение тела (у /all — мегабайты)
  } catch (e) {
    throw new Error(`${method} ${apiPath} → сеть/таймаут: ${e?.message || e}. Проверь baseUrl (${site.baseUrl}) и доступность сайта.`);
  } finally { clearTimeout(timer); }

  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }

  if (!res.ok) {
    if (res.status === 401) {
      throw new ApiError(401, `HTTP 401 — токен не принят (отозван или не задан; PAT не истекают). ` +
        `Создай новый на ${tokensPage(site)} и пришли мне — я вызову add_site с новым токеном.`);
    }
    if (res.status === 400 && data && typeof data === "object" && data.error) {
      throw new ApiError(400, `HTTP 400 — ${data.error}`);
    }
    // 403 и прочие — смысл зависит от вызова, контекст добавляет вызывающий
    const msg = typeof data === "string" ? data : JSON.stringify(data);
    throw new ApiError(res.status, `${method} ${apiPath} → HTTP ${res.status}. ${(msg || "").slice(0, 600)}`);
  }
  return data;
}

const IMAGE_MIME = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif", ".svg": "image/svg+xml",
};

export const resolveHome = (p) =>
  path.resolve(String(p).replace(/^~(?=$|[/\\])/, os.homedir()));

// Multipart нельзя гнать через api(): там Content-Type=application/json, а boundary
// должен поставить сам fetch — поэтому отдельный запрос без Content-Type.
export async function uploadImage(site, filePath) {
  const abs = resolveHome(filePath);
  let bytes;
  try { bytes = fs.readFileSync(abs); } catch { throw new Error(`Файл не найден: ${abs}`); }
  if (bytes.length > 10 * 1024 * 1024) throw new Error(`Файл ${(bytes.length / 1048576).toFixed(1)} МБ — лимит сервера 10 МБ.`);
  const mime = IMAGE_MIME[path.extname(abs).toLowerCase()];
  if (!mime) throw new Error(`Не картинка (${path.extname(abs) || "без расширения"}). Допустимо: ${Object.keys(IMAGE_MIME).join(", ")}.`);
  const headers = {};
  if (site.token) headers.Authorization = `Bearer ${site.token}`;
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: mime }), path.basename(abs));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 120000);
  let res, text;
  try {
    res = await fetch(`${site.baseUrl}/api/media/article-image`, { method: "POST", headers, body: fd, signal: ac.signal });
    text = await res.text();
  } catch (e) {
    throw new Error(`POST /api/media/article-image → сеть/таймаут: ${e?.message || e}.`);
  } finally { clearTimeout(timer); }
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    if (res.status === 401) throw new ApiError(401, `HTTP 401 — токен не принят. Создай новый на ${tokensPage(site)}.`);
    const msg = data && typeof data === "object" && data.error ? data.error : String(text || "").slice(0, 300);
    throw new ApiError(res.status, `POST /api/media/article-image → HTTP ${res.status}. ${msg}`);
  }
  return data; // {url, error:null}
}

export const publicUrl = (site, slug) => `${site.baseUrl}${site.articlePath}/${encodeURIComponent(slug)}`;
