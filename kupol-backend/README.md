# Sanity — бэкенд

Локальный Node/Express-бэкенд для расширения **Sanity**. Проверяет новости, вакансии,
выделенный текст, произвольные страницы и YouTube-видео через Gemini API с Google Search
grounding.

Базы и кэша нет: каждый запрос `/verify` считается заново. Это сделано намеренно, чтобы
не хранить устаревшие или потенциально отравленные вердикты.

## Как работает

```
расширение -> POST /verify -> Gemini -> источники -> пользовательский ответ
```

Основные модули:

- `server.js` — HTTP API, маршрутизация текст/видео/deep, промпты, trace.
- `sources.js` — дедуп источников по доменам, типы/контексты/позиция источника, коррекция уверенности.
- `result-signals.js` — красные/жёлтые/зелёные сигналы и claim-level нормализация.
- `make-icons.mjs` — генерация иконок расширения.

Sanity оценивает материал по трём осям:

- **Факт**: подтверждается ли утверждение независимыми источниками.
- **Правдоподобность**: возможно ли утверждение в принципе.
- **Манипуляции/подача**: есть ли давление, подмена понятий, односторонняя рамка и т.п.

Вердикты: `подтверждено`, `скорее_правда`, `не_подтверждено`, `манипуляция`,
`опровергнуто`, `спорно`.

## Модели и ключи

Ключи читаются из переменных окружения:

- `GEMINI_API_KEYS` — несколько ключей через запятую.
- `GEMINI_API_KEY` — одиночный запасной ключ.

Сервер перебирает модели и ключи с автофолбэком. При 429 пробует следующую пару
`модель x ключ`; наружу отдаёт `rate_limit` только если исчерпаны все варианты.

## Hosted-режим: доступ, лимиты, бюджет

Для удалённых пользователей backend должен быть закрыт токенами. Задайте:

```powershell
setx SANITY_ACCESS_TOKENS "alice:random-token-1:25:180,bob:random-token-2:10:80"
setx SANITY_REQUIRE_AUTH "1"
```

Формат одного токена: `label:token:dailyRequests:dailyBudgetUnits`. Последние два поля
необязательны; если их нет, используются общие лимиты:

- `SANITY_CLIENT_DAILY_REQUESTS=30`
- `SANITY_CLIENT_DAILY_UNITS=150`
- `SANITY_CLIENT_RPM=6`
- `SANITY_CLIENT_MAX_CONCURRENT=1`
- `SANITY_GLOBAL_DAILY_REQUESTS=200`
- `SANITY_DAILY_BUDGET_UNITS=1000`
- `SANITY_MAX_CONCURRENT=2`

`dailyBudgetUnits` — это не деньги и не кэш результатов, а защитная "бухгалтерия" расхода:
один входящий запрос списывает `SANITY_REQUEST_UNIT_COST=1`, успешный Gemini Flash-вызов
списывает `SANITY_UNIT_COST_FLASH=10`, Flash Lite — `SANITY_UNIT_COST_FLASH_LITE=2`.
Ledger хранится в `kupol-backend/data/usage.json` (игнорируется git) и содержит только
label/hash клиента, счётчики, model calls и token counts из Gemini, без URL, claim и текста страниц.

Для CORS в публичном режиме укажите точные origin:

```powershell
setx SANITY_CORS_ORIGINS "chrome-extension://EXTENSION_ID,https://your-site.example"
```

Технические trace/debug закрыты. Для админского доступа задайте `SANITY_DEBUG_TOKEN` и
передавайте его в `X-Sanity-Debug-Token`. Endpoint `/usage` и `/debug/*` доступны только с
debug-доступом. Ответ `/verify` не содержит `trace` по умолчанию; расширение запрашивает trace
только если включён «Журнал проверки».

## Telegram-бот

Бот опционален и запускается в том же Node-процессе, что и HTTP backend. По умолчанию выключен:

```powershell
setx TELEGRAM_BOT_ENABLED "1"
setx TELEGRAM_BOT_TOKEN "123456:telegram-bot-token"
```

Режим сейчас — long polling через Telegram Bot API. Это удобно для локального/VPS-запуска, потому
что не нужен публичный webhook URL. Важно: не запускайте несколько инстансов backend-а с
`TELEGRAM_BOT_ENABLED=1` одновременно, иначе они будут конкурировать за одни и те же updates.
Если у бота раньше был webhook, можно один раз включить `TELEGRAM_BOT_DROP_WEBHOOK=1`.

Поведение:

- в личном чате бот принимает любой текст, ссылку, YouTube URL или пересланное сообщение;
- в группе бот реагирует только на `/check <текст или ссылка>`;
- чтобы проверить конкретное сообщение в группе, ответьте на него командой `/check`;
- группы по умолчанию закрыты, включаются через `TELEGRAM_BOT_PUBLIC_GROUPS=1` или allowlist;
- allowlist: `TELEGRAM_BOT_ALLOWED_CHATS=123456789,-1001234567890,@username`;
- при старте бот вызывает `setMyCommands`, чтобы в меню команд появилась `/check` с описанием
  «Проверить информацию»; отключается через `TELEGRAM_BOT_SET_COMMANDS=0`;
- Telegram Bot API не даёт ботам произвольно добавлять пункты в нативное контекстное меню
  сообщения (то самое меню правого клика). Ближайший рабочий UX: правый клик → «Ответить» →
  `/check`, либо переслать сообщение боту;
- каждый Telegram chat/user идёт в usage ledger как отдельный клиент `tg-...`;
- ledger не хранит Telegram-сообщения, URL или claim, только счётчики и расход units.

Отдельные лимиты Telegram-канала:

- `TELEGRAM_BOT_DAILY_REQUESTS=10`
- `TELEGRAM_BOT_DAILY_UNITS=120`
- `TELEGRAM_BOT_RPM=3`
- `TELEGRAM_BOT_MAX_CHARS=4000`

Глобальные `SANITY_GLOBAL_DAILY_REQUESTS`, `SANITY_DAILY_BUDGET_UNITS` и `SANITY_MAX_CONCURRENT`
продолжают действовать поверх Telegram-лимитов.

Маршрутизация по умолчанию:

- Обычный текст: `GEMINI_MODELS_TEXT_LITE=gemini-2.5-flash-lite,gemini-2.5-flash`.
  Используется двухшаговый `verifyClaimLite`: короткий grounded-поиск, затем отдельный
  анализ правдоподобности/подачи без поиска.
- Deep-режим «Поиск правды»: `GEMINI_MODELS_TEXT` или `GEMINI_MODELS`,
  по умолчанию `gemini-2.5-flash,gemini-2.5-flash-lite`.
- YouTube-видео: `GEMINI_MODELS_VIDEO=gemini-2.5-flash,gemini-2.5-flash-lite`.
  Flash тратится только на просмотр ролика; проверка извлечённых утверждений идёт через
  текстовый grounded-путь.

Во всех вызовах Gemini 2.5 задан `thinkingBudget: 0`, чтобы JSON не обрывался из-за
расхода выходного бюджета на скрытое мышление.

## Видео

Поддерживается только YouTube URL (`watch`, `youtu.be`, `shorts`):

1. Gemini получает URL как `fileData` и извлекает короткие фактические утверждения и
   наблюдаемые сигналы подачи.
2. Извлечённые утверждения проверяются по внешним веб-источникам.
3. Само видео не считается независимым подтверждением самого себя.

Если ролик недоступен, запрещён, слишком длинный или модель отказалась анализировать его,
сервер возвращает честный `videoUnavailable` (`video_source: "none"`), без фолбэка на
название/описание страницы. Субтитры используются только как best-effort fallback.

## Источники

Gemini возвращает grounding chunks и JSON-поля `source_assessments[]` / иногда
`sources[]`. Сервер:

- берёт реальный домен из title grounding chunk, если URL является редиректом
  `vertexaisearch...`;
- мержит grounding-источники с JSON-источниками по домену/URL через `mergeSources`;
- размечает источник по `tier`, `type`, `context`, `evidenceType`, `stance`;
- показывает `assessment_note`, если модель кратко объяснила позицию источника;
- считает `source_quality.byStance`, `byContext`, `byEvidenceType` для пользовательских
  сигналов.

Тиры источников в `sources.js` — MVP-список. Они описывают тип/ответственность источника,
а не политическую позицию.

## API

| Метод | Путь | Назначение |
|---|---|---|
| `GET` | `/` | Healthcheck и текущие модели/количество ключей |
| `POST` | `/verify` | Полная проверка |
| `GET` | `/debug/trace/:id` | Trace одного запроса |
| `GET` | `/debug/traces` | Последние trace-записи |
| `GET` | `/logs/:id` | Alias для trace |

Запрос:

```json
{
  "url": "https://example.com/page",
  "pageType": "article|vacancy|video|generic",
  "claim": "текст или утверждение для проверки",
  "videoUrl": "https://www.youtube.com/watch?v=...",
  "deep": false,
  "requestId": "optional-client-id"
}
```

Ответ содержит:

```json
{
  "verdict": "подтверждено|скорее_правда|не_подтверждено|манипуляция|опровергнуто|спорно",
  "confidence": 0,
  "claim": "краткая суть",
  "summary": "вывод простым языком",
  "reason": "почему такой вердикт",
  "user_signals": { "green": [], "yellow": [], "red": [] },
  "claim_checks": [],
  "plausibility": { "level": "правдоподобно|сомнительно|невозможно", "note": "" },
  "manipulation": { "detected": false, "techniques": [], "slant": "", "note": "" },
  "sources": [],
  "source_quality": {},
  "source_note": "",
  "what_would_change": "",
  "model": "gemini-...",
  "deep": false,
  "isVideo": false,
  "video_source": "video|transcript|none"
}
```

## Запуск

### Один раз

```powershell
setx GEMINI_API_KEYS "key1,key2,key3"
```

После `setx` закройте терминал и откройте новый процесс, чтобы переменная окружения
подхватилась.

### Обычный запуск

Двойной клик по `kupol-server.bat`.

Скрипт:

- читает ключи из пользовательских переменных Windows;
- при первом запуске ставит зависимости через `npm install`;
- если `node_modules` уже есть, запускает сервер напрямую через `node server.js`;
- поднимает сервер на `http://localhost:8787`.

Окно сервера нужно оставить открытым, пока используется расширение.

### Ручной запуск

```powershell
cd C:\Users\Clerikozoid\Desktop\Truth\kupol-backend
node server.js
```

Если зависимостей нет:

```powershell
npm install
```

Проверить, что сервер жив:

```powershell
Invoke-RestMethod http://localhost:8787/
```

## Проверки разработчика

```powershell
node sources.test.mjs
node --check server.js
node --check sources.js
node --check result-signals.js
```

`npm test` делает то же, что `node sources.test.mjs`, но зависит от исправной установки npm.

## Приватность

На локальный бэкенд уходит URL страницы и извлечённый текст/утверждение. История браузера,
cookies и содержимое других вкладок не отправляются. Запрос к Gemini выполняется только
после явного действия пользователя в расширении.

## Известные ограничения

- Нет базы/кэша: повторная проверка снова тратит Gemini API.
- Не-YouTube видео не поддерживаются.
- Некоторые YouTube-ролики недоступны по возрасту, региону, настройкам встраивания или
  политике платформы.
- Grounding URL часто являются редиректами `vertexaisearch...`; прямые URL источников ещё
  не разворачиваются.
- `server.js` всё ещё крупный; дальнейшая работа — разнести claim extraction, retrieval,
  source rating, stance analysis и synthesis по модулям.
