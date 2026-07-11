# Контракт сайта (article-API)

Плагин работает с любым сайтом, реализующим эти эндпоинты (эталон — zaytsvBackend;
новый сайт обычно = клон zaytsvFrontend/Backend с другим контентом). Публичные
страницы статей: `<baseUrl><articlePath>/<slug>` (дефолт `/articles`).

| Метод | Путь | Auth | Заметки |
|---|---|---|---|
| GET | `/api/articles/list` | нет | лёгкий список без content и БЕЗ updatedAt; сорт. createdAt ASC; кэш 60с; без пагинации |
| GET | `/api/articles/all` | нет | полные тела (тяжёлый) |
| GET | `/api/articles/by-slug/{slug}` | нет | одна статья; основной resolve slug → id |
| GET | `/api/articles/{id}` | нет | одна статья по id |
| GET | `/api/articles/my` | Bearer | ⚠️ ВСЕ статьи владельца С content, без пагинации — избегать |
| GET | `/api/account/mcp-tokens` | Bearer | лёгкий auth-probe (список токенов без секретов) |
| POST | `/api/articles` | Bearer | создать; ответ — статья с финальным slug |
| PUT | `/api/articles/{id}` | Bearer | обновить; slug стабилен |
| DELETE | `/api/articles/{id}` | Bearer | удалить; ответ `{deleted, id, slug}` |
| POST | `/api/media/article-image` | Bearer | multipart `file`, image/*, ≤10 МБ → `{url, error}` |

Auth: PAT `Authorization: Bearer zmcp_…` (страница выпуска `<baseUrl>/articles/api`).
Токен даёт полный доступ к аккаунту, скоупов нет; не истекает — только отзыв.

## Поведение сервера (главные готчи)

1. **PUT пере-выводит excerpt/coverImage/authorName из нового content** (присланные
   игнорируются; POST явные принимает — но первый PUT их сотрёт). Детект обложки:
   `![](url)` → `<img src>` → голый URL с расширением jpe?g/png/gif/webp/avif/svg.
   Голый CDN-URL без расширения обложкой НЕ считается.
2. title опционален при ведущем `# H1` (строка вырезается из тела); явный title +
   `# H1` = двойной заголовок.
3. Slug: `translit(title)-YYYY-MM-DD(-N)`; символы выбрасываются; title без
   букв/цифр → `no-title-<дата>`. Предсказать нельзя — брать из ответа POST.
4. PUT чужого/несуществующего id → 403 (неразличимо). DELETE: 404 нет / 403 чужая
   (админ может чужие).
5. tags: нет поля → старые; `[]` → стереть; нормализация trim/дедуп/≤6/обрезка 40.
6. Ошибки: `{"error"}` только с 400; 401/403 — пустое тело; ветвиться по статусу.
7. Даты — LocalDateTime без таймзоны.
8. IndexNow: сервер пингует при create/update (fire-and-forget); DELETE НЕ пингует.

## Чек-лист портирования на новый сайт-клон

- [ ] env `INDEXNOW_HOST` (+ ключ) — иначе IndexNow пингует с дефолтом zaytsv.ru.
- [ ] CORS-allowlist бэкенда (CorsConfig) — добавить свой домен.
- [ ] nginx `client_max_body_size` — потолок размера статьи (в коде лимита нет).
- [ ] Фронт: секция `## FAQ` → FAQPage (src/lib/articleFaq.ts), тематическая
      «Читайте также» (src/lib/relatedArticles.ts) — источники правды для зеркал MCP
      (scoring.mjs / faq.mjs); правила excerpt/slug — MarkdownUtil бэкенда.
- [ ] `add_site` с alias/baseUrl/token (+ articlePath, если страницы не на /articles;
      + yandexHost после добавления сайта в Вебмастер; + hiddenTags при скрытых темах —
      для zaytsv.ru это `["vpn","vless"]`: фронт прячет обе формулировки).
