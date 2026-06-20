// Sanity — бэкенд
//
// Эндпоинты:
//   POST /verify  — полная проверка через Gemini + Google Search grounding.
//   GET  /        — живость сервиса.
//
// Базы/кэша НЕТ намеренно: каждый запрос — свежий анализ (нет хранилища, которое можно
// взломать или отравить; нет устаревших вердиктов). Ключ: env GEMINI_API_KEYS.

// Load .env first, before any module reads process.env at import time
// (access-control.js / telegram-bot.js read env on load). Values already set in
// the real environment (e.g. GEMINI keys from the .bat) keep precedence — dotenv
// does not override them.
import "dotenv/config";
import express from "express";
import cors from "cors";
import {
  accessConfig,
  canSeeDebug,
  corsOptions,
  recordGeminiCall,
  requireAccess,
  requireDebugAccess,
  usageSnapshot,
  wantsTrace,
} from "./access-control.js";
import { rateSources, synthesizeConfidence, applySourceAssessments, mergeSources } from "./sources.js";
import { attachUserFields } from "./result-signals.js";
import { startTelegramBot, telegramConfig } from "./telegram-bot.js";
import { transcribeYouTube, transcriberEnabled } from "./transcriber.js";
import { chunkTranscript, rankAndDedupClaims, buildChunkExtractPrompt, buildVisualSignalsPrompt } from "./chunking.js";

const PORT = process.env.PORT || 8787;
// Пул ключей: GEMINI_API_KEYS="key1,key2,..." (можно и одиночный GEMINI_API_KEY).
// При лимите на одном ключе пробуем следующий → суммарный бесплатный лимит ×N ключей.
const KEYS = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
  .split(",").map((s) => s.trim()).filter(Boolean);
// Цепочки моделей с автофолбэком. Квоты free-tier разные: flash-lite ~1000/день,
// 2.5-flash ~20/день. Единая проверка использует:
//  • STRONG (основная grounded-проверка с consensus): первым flash — НАДЁЖНЫЙ веб-поиск
//    (grounding); flash-lite ищет слабо, поэтому он лишь запасной при исчерпании квоты flash.
//  • LITE (разведка источников scoutDeepSources — короткие grounded-запросы): flash-lite,
//    большой лимит; экономит scarce-квоту flash на этапе предварительного поиска.
//  • ВИДЕО (шаг A, просмотр ролика): первым flash — flash-lite надёжно НЕ «смотрит»
//    YouTube (возвращал пусто → «нет доступа к видео»); lite оставлен лишь как фолбэк.
const parseList = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
const MODELS_TEXT_LITE = parseList(process.env.GEMINI_MODELS_TEXT_LITE ||
  "gemini-2.5-flash-lite,gemini-2.5-flash");
const MODELS_TEXT_STRONG = parseList(process.env.GEMINI_MODELS_TEXT || process.env.GEMINI_MODELS ||
  "gemini-2.5-flash,gemini-2.5-flash-lite");
const MODELS_VIDEO = parseList(process.env.GEMINI_MODELS_VIDEO ||
  "gemini-2.5-flash,gemini-2.5-flash-lite");
const geminiUrl = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

// --- ЧАНКОВЫЙ РАЗБОР ВИДЕО (транскрипт → чанки → извлечение по кускам → чанк-проверка → слияние) ---
// Включается, когда удалось получить транскрипт (Whisper-сайдкар KUPOL_TRANSCRIBER_URL или субтитры).
// Бьёт по двум прежним «горлышкам»: сжатию длинного ролика в ~10 утверждений и потолку claim_checks.
const _bool = (v, def) => {
  const x = String(v ?? "").toLowerCase().trim();
  if (["1", "true", "yes", "on"].includes(x)) return true;
  if (["0", "false", "no", "off"].includes(x)) return false;
  return def;
};
const _num = (v, def, lo, hi) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
};
// Опциональный Gemini-видеопроход ТОЛЬКО ради визуальных сигналов подачи (цвет, мемы, склейки,
// экранный текст) — их аудио-транскрипт не видит. По умолчанию ВЫКЛ (бережём дефицитную flash-видео квоту).
const VISUAL_SIGNALS = _bool(process.env.KUPOL_VISUAL_SIGNALS, false);
// Проверять утверждения чанками (с последующим слиянием) или одним проходом. По умолчанию — чанками.
const CHUNK_VERIFY = _bool(process.env.KUPOL_CHUNK_VERIFY, true);
const MAX_VERIFY_CHUNKS = _num(process.env.KUPOL_MAX_VERIFY_CHUNKS, 4, 1, 12); // потолок STRONG-проверок на ролик
const VERIFY_CONCURRENCY = _num(process.env.KUPOL_VERIFY_CONCURRENCY, 4, 1, 8); // сколько проверок гнать параллельно
const CHUNK_CLAIMS = _num(process.env.KUPOL_CHUNK_CLAIMS, 5, 2, 8);            // утверждений в одной проверке
const MAX_CHUNKS = _num(process.env.KUPOL_MAX_CHUNKS, 12, 2, 24);             // потолок чанков извлечения
const CHUNK_CHARS = _num(process.env.KUPOL_CHUNK_CHARS, 1500, 600, 4000);     // целевой размер чанка
const EXTRACT_CONCURRENCY = _num(process.env.KUPOL_EXTRACT_CONCURRENCY, 4, 1, 8); // параллельность извлечения

// SearXNG — слой ОТКРЫТОГО веб-поиска (метапоисковик, JSON). ОТКЛЮЧЁН ПО УМОЛЧАНИЮ (пустой список):
// перебор инстансов = исходящие запросы к поисковикам, что через VPN может ломать соединения и
// ловить баны. Включается ТОЛЬКО явной env SEARXNG_URLS (через запятую) — напр. свой self-hosted
// инстанс с включённым JSON. Пусто → searchWeb ничего не делает, источники = Википедия (+ grounding).
// БАРЬЕР: эти домены НИКОГДА не должны проходить через поисковый/прокси-слой и не должны
// «ротироваться». Их IP = твой фиксированный VPN-выход (иначе бан по смене адреса). Наш код в
// принципе не применяет прокси (Node fetch их игнорирует) — запросы к Gemini всегда прямые;
// этот список фиксирует инвариант явно и страхует от случайного проксирования в будущем.
const PROTECTED_AI_DOMAINS = ["googleapis.com", "google.com", "anthropic.com", "claude.ai", "openai.com", "chatgpt.com", "oaistatic.com"];
function hostIsProtectedAi(u) {
  try {
    const h = new URL(u).hostname.replace(/^www\./, "");
    return PROTECTED_AI_DOMAINS.some((d) => h === d || h.endsWith("." + d));
  } catch { return false; }
}

// SearXNG — слой ОТКРЫТОГО веб-поиска (метапоисковик, JSON). ОТКЛЮЧЁН ПО УМОЛЧАНИЮ (пустой список):
// поднимается локально вместе с kupol-server.bat (Docker), который и задаёт SEARXNG_URLS. РОТАЦИЯ
// (если включена) живёт ВНУТРИ SearXNG и касается только поисковиков — ИИ-сайтов не трогает.
// Защитно отбрасываем любой инстанс, указывающий на ИИ-домен (туда поиск ходить не должен).
const SEARXNG_URLS = parseList(process.env.SEARXNG_URLS || process.env.SEARXNG_URL || "")
  .filter((u) => !hostIsProtectedAi(u));

const VERDICTS = [
  "подтверждено", "скорее_правда", "не_подтверждено",
  "манипуляция", "опровергнуто", "спорно",
];

const app = express();
if (["1", "true", "yes", "on"].includes(String(process.env.SANITY_TRUST_PROXY || "").toLowerCase())) {
  app.set("trust proxy", true);
}
app.use(cors(corsOptions()));
app.use(express.json({ limit: "256kb" }));

const TRACE_TTL_MS = 30 * 60 * 1000;
const TRACE_MAX = 60;
const traces = new Map();

function nowIso() { return new Date().toISOString(); }
function makeTraceId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
function cleanTraces() {
  const cutoff = Date.now() - TRACE_TTL_MS;
  for (const [id, t] of traces) if (t.updatedAtMs < cutoff) traces.delete(id);
  while (traces.size > TRACE_MAX) traces.delete(traces.keys().next().value);
}
function shortText(s, n = 220) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
}
function hostLabel(u) {
  try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; }
}
function traceCreate(id, meta = {}) {
  cleanTraces();
  const trace = { id, startedAt: nowIso(), updatedAt: nowIso(), updatedAtMs: Date.now(), status: "running", meta, events: [] };
  traces.set(id, trace);
  return trace;
}
function traceLog(ctx, stage, detail = {}) {
  if (!ctx?.traceId) return;
  const trace = traces.get(ctx.traceId) || traceCreate(ctx.traceId);
  const event = { at: nowIso(), ms: Date.now() - new Date(trace.startedAt).getTime(), stage, detail };
  trace.events.push(event);
  trace.updatedAt = event.at;
  trace.updatedAtMs = Date.now();
  if (trace.events.length > 120) trace.events.shift();
  const suffix = Object.keys(detail).length ? ` ${JSON.stringify(detail)}` : "";
  if (accessConfig.traceConsole) console.log(`[trace ${ctx.traceId}] ${stage}${suffix}`);
  // Generic progress hook: lets callers (e.g. the Telegram bot) surface live
  // progress without coupling them to the trace store.
  if (typeof ctx.onStage === "function") {
    try { ctx.onStage(stage, detail, event.ms); } catch { /* progress is best-effort */ }
  }
}
function traceDone(ctx, status, detail = {}) {
  if (!ctx?.traceId) return;
  traceLog(ctx, status, detail);
  const trace = traces.get(ctx.traceId);
  if (trace) trace.status = status === "done" ? "done" : "error";
}

function tracePayload(req, traceId) {
  if (!wantsTrace(req) || !canSeeDebug(req)) return {};
  return { trace: traces.get(traceId)?.events || [] };
}

app.get("/", (req, res) => {
  const debug = canSeeDebug(req);
  const tg = telegramConfig();
  res.json({
    ok: true,
    service: "sanity-backend",
    models_text_lite: MODELS_TEXT_LITE,
    models_text_strong: MODELS_TEXT_STRONG,
    models_video: MODELS_VIDEO,
    hasKey: KEYS.length > 0,
    authRequired: accessConfig.authRequired,
    publicAccess: accessConfig.publicAccess,
    telegram: { enabled: tg.enabled, configured: !!tg.token, mode: tg.enabled ? "polling" : "off" },
    video: {
      transcriber: transcriberEnabled() ? "on" : "off",
      chunk_verify: CHUNK_VERIFY,
      visual_signals: VISUAL_SIGNALS,
      max_verify_chunks: MAX_VERIFY_CHUNKS,
      chunk_claims: CHUNK_CLAIMS,
    },
    ...(debug ? { keys: KEYS.length, usage: usageSnapshot() } : {}),
  });
});

app.get("/debug/trace/:id", requireDebugAccess, (req, res) => {
  const trace = traces.get(req.params.id);
  if (!trace) return res.status(404).json({ error: "trace_not_found" });
  res.json(trace);
});

app.get("/debug/traces", requireDebugAccess, (_req, res) => {
  cleanTraces();
  res.json([...traces.values()].map((t) => ({
    id: t.id, status: t.status, startedAt: t.startedAt, updatedAt: t.updatedAt, meta: t.meta,
    last: t.events[t.events.length - 1] || null,
  })).reverse());
});

app.get("/logs/:id", requireDebugAccess, (req, res) => {
  const trace = traces.get(req.params.id);
  if (!trace) return res.status(404).json({ error: "trace_not_found" });
  res.json(trace);
});

app.get("/usage", requireDebugAccess, (_req, res) => {
  res.json(usageSnapshot());
});

// Общий методологический блок (вставляется во все промпты проверки). Суть:
// сегодня по многим темам НАДЁЖНЫХ и единогласных источников не существует — это норма,
// а не повод отказываться от вывода или ставить 0%. Работаем со СПЕКТРОМ источников.
const METHODOLOGY = `МЕТОДОЛОГИЯ (важно):
- Сегодня по многим темам надёжных, единогласных источников НЕТ — даже «авторитетные» источники расходятся (напр. рыночная цена золота у всех разная). Отсутствие надёжных источников — ОБЫЧНАЯ ситуация, а НЕ повод отказываться от вывода и НЕ повод ставить уверенность 0%.
- Если надёжных источников нет — НЕ останавливайся: ищи СЛАБЫЕ и РАЗНОНАПРАВЛЕННЫЕ источники (форумы, блоги, telegram-каналы, профильные сообщества, оппозиционные и провластные медиа, биографические сайты), помечай их слабость/заинтересованность/перепечатки и ВЗВЕШИВАЙ между собой.
- НЕ выдавай собственные общие знания за проверенный факт. Если у конкретного утверждения нет источника — ставь по нему НИЗКУЮ уверенность и signal не "green"; «общеизвестно» без ссылки доказательством не является.
- Всегда давай калиброванный вывод с честными оговорками вместо отказа. Уверенность — это «насколько в целом можно доверять выводу с учётом всего», а не только сила пруфов.
- Не строй осторожность вокруг шаблона «нет независимых источников» как главной причины — формулируй конкретно, что именно слабо или противоречиво.
- ⚠ ТВОИ ЗНАНИЯ УСТАРЕВАЮТ. Сегодня — ${new Date().toISOString().slice(0, 10)}. О событиях, именах, должностях ПОСЛЕ твоего обучения ты можешь не знать — это НОРМАЛЬНО. Если внешние источники (особенно справочные/редакционные + свежие новости) ОПИСЫВАЮТ событие как ПРОИЗОШЕДШЕЕ — значит оно произошло, ДОВЕРЯЙ ИСТОЧНИКАМ, а не своей памяти. НЕ помечай реальное недавнее событие/имя/должность как "опровергнуто" и НЕ ставь plausibility "невозможно" только потому, что ты о нём не знаешь. И НЕ помечай stance источника как "contradicts", если источник на самом деле подтверждает/описывает событие.
- "невозможно" — ТОЛЬКО для нарушения ЗАКОНОВ ФИЗИКИ/ЛОГИКИ (плоская Земля, вечный двигатель, «сода лечит рак за неделю»). Незнакомое тебе недавнее событие — это НЕ "невозможно", максимум "не_подтверждено", если источников нет.`;

// ---- промпт фактчекера (единственная, полная проверка) ----
function buildPrompt({ claim, pageType, url, viaVideo, extraContext = "" }) {
  const kind =
    pageType === "vacancy" ? "вакансия (проверь на признаки скама и реальность работодателя)"
    : pageType === "video" ? "видеоролик"
    : pageType === "article" ? "новость/статья"
    : "произвольная информация со страницы";

  const videoNote = viaVideo
    ? `\nЭти утверждения ИЗВЛЕЧЕНЫ ИЗ ВИДЕО. Проверь их фактическую часть по независимым веб-источникам (само видео источником не считается).`
    : "";

  const deepBlock = `

ГЛУБОКИЙ РАЗБОР. Источники часто противоречат друг другу — твоя задача не выбрать сторону, а честно разобрать спор:
   - Активно ищи РАЗНЫЕ точки зрения, в т.ч. противоположные основной; используй больше запросов.
   - Используй не только tier1: биографические сайты, региональные медиа, блоги, соцсети и спорные площадки тоже важны как материал. Но явно оценивай их слабость, перепечатки, эмоциональную обвязку, возможную заинтересованность и фактические нестыковки.
   - Заполни "consensus.positions": каждая значимая позиция = что утверждает, кто/какие источники её поддерживают, сила доказательств ("сильно"/"слабо"). Если источники низкого качества, всё равно покажи позицию, но strength="слабо" и объясни почему в support/conclusion.
   - Если источники расходятся → consensus.state="противоречие"; если согласны → "согласие"; если данных мало → "мало_данных".
   - Сделай НЕЗАВИСИМЫЙ вывод (consensus.conclusion): какая позиция доказательнее и ПОЧЕМУ, либо честно "однозначного ответа нет". Опирайся на совокупность внешних источников, противоречия между ними, проверяемые факты и качество источников, НЕ на идеологию и НЕ на личное впечатление.
   - Для видео можно учитывать наблюдаемую подачу как возможную манипуляцию (давление, уходы от ответа, сарказм, агрессия, монтаж), но НЕ называй человека лжецом только по голосу, жестам, мимике или харизме. Ложь/правда выводится только через проверяемые факты и внешние противоречия.`;

  return `Ты — независимый фактчекер сервиса «Sanity». Оцениваешь ДОСТОВЕРНОСТЬ, а не выносишь приговор. Жёстко разделяй ТРИ независимых измерения:

1) ФАКТ (verdict) — подтверждается ли утверждение независимыми источниками.
   - Проверяй факты (событие, цифры, цитата, работодатель), а не мнения.
   - Веб-поиск + НЕЗАВИСИМЫЕ источники. Отличай 10 перепечаток релиза от 10 подтверждений.
   - Политически спорное/оценочное → "спорно", не вставай ни на чью сторону.
   - Мало данных → "не_подтверждено", не выдумывай.

2) ПРАВДОПОДОБНОСТЬ (plausibility) — может ли такое быть в принципе, по законам
   физики/логики/здравого смысла, НЕЗАВИСИМО от наличия источников. «Сода лечит рак за
   неделю» — невозможно, даже если кто-то это пишет. Уровни: "правдоподобно" /
   "сомнительно" / "невозможно".

3) МАНИПУЛЯЦИИ И ПОДАЧА (manipulation) — приёмы пропаганды/манипуляции в формулировке,
   даже если факт сам по себе верен («правду можно подать тенденциозно»). Назови
   конкретные техники (эмоц. давление, разжигание страха, ложная дихотомия, подмена
   понятий, выдёргивание из контекста, навешивание ярлыков, апелляция к авторитету,
   обобщение, «свои/чужие», whataboutism и т.п.) и НАПРАВЛЕННОСТЬ: чью позицию/нарратив
   текст продвигает или против кого настраивает. Если манипуляций нет — detected=false.

4) ИНАЯ ТОЧКА ЗРЕНИЯ (alternative_view) — конструктивный ДРУГОЙ взгляд на ГЛАВНЫЙ тезис материала,
   чтобы у человека была причина подумать критически, а не принять всё на веру. Дай: что сказал бы
   добросовестный оппонент/критик; какой важный контекст, факт или сторону материал НЕ показывает;
   какие вопросы стоит задать к нему. Это НЕ обязательно «противоположный политический лагерь» —
   подойдёт ЛЮБОЙ иной угол зрения (другая дисциплина, упущенный нюанс, альтернативная причина).
   ВАЖНО про бесспорные/проверяемо-истинные факты (вода кипит при 100 °C, Москва — столица РФ):
   alternative_view заполняй ТОЛЬКО реальным фактическим уточнением или контекстом, углубляющим
   понимание (напр. «верно при нормальном давлении; на высоте или в скороварке порог иной»), и при
   этом ЯВНО подтверди сам факт. НЕ выдумывай ложных «контраргументов» и НЕ сей необоснованное
   сомнение ради баланса — ложная симметрия сама по себе манипуляция. Нет честного уточнения —
   оставь alternative_view пустым.

Не клейми сайт целиком — оценивай конкретный материал.

${METHODOLOGY}

Для обычного пользователя верни ЯСНЫЕ СИГНАЛЫ:
- user_signals.red: явные причины насторожиться (нет источников, противоречие фактам, скам-признаки, сильная манипуляция, подмена понятий).
- user_signals.yellow: что требует осторожности (слабые/односторонние источники, спорные формулировки, неполные данные, эмоциональная подача).
- user_signals.green: чему можно довериться (первичные/официальные/независимые подтверждения, согласие разных сторон, проверяемые факты).
Не размазывай очевидные красные флаги нейтральными словами. Если есть недобросовестность, манипуляция или расхождение с фактами — назови прямо.

ЕСЛИ страница описывает ОРГАНИЗАЦИЮ / продавца / услугу / продукт (не новость) — проверь по веб-источникам: существует ли компания (офиц. реестры, сайт, ИНН/регистрация), её репутация и отзывы, нет ли признаков мошенничества (жалобы, скам-схемы), и соответствуют ли действительности заявленные на странице факты/цифры/обещания. Несуществующая или скам-компания → "опровергнуто"; нет данных для подтверждения → "не_подтверждено".${deepBlock}

Тип объекта: ${kind}.
URL: ${url || "(не указан)"}${videoNote}
Проверяемое утверждение/текст:
"""
${(claim || "").slice(0, 4000)}
"""${extraContext ? `\n\nСобранные внешние источники для анализа (часть с полным текстом):\n"""\n${extraContext.slice(0, 16000)}\n"""` : ""}

ОЦЕНКА ПРАВДОПОДОБИЯ (важно — это ядро методологии):
- Сначала классифицируй ПРОВЕРЯЕМОСТЬ субъекта ("verifiability"):
  • "self_evident" — утверждение о самом артефакте (страница освещает X, в ролике сказано Y): источник = сам артефакт, внешние НЕ нужны;
  • "public_verifiable" — публичный проверяемый факт (закон, реестр, крупное событие): внешние источники ДОЛЖНЫ существовать, их отсутствие — реальный минус;
  • "closed_by_nature" — закрытое по природе (секреты, внутренняя кухня спецслужб, непубличные детали): прямых пруфов ожидаемо НЕТ, и это само по себе ничего не опровергает;
  • "contested" — РЕАЛЬНО оспариваемое среди добросовестных источников (рыночные цены, открытые научные/исторические споры): источники расходятся. ВАЖНО: "contested" — НЕ для псевдонауки и НЕ для того, что противоречит твёрдо установленным фактам. Если тезис физически/логически НЕВОЗМОЖЕН или противоречит устоявшейся науке (плоская Земля, гомеопатия и т.п.) — это НЕ "contested": ставь plausibility.level="невозможно" и verdict="опровергнуто". Наличие верных второстепенных фактов в материале (история, цитаты) НЕ делает ложный центральный тезис "спорным".
  • "opinion" — мнение/оценка (не truth-apt); "prediction" — прогноз о будущем.
- ОЦЕНИВАЙ ДОМИНИРУЮЩИЙ ТЕЗИС материала, а не усредняй. Если материал ПРОДВИГАЕТ ложную/невозможную идею (даже «подавая обе стороны»), верхний verdict и plausibility — про этот продвигаемый тезис ("опровергнуто"/"невозможно"); верные мелочи покажи в claim_checks отдельно, но они не поднимают общий балл.
- "prior_plausibility" (0..100) — насколько ПРОДВИГАЕМОЕ утверждение правдоподобно ПО ЛОГИКЕ, ФИЗИКЕ, БАЗОВЫМ ЧАСТОТАМ и общему устройству мира, НЕЗАВИСИМО от наличия источников. Это априор, он НЕ равен "подтверждено источниками". Для противоречащего науке — низкий (0-15).
- "expected_evidence" — если бы утверждение было правдой/ложью, какие следы ДОЛЖНЫ были остаться, и нашлись ли они (рассуждение про "ожидаемые улики").
- "evidence_origin" — "independent" (несколько независимых источников), "single" (всё восходит к одному источнику/релизу — перепечатки) или "none".
- "polarized" (true/false) — ставь true ТОЛЬКО для тем, где информпространство реально расколото на враждующие стороны со своими аффилированными СМИ (война, геополитика, атрибуция преступлений, острая идеология) И где этот раскол влияет на проверку конкретного ФАКТА. Обычное авторское видео, личное мнение, образовательный/научный/бытовой/развлекательный контент — это НЕ polarized, даже если тема дискуссионная. Если polarized=true — консенсус найденных источников может отражать лишь одну сторону, а не истину; не выдавай уверенный односторонний вердикт. (Иной взгляд для критики давай ВСЕГДА через alternative_view, независимо от polarized.)
- РАЗДЕЛЯЙ «заявление прозвучало / событие было» (проверяемо) и «спорная ИНТЕРПРЕТАЦИЯ/оценка истинна». «Политик X сказал Y» можно подтвердить (он сказал), но истинность спорного Y — отдельно; не выдавай факт высказывания за доказательство его содержания.
- ВЕС ДОКАЗАТЕЛЬСТВ по типу: независимое первичное / форензика / спутник / расследование межд. организаций (ООН, HRW, Amnesty) > официальный документ > медиа-пересказ > UGC/соцсети. МНОГО перепечаток одного нарратива одной стороны ≠ много независимых подтверждений. Помечай context (ru/ua/international) и evidenceType ЧЕСТНО — на этом строится анти-перекос.

Верни ТОЛЬКО валидный JSON (без markdown, без пояснений вокруг). КРАТКОСТЬ КРИТИЧНА — пользователь читает это в маленькой панели; длинная «простыня» неудобна, а слишком длинный ответ ОБРЫВАЕТСЯ на полуслове. Жёсткие правила:
- Каждое текстовое поле — ЗАКОНЧЕННАЯ мысль в 1, максимум 2 коротких предложения. НИКОГДА не обрывай фразу на середине: лучше сказать меньше, но целиком.
- summary ≤ 180 символов; reason ≤ 180; expected_evidence ≤ 140; what_would_change ≤ 140.
- claim_checks — максимум 5 самых важных утверждений; внутри evidence и conflict — короткой фразой ≤ 100 символов.
- consensus.positions — максимум 3; consensus.conclusion ≤ 160.
- alternative_view: summary ≤ 160; points и questions — максимум по 2, каждый пункт ≤ 100 символов и законченным предложением.
- user_signals: в каждой группе (green/yellow/red) максимум по 2 пункта, каждый ≤ 80 символов.
- manipulation.techniques — максимум 10 приёмов, каждый КОРОТКОЕ НАЗВАНИЕ (1–5 слов, напр. «эмоц. давление», «подмена понятий»), БЕЗ объяснений; пояснение целиком — только в manipulation.note ≤ 120. plausibility.note ≤ 120.
Схема:
{
  "verdict": "${VERDICTS.join("|")}",
  "confidence": <целое 0..100 — итоговая уверенность по ФАКТУ>,
  "verifiability": "self_evident|public_verifiable|closed_by_nature|contested|opinion|prediction",
  "prior_plausibility": <целое 0..100>,
  "expected_evidence": "<какие улики ожидались и нашлись ли>",
  "evidence_origin": "independent|single|none",
  "polarized": true|false,
  "claim": "<кратко суть проверяемого утверждения>",
  "summary": "<вывод 1-2 предложения простым языком>",
  "reason": "<почему такой вердикт, со ссылкой на найденное>",
  "user_signals": { "green": ["<что выглядит надёжно>"], "yellow": ["<где нужна осторожность>"], "red": ["<явный красный флаг>"] },
  "claim_checks": [{ "claim": "<отдельное утверждение>", "verdict": "${VERDICTS.join("|")}", "confidence": <0..100>, "claim_type": "self_evident|public_verifiable|closed_by_nature|contested|opinion|prediction", "signal": "green|yellow|red", "evidence": "<какие типы источников и позиций это поддерживают>", "conflict": "<с чем расходится или ''>" }],
  "source_assessments": [{ "source": "<домен или название источника>", "stance": "supports|contradicts|mentions|unclear", "type": "official|media|reference|social|bio_aggregator|unknown", "context": "ru|ua|international|platform|unknown", "evidenceType": "primary|secondary_media|reference|ugc|aggregated_bio|opinion|rumor|unknown", "note": "<почему так>" }],
  "red_flags": ["<тревожные признаки, если есть>"],
  "plausibility": { "level": "правдоподобно|сомнительно|невозможно", "note": "<почему так с точки зрения возможности>" },
  "manipulation": { "detected": true|false, "techniques": ["<техника>"], "slant": "<чью позицию продвигает / против кого настраивает, или 'нейтрально'>", "note": "<кратко как именно манипулируют>" },
  "consensus": { "state": "согласие|противоречие|мало_данных", "positions": [{ "stance": "<что утверждает сторона>", "support": "<кто/какие источники поддерживают>", "strength": "сильно|слабо" }], "conclusion": "<независимый вывод по совокупности источников>" },
  "alternative_view": { "summary": "<иной взгляд/контраргумент на главный тезис, или '' если тезис бесспорен>", "points": ["<сторона, контекст или фактор, который материал не показал>"], "questions": ["<какой вопрос стоит задать к материалу>"] },
  "what_would_change": "<что изменило бы вердикт>"
}`;
}

// Промпт извлечения утверждений из видео (без вердикта — только что заявлено).
function buildVideoExtractPrompt() {
  return `Посмотри это видео целиком и зафиксируй два блока.

1) ФАКТИЧЕСКИЕ УТВЕРЖДЕНИЯ (claims): конкретные проверяемые заявления (события, цифры, даты, цитаты, причинно-следственные связи). НЕ оценивай правдивость — только что именно утверждается.

2) СИГНАЛЫ ПОДАЧИ (signals): НАБЛЮДАЕМЫЕ приёмы подачи и невербалики — тон и темп речи, нагнетание срочности/страха, эмоциональное давление, монтажные приёмы (резкие склейки, тревожная музыка, кадры не по теме), мимика/жесты ТОЛЬКО если явно видны. Это НЕЙТРАЛЬНЫЕ наблюдения, НЕ «детектор лжи» и НЕ диагноз — не делай выводов о честности или личности человека.

ВАЖНО про формат: claims и signals — это массивы КОРОТКИХ ПЛОСКИХ СТРОК (одно утверждение = одна строка). НЕ добавляй таймкоды, НЕ оборачивай в объекты {start,end,...}, НЕ вкладывай массивы. Максимум 10 claims; максимум 6 signals, каждый — короткой законченной фразой ≤ 80 символов (не обрывай). Будь лаконичен, чтобы ответ поместился целиком.

Верни ТОЛЬКО валидный JSON:
{
  "topic": "<тема ролика в нескольких словах>",
  "claims": ["проверяемое утверждение 1", "утверждение 2"],
  "signals": ["наблюдаемый приём подачи 1", "сигнал 2"],
  "summary": "<о чём ролик в 1-2 предложениях>"
}`;
}

function extractJson(text) {
  if (!text) return null;
  let t = String(text).replace(/```(?:json)?/gi, "").trim();
  const start = t.indexOf("{");
  if (start === -1) return null;
  // быстрый путь: первая { … последняя }
  try { return JSON.parse(t.slice(start, t.lastIndexOf("}") + 1)); } catch { /* пробуем балансировкой */ }
  // балансировка по глубине скобок с учётом строк/экранирования (срезает хвостовой мусор)
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) { try { return JSON.parse(t.slice(start, i + 1)); } catch { break; } } }
  }
  // Последняя надежда: ответ ОБОРВАН по лимиту токенов (нет закрывающих скобок) — чиним.
  return repairTruncatedJson(t.slice(start));
}

// Чинит JSON, оборванный по MAX_TOKENS. Два кандидата:
//  A) режем по последней ЗАВЕРШЁННОЙ структуре (}/]) и докрываем контейнеры — спасает обрыв
//     внутри массива объектов (напр. claim_checks обрезались на 7-м из 10);
//  B) если завершённых структур ещё не было (обрыв внутри ДЛИННОЙ строки до первой скобки —
//     напр. в "reason"/"summary"), закрываем открытую строку и все скобки как есть — спасает
//     хотя бы скалярные поля (verdict/confidence/verifiability и пр.).
// Лучше частичный результат, чем полный отказ «не удалось разобрать».
function repairTruncatedJson(t) {
  if (!t || t[0] !== "{") return null;
  let inStr = false, esc = false, lastSafe = -1, lastStack = [];
  const stack = [];
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (stack.length) stack.pop();
      lastSafe = i + 1; lastStack = stack.slice(); // позиция сразу после завершённой структуры
    }
  }
  // Кандидат A
  if (lastSafe !== -1) {
    let a = t.slice(0, lastSafe);
    for (let k = lastStack.length - 1; k >= 0; k--) a += lastStack[k];
    try { return JSON.parse(a); } catch { /* пробуем без висячей запятой */ }
    try { return JSON.parse(a.replace(/,(\s*[}\]])/g, "$1")); } catch { /* далее кандидат B */ }
  }
  // Кандидат B: закрываем как есть
  let b = t;
  if (inStr) b += '"';                               // закрыть оборванную строку
  b = b.replace(/,\s*"[^"]*"\s*:\s*$/, "")            // отрезать «,"ключ":» без значения
       .replace(/,\s*"[^"]*"?\s*$/, "")              // отрезать висячий ключ/запятую
       .replace(/[:,]\s*$/, "");                     // хвостовой : или ,
  for (let k = stack.length - 1; k >= 0; k--) b += stack[k];
  b = b.replace(/,(\s*[}\]])/g, "$1");
  try { return JSON.parse(b); } catch { return null; }
}
function normalizeVerdict(v) {
  const x = String(v || "").toLowerCase().replace(/\s+/g, "_");
  return VERDICTS.includes(x) ? x : "не_подтверждено";
}
// Метка ВСЕГДА следует за полосой доверия к истинности, иначе слово и число противоречат
// («Скорее правда · 35%» читается как «скорее неправда»). Среди вердиктов на оси «истинность»
// (подтверждено / скорее_правда / не_подтверждено) метку выбираем ПО ЧИСЛУ. Отдельные суждения
// «спорно» и «манипуляция» сохраняем как есть. «Опровергнуто» оставляем только при наличии
// источников, прямо противоречащих утверждению — иначе это голословное опровержение без пруфов.
function reconcileVerdict(rawVerdict, score10, quality = {}, plausibility = null) {
  const contradicts = quality.byStance?.contradicts || 0;
  // Физически/логически НЕВОЗМОЖНОЕ — это НЕ «спорно» и не предмет открытого спора: оно опровергнуто
  // (если источники против) либо не подтверждено. Перебивает даже «спорно»/«манипуляция» от модели —
  // чтобы ложный тезис с верной обвязкой (плоская Земля + факт про Эратосфена) не читался как «спорно».
  if (plausibility?.level === "невозможно") return contradicts > 0 ? "опровергнуто" : "не_подтверждено";
  if (rawVerdict === "спорно" || rawVerdict === "манипуляция") return rawVerdict;
  if (rawVerdict === "опровергнуто" && contradicts > 0) return "опровергнуто";
  if (score10 >= 7) return "подтверждено";
  if (score10 >= 5) return "скорее_правда";
  return "не_подтверждено";
}
function extractGroundingSources(candidate) {
  const chunks = candidate?.groundingMetadata?.groundingChunks || [];
  const out = [];
  for (const c of chunks) {
    if (c?.web?.uri) out.push({ title: c.web.title || c.web.uri, url: c.web.uri });
  }
  return out;
}

// ошибка лимита Gemini → структурированный код для расширения
class RateLimitError extends Error { constructor(m) { super(m); this.code = "rate_limit"; } }
// Клиент отключился (перезагрузка/редирект/закрытая вкладка) → отменяем весь пайплайн.
// Несём через ctx.signal; throwIfCanceled рвёт работу ДО следующего дорогого шага/вызова Gemini.
class CanceledError extends Error { constructor(m = "Проверка отменена: клиент отключился") { super(m); this.code = "canceled"; } }
function throwIfCanceled(ctx) { if (ctx?.signal?.aborted) throw new CanceledError(); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Запрос одной парой (модель + ключ) с ретраями на временные сбои (503/сетевые).
// На 429 кидает RateLimitError — сигнал верхнему уровню взять следующий ключ/модель.
async function geminiFetchOne(body, model, key, { tries = 3, timeoutMs = 0, ctx = null } = {}) {
  let lastErr;
  const extSignal = ctx?.signal || null;
  for (let i = 0; i < tries; i++) {
    throwIfCanceled(ctx); // клиент уже отключился — не начинаем новую попытку
    let res;
    // Свой AbortController с таймаутом: undici по умолчанию рубит запрос на 300с
    // («fetch failed») и НЕ даёт это контролировать — для видео это бьёт по длинным роликам.
    // Сами ставим осмысленный потолок и чистим таймер ДО чтения тела (иначе abort оборвёт body).
    // Тот же контроллер слушает ctx.signal: отмена клиента мгновенно рвёт текущий запрос к Gemini.
    const ctrl = (timeoutMs || extSignal) ? new AbortController() : null;
    const timer = (ctrl && timeoutMs) ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    const onExtAbort = () => ctrl && ctrl.abort();
    if (extSignal && ctrl) extSignal.addEventListener("abort", onExtAbort, { once: true });
    try {
      traceLog(ctx, "gemini.fetch.start", { model, try: i + 1, timeoutMs: timeoutMs || undefined });
      // ПРЯМОЙ запрос к ИИ (без прокси): Node fetch не применяет HTTP(S)_PROXY — Gemini всегда
      // идёт по системному маршруту = твой фиксированный VPN-выход. Ротация поиска его не касается.
      res = await fetch(`${geminiUrl(model)}?key=${key}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined,
      });
    } catch (e) { // сетевой сбой, наш таймаут или отмена клиента (всё приходит как AbortError)
      const aborted = e?.name === "AbortError";
      // Отмена клиента: НЕ ретраим и НЕ фолбэчим на другие ключи/модели — выходим сразу.
      if (aborted && extSignal?.aborted) { traceLog(ctx, "gemini.fetch.canceled", { model, try: i + 1 }); throw new CanceledError(); }
      traceLog(ctx, aborted ? "gemini.fetch.timeout" : "gemini.fetch.network_error", { model, try: i + 1, timeoutMs: timeoutMs || undefined, error: shortText(e.message) });
      lastErr = aborted ? new Error(`Gemini не ответил за ${Math.round(timeoutMs / 1000)}с (${model})`) : e;
      await sleep(500 * (i + 1)); continue;
    } finally {
      if (timer) clearTimeout(timer);
      if (extSignal && ctrl) extSignal.removeEventListener("abort", onExtAbort);
    }
    if (res.status === 429) throw new RateLimitError(`Лимит ${model}`);
    if (res.status === 503 || res.status === 500) { // перегрузка модели — временно
      traceLog(ctx, "gemini.fetch.retryable_http", { model, try: i + 1, status: res.status });
      lastErr = new Error(`Gemini ${res.status} (перегрузка ${model})`);
      await sleep(700 * (i + 1));
      continue;
    }
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      traceLog(ctx, "gemini.fetch.http_error", { model, status: res.status, body: shortText(t) });
      throw new Error(`Gemini ${res.status} (${model}): ${t.slice(0, 300)}`);
    }
    traceLog(ctx, "gemini.fetch.ok", { model, try: i + 1 });
    return res;
  }
  throw lastErr || new Error(`Gemini недоступен (${model})`);
}

// Ротация ключей: каждый запрос стартует со следующего ключа по кругу —
// нагрузка размазывается равномерно, а не бьёт всегда в ключ №1.
let keyCursor = 0;

// Автофолбэк: для каждой модели из цепочки перебираем ВСЕ ключи (со сдвигом ротации).
// rate_limit наружу — только если ВСЕ комбинации модель×ключ упёрлись в лимит.
async function geminiFetch(body, models, { ctx = null, tries = 3, timeoutMs = 0 } = {}) {
  throwIfCanceled(ctx);
  const n = KEYS.length || 1;
  const start = keyCursor++ % n; // сдвиг старта для балансировки
  let allRateLimited = true, lastErr;
  for (const model of models) {
    for (let i = 0; i < KEYS.length; i++) {
      const k = (start + i) % KEYS.length;
      try {
        traceLog(ctx, "gemini.try_pair", { model, key: `#${k + 1}` });
        const res = await geminiFetchOne(body, model, KEYS[k], { tries, timeoutMs, ctx });
        recordGeminiCall(ctx?.client, model, res?.usageMetadata);
        return { res, model, keyIndex: k };
      } catch (e) {
        if (e.code === "canceled") throw e; // отмена клиента — наружу немедленно
        if (e.code === "rate_limit") { traceLog(ctx, "gemini.rate_limit", { model, key: `#${k + 1}` }); console.warn(`[gemini] лимит ${model} (ключ #${k + 1}) — следующий`); lastErr = e; continue; }
        allRateLimited = false; lastErr = e; // другая ошибка — пробуем дальше
        traceLog(ctx, "gemini.pair_error", { model, key: `#${k + 1}`, error: shortText(e.message) });
        console.warn(`[gemini] ошибка ${model} (ключ #${k + 1}): ${e.message}`);
      }
    }
  }
  if (allRateLimited) {
    throw new RateLimitError("Все ключи и модели Gemini достигли лимита. Поминутный сбросится через минуту, суточный — после полуночи по тихоокеанскому времени.");
  }
  throw lastErr || new Error("Gemini недоступен");
}

function isYouTube(u) { return /(?:youtube\.com\/watch|youtu\.be\/|youtube\.com\/shorts\/)/i.test(u || ""); }

function youTubeId(u) {
  const s = String(u || "");
  const m = s.match(/[?&]v=([\w-]{11})/) || s.match(/youtu\.be\/([\w-]{11})/) ||
    s.match(/shorts\/([\w-]{11})/) || s.match(/embed\/([\w-]{11})/);
  return m ? m[1] : "";
}

const decodeEntities = (s) => String(s)
  .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));

// Фолбэк, когда модель не «видит» ролик: тянем ПУБЛИЧНЫЕ субтитры (timedtext) ролика.
// Бесплатно, без сторонних библиотек, "" если не вышло. ВНИМАНИЕ: с 2024 YouTube часто
// отдаёт пустой timedtext без Proof-of-Origin токена (botguard) — этот best-effort сработает
// не на всех роликах. Если потребуется надёжность — нужен отдельный механизм (pot/headless).
async function fetchTranscript(videoUrl, ctx = null, { manualOnly = false } = {}) {
  const id = youTubeId(videoUrl);
  if (!id) { traceLog(ctx, "transcript.no_youtube_id"); return ""; }
  try {
    traceLog(ctx, "transcript.fetch_page.start", { id });
    const page = await fetch(`https://www.youtube.com/watch?v=${id}`, {
      headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "ru,en;q=0.8" },
    }).then((r) => r.text());
    const tracksJson = extractCaptionTracksJson(page);
    if (!tracksJson) { traceLog(ctx, "transcript.no_caption_tracks", { pageBytes: page.length }); return ""; }
    let tracks;
    try { tracks = JSON.parse(tracksJson.replace(/\\u0026/g, "&")); } catch (e) { traceLog(ctx, "transcript.caption_parse_error", { error: shortText(e.message) }); return ""; }
    if (!Array.isArray(tracks) || !tracks.length) { traceLog(ctx, "transcript.empty_tracks"); return ""; }
    // РУЧНАЯ дорожка (не asr): сперва ru/en, затем любая не-asr. Для manualOnly возвращаем "",
    // если ручной нет (чтобы выше подключился Whisper, а не худшие авто-сабы).
    const manualPick = tracks.find((t) => /^(ru|en)/.test(t.languageCode || "") && t.kind !== "asr")
      || tracks.find((t) => t.kind !== "asr");
    let pick;
    if (manualOnly) {
      if (!manualPick?.baseUrl) { traceLog(ctx, "transcript.no_manual_track", { tracks: tracks.length }); return ""; }
      pick = manualPick;
    } else {
      pick = manualPick || tracks.find((t) => /^(ru|en)/.test(t.languageCode || "")) || tracks[0];
    }
    if (!pick?.baseUrl) { traceLog(ctx, "transcript.no_base_url", { tracks: tracks.length }); return ""; }
    traceLog(ctx, "transcript.fetch_track.start", { tracks: tracks.length, language: pick.languageCode || "", kind: pick.kind || "", manualOnly });
    const xml = await fetch(pick.baseUrl).then((r) => r.text());
    const lines = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)]
      .map((x) => decodeEntities(x[1].replace(/<[^>]+>/g, "")).trim()).filter(Boolean);
    // Полный транскрипт (для чанкинга): прежний потолок 6000 рубил длинные ролики.
    const transcript = lines.join(" ").replace(/\s+/g, " ").trim().slice(0, 60000);
    traceLog(ctx, "transcript.done", { xmlBytes: xml.length, lines: lines.length, chars: transcript.length });
    return transcript;
  } catch (e) {
    traceLog(ctx, "transcript.error", { error: shortText(e.message) });
    console.warn("[transcript]", e.message);
    return "";
  }
}

function extractJsonArrayAfter(text, marker, unescapeQuotes = false) {
  const markerAt = text.indexOf(marker);
  if (markerAt === -1) return "";
  const start = text.indexOf("[", markerAt + marker.length);
  if (start === -1) return "";
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        const raw = text.slice(start, i + 1);
        return unescapeQuotes ? raw.replace(/\\"/g, '"') : raw;
      }
    }
  }
  return "";
}

function extractCaptionTracksJson(page) {
  return extractJsonArrayAfter(page, '"captionTracks":')
    || extractJsonArrayAfter(page, '\\"captionTracks\\":', true);
}

const VERIFIABILITY = ["self_evident", "public_verifiable", "closed_by_nature", "contested", "opinion", "prediction"];
function normVerifiability(v) {
  const x = String(v || "").toLowerCase().trim();
  return VERIFIABILITY.includes(x) ? x : "public_verifiable"; // дефолт: считаем проверяемым (консервативно)
}
const clampInt = (n, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, parseInt(n, 10) || 0));
function normEvidenceOrigin(o) {
  const x = String(o || "").toLowerCase().trim();
  return ["independent", "single", "none"].includes(x) ? x : "";
}

function normPlausibility(p) {
  const lvl = String(p?.level || "").toLowerCase();
  const level = ["правдоподобно", "сомнительно", "невозможно"].includes(lvl) ? lvl : "правдоподобно";
  return { level, note: String(p?.note || "") };
}
const MANIP_TECHNIQUE_RULES = [
  { label: "сарказм и издёвка", re: /сарказ|изд[её]в|насмеш/i },
  { label: "нагнетание страха/срочности", re: /страх|срочн|паник|запуг|тревож/i },
  { label: "ложная дихотомия", re: /дихотом|ложн[а-я\s-]*выбор|или\s*\/\s*или|или\s+или|ч[её]рно-?бел/i },
  { label: "«свои/чужие»", re: /свои\s*\/\s*чуж|свой.*чуж|мы\s+.*они|ingroup|outgroup/i },
  { label: "навешивание ярлыков", re: /ярлык|клейм|демониз|обзыв|оскорб/i },
  { label: "обобщения", re: /обобщ|\bвсе\b|\bвсех\b|всегда|никогда/i },
  { label: "эмоциональное давление", re: /эмоц|давлен|жалост|возмущ|моральн|стыд|вина/i },
  { label: "подмена понятий", re: /подмен|соломен|straw/i },
  { label: "выдёргивание из контекста", re: /контекст|выд[её]рг/i },
  { label: "апелляция к авторитету", re: /авторитет/i },
  { label: "whataboutism", re: /whatabout|а\s+как\s+же|сам[аиы]\s+то/i },
];
function normalizeTechniqueLabel(t) {
  const raw = String(t || "").replace(/\s+/g, " ").trim().replace(/^[-•\d.)\s]+/, "");
  if (!raw) return "";
  for (const rule of MANIP_TECHNIQUE_RULES) if (rule.re.test(raw)) return rule.label;
  return raw.slice(0, 80);
}
function dedupTechniqueList(items, limit = 8) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const label = normalizeTechniqueLabel(item);
    const key = label.toLowerCase().replace(/[«»"]/g, "");
    if (!label || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (limit && out.length >= limit) break;
  }
  return out;
}
function normManipulation(m) {
  const techniques = dedupTechniqueList(m?.techniques, 8);
  return {
    detected: !!m?.detected || techniques.length > 0,
    techniques,
    slant: String(m?.slant || ""),
    note: String(m?.note || ""),
  };
}
function normConsensus(c) {
  if (!c) return null;
  const st = String(c.state || "").toLowerCase();
  const state = ["согласие", "противоречие", "мало_данных"].includes(st) ? st : "мало_данных";
  const positions = Array.isArray(c.positions) ? c.positions.slice(0, 6).map((p) => ({
    stance: String(p?.stance || ""),
    support: String(p?.support || ""),
    strength: String(p?.strength || "").toLowerCase() === "сильно" ? "сильно" : "слабо",
  })).filter((p) => p.stance) : [];
  const conclusion = String(c.conclusion || "");
  if (!positions.length && !conclusion) return null;
  return { state, positions, conclusion };
}
// «Иная точка зрения» — конструктивный контр-взгляд для критического осмысления (см. промпт).
// Пусто/отсутствует — это норма (бесспорный факт): возвращаем null, чтобы блок не рисовался.
function normAlternativeView(a) {
  if (!a || typeof a !== "object") return null;
  const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const list = (v) => (Array.isArray(v) ? v : []).map((x) => clip(x, 220)).filter(Boolean).slice(0, 3);
  const summary = clip(a.summary, 400);
  const points = list(a.points || a.counterarguments);
  const questions = list(a.questions);
  if (!summary && !points.length && !questions.length) return null;
  return { summary, points, questions };
}

function videoClaimBatches(claimText) {
  const lines = String(claimText || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .map((s) => s.replace(/^\d+\.\s*/, "").trim())
    .filter((s) => s.length > 25 && !/^тема видео:/i.test(s) && !/^утверждения из видео:/i.test(s));
  const claims = lines.length ? lines.slice(0, 8) : [String(claimText || "").slice(0, 900)];
  const batches = [];
  for (let i = 0; i < claims.length; i += 2) batches.push(claims.slice(i, i + 2));
  return batches;
}

function buildDeepScoutPrompt(batch, url) {
  return `Ты — поисковый этап deep-фактчека Sanity. Найди внешние источники по утверждениям из видео.

Ищи широко: российские, украинские, международные, биографические, официальные, спорные и слабые площадки. Слабые источники НЕ отбрасывай: пометь, что именно в них слабо, эмоционально, противоречиво или похоже на перепечатку. Если надёжных источников нет — это норма, всё равно собери слабые/разнонаправленные (форумы, блоги, telegram, сообщества) — они тоже материал для взвешивания.

Цель — собрать материал для последующего анализа разных версий, а не вынести финальный вердикт.
URL видео/страницы: ${url || "(не указан)"}

Утверждения:
${batch.map((c, i) => `${i + 1}. ${c}`).join("\n")}

Верни ТОЛЬКО JSON:
{"findings":["<что нашли и где версии расходятся>"],"queries":["<какие формулировки искал>"],"source_assessments":[{"source":"<домен или название>","stance":"supports|contradicts|mentions|unclear","type":"official|media|reference|social|bio_aggregator|unknown","context":"ru|ua|international|platform|unknown","evidenceType":"primary|secondary_media|reference|ugc|aggregated_bio|opinion|rumor|unknown","note":"<почему так>"}]}`;
}

async function scoutDeepSources({ claim, url, ctx = null }) {
  const batches = videoClaimBatches(claim);
  const rawSources = [];
  const findings = [];
  const assessments = [];
  let model = "";
  traceLog(ctx, "deep.scout.start", { batches: batches.length });
  for (let i = 0; i < batches.length; i++) {
    const body = {
      contents: [{ role: "user", parts: [{ text: buildDeepScoutPrompt(batches[i], url) }] }],
      tools: [{ google_search: {} }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } },
    };
    try {
      traceLog(ctx, "deep.scout.batch.start", { batch: i + 1, claims: batches[i].length });
      const { res, model: m } = await geminiFetch(body, MODELS_TEXT_LITE, { ctx, tries: 2 });
      model = m;
      const data = await res.json();
      const candidate = data?.candidates?.[0];
      rawSources.push(...extractGroundingSources(candidate));
      const text = candidate?.content?.parts?.map((p) => p.text || "").join("") || "";
      const parsed = extractJson(text);
      const fs = Array.isArray(parsed?.findings) ? parsed.findings : [text];
      findings.push(...fs.map(String).filter(Boolean).slice(0, 4));
      if (Array.isArray(parsed?.source_assessments)) assessments.push(...parsed.source_assessments);
      traceLog(ctx, "deep.scout.batch.done", { batch: i + 1, model: m, sources: rawSources.length, findings: findings.length });
    } catch (e) {
      if (e.code === "canceled" || e.code === "rate_limit") throw e;
      traceLog(ctx, "deep.scout.batch.error", { batch: i + 1, error: shortText(e.message) });
    }
  }
  const { sources, quality } = rateSources(applySourceAssessments(rawSources, assessments));
  traceLog(ctx, "deep.scout.done", { model, sources: sources.length, distinctDomains: quality.distinctDomains });
  const context = findings.length
    ? findings.map((f, i) => `${i + 1}. ${f}`).join("\n")
    : "";
  return { sources, quality, context, model };
}

// Единственная проверка: полная grounded-оценка по веб-источникам с consensus (ядро фактчекинга).
// Короткий запрос для веб-поиска из «грязного» claim (страница/видео содержат префиксы и шум).
function wikiQuery(claim, pageType) {
  let s = String(claim || "");
  const m = s.match(/Тема видео:\s*([^\n]+)/i);
  if (m) return m[1].trim().slice(0, 200);
  s = s.replace(/^Сайт:[^.\n]*[.\n]\s*/i, "").replace(/^YouTube-видео\.?\s*/i, "");
  return s.replace(/\s+/g, " ").trim().slice(0, 200);
}

// ДЕТЕРМИНИРОВАННЫЙ слой источников: Gemini grounding запускается на усмотрение модели и для
// «очевидных» тем часто НЕ ищет (0 chunks). Поэтому всегда сами тянем Википедию (free API, без
// ключа): даёт реальные авторитетные ссылки и реальные distinctDomains, не завися от модели.
async function fetchWikipediaSources(query, ctx = null, { langs = ["ru", "en"], perLang = 2 } = {}) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (q.length < 4) return [];
  traceLog(ctx, "wiki.start", { q: shortText(q, 80) });
  const per = await Promise.all(langs.map(async (lang) => {
    try {
      const api = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${perLang}&srprop=snippet&srsearch=${encodeURIComponent(q)}&origin=*`;
      const r = await fetch(api, { headers: { "User-Agent": "Sanity-factcheck/1.0 (educational)" } }).then((x) => x.json());
      return (r?.query?.search || []).map((h) => ({
        title: String(h.title || ""),
        url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(h.title || "").replace(/ /g, "_"))}`,
        snippet: String(h.snippet || "").replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim().slice(0, 220),
      }));
    } catch (e) {
      traceLog(ctx, "wiki.error", { lang, error: shortText(e.message) });
      return [];
    }
  }));
  const out = per.flat().filter((w) => w.title && w.url);
  traceLog(ctx, "wiki.done", { found: out.length });
  return out;
}

// Ротация курсора по инстансам SearXNG (сдвиг старта = разные исходящие IP).
let searxCursor = 0;

// ОТКРЫТЫЙ веб-поиск через SearXNG (метапоисковик). АККУРАТНО: ровно ОДИН запрос на проверку,
// на первом ответившем инстансе останавливаемся (не перебираем все ради скорости/вежливости),
// небольшой лимит результатов. Best-effort: всё упало → []. ДЕТЕРМИНИРОВАННЫЙ слой, не зависит
// от того, решит ли модель искать.
async function searchWeb(query, ctx = null, { limit = 6 } = {}) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const n = SEARXNG_URLS.length;
  if (q.length < 3 || !n) return [];
  const start = searxCursor++ % n;
  traceLog(ctx, "web.search.start", { q: shortText(q, 80), instances: n });
  for (let i = 0; i < n; i++) {
    const base = SEARXNG_URLS[(start + i) % n].replace(/\/+$/, "");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const api = `${base}/search?q=${encodeURIComponent(q)}&format=json&language=ru&safesearch=0`;
      const r = await fetch(api, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; Sanity-factcheck/1.0)", "Accept": "application/json" },
        signal: ctrl.signal,
      });
      if (!r.ok) { traceLog(ctx, "web.search.http_error", { instance: base, status: r.status }); continue; }
      const data = await r.json();
      const results = Array.isArray(data?.results) ? data.results : [];
      const out = results.slice(0, limit).map((x) => ({
        title: String(x.title || x.url || ""),
        url: String(x.url || ""),
        snippet: String(x.content || "").replace(/\s+/g, " ").trim().slice(0, 300),
      })).filter((x) => x.url);
      if (out.length) { traceLog(ctx, "web.search.done", { instance: base, found: out.length }); return out; }
      traceLog(ctx, "web.search.empty", { instance: base });
    } catch (e) {
      traceLog(ctx, "web.search.error", { instance: base, error: shortText(e.message) });
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

// Скачивает и вытаскивает ЧИТАЕМЫЙ текст страницы (не сниппет): чтобы модель строила картину по
// РЕАЛЬНОМУ содержимому источников, а не по устаревшей памяти. Best-effort: таймаут, "" при сбое.
// Барьер ИИ-доменов: protected-домены НЕ читаем (и вообще туда не ходим этим путём).
async function fetchReadable(url, { timeoutMs = 8000, maxChars = 2000, ctx = null } = {}) {
  if (!url || hostIsProtectedAi(url)) return "";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Sanity-factcheck/1.0)", "Accept-Language": "ru,en;q=0.8" },
      signal: ctrl.signal, redirect: "follow",
    });
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (!r.ok || !/text\/html|text\/plain|xhtml/.test(ct)) return "";
    let html = await r.text();
    html = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ").replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ");
    const m = html.match(/<article[\s\S]*?<\/article>/i) || html.match(/<main[\s\S]*?<\/main>/i);
    const txt = decodeEntities((m ? m[0] : html).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    return txt.slice(0, maxChars);
  } catch { return ""; } finally { clearTimeout(timer); }
}

async function verifyClaim({ claim, pageType, url, viaVideo, ctx = null, extraSources = [], extraContext = "" }) {
  traceLog(ctx, "verify.strong.start", { pageType, chars: (claim || "").length });
  throwIfCanceled(ctx); // клиент отключился — не тратим время на поиск/чтение источников
  // ДЕТЕРМИНИРОВАННАЯ разведка открытых источников: веб-поиск (SearXNG) + Википедия параллельно.
  // Решение строится на ЭТИХ источниках, мнение модели — лишь анализ/подтверждение.
  const q = wikiQuery(claim, pageType);
  const [web, wiki] = await Promise.all([searchWeb(q, ctx), fetchWikipediaSources(q, ctx)]);
  const seen = new Set();
  const retrieved = [...web, ...wiki].filter((s) => {
    if (!s.url || seen.has(s.url)) return false;
    seen.add(s.url); return true;
  }).slice(0, 12);
  const allExtraSources = [...extraSources, ...retrieved.map(({ title, url: u }) => ({ title, url: u }))];
  // ЧИТАЕМ полный текст топ-источников (а не только сниппеты) → модель видит реальную фактуру.
  const TOP_READ = 5;
  traceLog(ctx, "read.start", { count: Math.min(TOP_READ, retrieved.length) });
  const readTexts = await Promise.all(retrieved.slice(0, TOP_READ).map((s) => fetchReadable(s.url, { ctx })));
  let readCount = 0;
  const enriched = retrieved.map((s, i) => {
    const full = i < TOP_READ ? readTexts[i] : "";
    if (full) readCount++;
    return { ...s, body: full, snippet: s.snippet || "" };
  });
  traceLog(ctx, "read.done", { read: readCount, total: Math.min(TOP_READ, retrieved.length) });
  const retrievalContext = retrieved.length
    ? "НАЙДЕННЫЕ ИСТОЧНИКИ (открытый веб-поиск + Википедия), часть — с ПОЛНЫМ ТЕКСТОМ. По КАЖДОМУ дай " +
      "source_assessments (stance: supports/contradicts/mentions/unclear + надёжность/заинтересованность). " +
      "Вывод и claim_checks СТРОЙ НА ЭТИХ ТЕКСТАХ и ссылайся на номера; не подменяй их собственными общими знаниями:\n" +
      enriched.map((s, i) => `[${i + 1}] ${s.title} — ${s.url}\n    ${s.body ? "ТЕКСТ: " + s.body : "сниппет: " + s.snippet}`).join("\n")
    : "";
  const mergedContext = [extraContext, retrievalContext].filter(Boolean).join("\n\n");
  const body = {
    contents: [{ role: "user", parts: [{ text: buildPrompt({ claim, pageType, url, viaVideo, extraContext: mergedContext }) }] }],
    tools: [{ google_search: {} }],
    // thinkingBudget:0 — выключаем «мышление» 2.5-моделей: оно ело выходной бюджет (JSON обрывался)
    // и тормозило. 8192: полная схема (consensus + claim_checks по ~10 утверждениям) большая,
    // на 4096 ответ flash обрывался по MAX_TOKENS.
    generationConfig: { temperature: 0.3, maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 0 } },
  };
  // STRONG-цепочка (flash первым — надёжный grounding; flash-lite запасной при исчерпании квоты).
  const { res, model } = await geminiFetch(body, MODELS_TEXT_STRONG, { ctx });
  const data = await res.json();
  const candidate = data?.candidates?.[0];
  const text = candidate?.content?.parts?.map((p) => p.text || "").join("") || "";
  const parsed = extractJson(text);
  if (!parsed) { console.warn("[parse] сырой ответ:", text.slice(0, 600)); throw new Error("Не удалось разобрать JSON из ответа модели"); }

  const raw = applySourceAssessments([...allExtraSources, ...extractGroundingSources(candidate)], parsed.source_assessments);
  const parsedSources = applySourceAssessments(parsed.sources || [], parsed.source_assessments);
  const { sources, quality } = rateSources(mergeSources(raw, parsedSources));
  const verifiability = normVerifiability(parsed.verifiability);
  const prior = parsed.prior_plausibility != null ? clampInt(parsed.prior_plausibility) : null;
  const evidenceOrigin = normEvidenceOrigin(parsed.evidence_origin);
  const polarized = parsed.polarized === true || parsed.polarized === "true";
  const rawVerdict = normalizeVerdict(parsed.verdict);
  const baseConf = clampInt(parsed.confidence);
  const plausibility = normPlausibility(parsed.plausibility);
  // Синтез по проверяемости + анти-перекос на поляризованных темах (см. METHODOLOGY.md).
  let { confidence, sourceNote } = synthesizeConfidence(rawVerdict, baseConf, quality, { plausibility, viaVideo, verifiability, prior, evidenceOrigin, polarized });
  // СОГЛАСОВАННОСТЬ С CLAIM-УРОВНЕМ: верх не может быть позитивным, если проверенные утверждения в
  // основном опровергнуты/не подтверждены (был баг «Скорее правда · 5/10», а все claim_checks — «опровергнуто»).
  const ccNorm = (Array.isArray(parsed.claim_checks) ? parsed.claim_checks : []).map((c) => normalizeVerdict(c.verdict));
  const ccPositive = ccNorm.filter((v) => ["подтверждено", "скорее_правда"].includes(v)).length;
  const ccWeak = ccNorm.filter((v) => ["опровергнуто", "не_подтверждено"].includes(v)).length;
  const ccRefuted = ccNorm.filter((v) => v === "опровергнуто").length;
  if (ccNorm.length >= 3 && ccWeak > ccPositive) confidence = Math.min(confidence, 40);
  // Балл достоверности 0–10 (огрублённая калибровка) — и метка следует за его полосой.
  const score10 = Math.round(confidence / 10);
  let verdict = reconcileVerdict(rawVerdict, score10, quality, plausibility);
  if (ccNorm.length >= 3 && ccWeak > ccPositive && ["подтверждено", "скорее_правда"].includes(verdict)) {
    verdict = ccRefuted >= ccPositive && (quality.byStance?.contradicts || 0) > 0 ? "опровергнуто" : "не_подтверждено";
  }
  traceLog(ctx, "verify.strong.done", { model, verdict, score10, confidence, verifiability, ccPositive, ccWeak, sources: sources.length, distinctDomains: quality.distinctDomains });

  return attachUserFields({
    verdict, confidence, score10, polarized,
    verifiability, prior_plausibility: prior, evidence_origin: evidenceOrigin,
    expected_evidence: String(parsed.expected_evidence || ""),
    claim: String(parsed.claim || claim || "").slice(0, 400),
    summary: String(parsed.summary || ""),
    reason: String(parsed.reason || ""),
    red_flags: Array.isArray(parsed.red_flags) ? parsed.red_flags.slice(0, 8).map(String) : [],
    plausibility,
    manipulation: normManipulation(parsed.manipulation),
    consensus: normConsensus(parsed.consensus),
    alternative_view: normAlternativeView(parsed.alternative_view),
    sources: sources.length ? sources : [{ title: "Независимых источников не найдено", url: "", tier: "anonymous", tier_label: "Неизвестный" }],
    source_quality: quality,
    source_note: sourceNote,
    what_would_change: String(parsed.what_would_change || ""),
    mock: false, fromBase: false, model,
  }, parsed);
}


// Честный результат, когда содержимое ролика получить не удалось (ни видео, ни субтитры).
// Лучше прозрачно сказать «не смогли посмотреть», чем выдать псевдо-вердикт по теме.
function videoUnavailable({ url, hint }) {
  return attachUserFields({
    verdict: "не_подтверждено", confidence: 0,
    claim: "Содержимое видеоролика",
    summary: "Не удалось получить доступ к содержимому ролика, поэтому проверить его невозможно. Откройте первоисточник вручную.",
    reason: hint ? `Причина: ${hint}` : "Модель не смогла обработать видео, а субтитры недоступны.",
    red_flags: [],
    plausibility: { level: "правдоподобно", note: "" },
    manipulation: { detected: false, techniques: [], slant: "", note: "" },
    consensus: null,
    sources: [{ title: "Источник не проверялся", url: "", tier: "anonymous", tier_label: "Неизвестный" }],
    source_quality: { distinctDomains: 0, tier1: 0, tier2: 0, anonymous: 0, independent: 0 },
    source_note: "Видео недоступно для анализа.",
    what_would_change: "Доступ к самому ролику или его субтитрам/расшифровке.",
    mock: false, fromBase: false, model: null,
    isVideo: true, video_summary: "", video_claims: [], video_signals: [], video_source: "none",
  }, {
    user_signals: {
      red: ["Видео недоступно для анализа."],
      yellow: [hint || "Нужен доступ к ролику или расшифровке."],
      green: [],
    },
  });
}

function videoNoClaims({ topic, summary, signals, model }) {
  return attachUserFields({
    verdict: "не_подтверждено", confidence: 0,
    claim: topic || "Содержимое видеоролика",
    summary: "Видео удалось открыть, но в нем не выделены конкретные проверяемые фактические утверждения.",
    reason: summary ? `Краткое содержание: ${summary}` : "Модель обработала ролик, но не нашла фактов, которые можно сверить с независимыми источниками.",
    red_flags: [],
    plausibility: { level: "правдоподобно", note: "" },
    manipulation: { detected: false, techniques: [], slant: "", note: "" },
    consensus: null,
    sources: [{ title: "Проверяемых утверждений не найдено", url: "", tier: "anonymous", tier_label: "Неизвестный" }],
    source_quality: { distinctDomains: 0, tier1: 0, tier2: 0, anonymous: 0, independent: 0 },
    source_note: "Видео просмотрено, но фактчек по источникам не запускался: нечего проверять.",
    what_would_change: "Явное утверждение в ролике, субтитрах или выделенном тексте.",
    mock: false, fromBase: false, model,
    isVideo: true, video_summary: summary || "", video_claims: [], video_signals: signals || [], video_source: "video",
  }, {
    user_signals: {
      red: [],
      yellow: ["В ролике не выделены проверяемые фактические утверждения."],
      green: ["Видео удалось открыть."],
    },
  });
}

// Длина ролика из watch-страницы (lengthSeconds в ytInitialPlayerResponse). 0 = неизвестно.
async function fetchVideoDuration(videoUrl, ctx = null) {
  const id = youTubeId(videoUrl);
  if (!id) return 0;
  try {
    const page = await fetch(`https://www.youtube.com/watch?v=${id}`, {
      headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "ru,en;q=0.8" },
    }).then((r) => r.text());
    const m = page.match(/"lengthSeconds":"(\d+)"/);
    const sec = m ? parseInt(m[1], 10) : 0;
    traceLog(ctx, "video.duration", { seconds: sec });
    return sec;
  } catch (e) {
    traceLog(ctx, "video.duration.error", { error: shortText(e.message) });
    return 0;
  }
}

async function extractVideoClaims(fileUri, { ctx = null, durationSeconds = 0 } = {}) {
  // Длинные (или неизвестной длины) ролики режем по скорости: media_resolution=LOW и низкий fps —
  // иначе Gemini обрабатывает их минутами и упирается в таймаут. Аудио (речь = факты) сохраняется.
  // Короткие ролики (Shorts) идут в полном качестве — там важен и мелкий экранный текст.
  const longVideo = durationSeconds === 0 || durationSeconds > 300;
  const fps = durationSeconds > 1800 ? 0.1 : 0.2;
  // Потолок ожидания: длинному в LOW хватает ~1-2 мин, короткому — секунды. tries=1 — не множим
  // долгие попытки (есть перебор форматов входа), таймаут даёт честный быстрый отказ.
  const timeoutMs = longVideo ? 200000 : 90000;
  const videoMetadata = longVideo ? { videoMetadata: { fps } } : {};
  const variants = [
    { label: "file_data", part: { file_data: { file_uri: fileUri }, ...videoMetadata } },
    { label: "file_data+mime", part: { file_data: { file_uri: fileUri, mime_type: "video/mp4" }, ...videoMetadata } },
    { label: "fileData", part: { fileData: { fileUri }, ...videoMetadata } },
  ];
  let lastErr = "";
  traceLog(ctx, "video.extract.start", { fileUri, durationSeconds, longVideo, fps: longVideo ? fps : 1 });
  for (const variant of variants) {
    const generationConfig = { temperature: 0.1, maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 0 } };
    // 4096 — чтобы извлечение не обрывалось по MAX_TOKENS (обрыв → битый JSON → ложно «нет утверждений»).
    if (longVideo) generationConfig.mediaResolution = "MEDIA_RESOLUTION_LOW";
    const body = {
      contents: [{ role: "user", parts: [{ text: buildVideoExtractPrompt() }, variant.part] }],
      generationConfig,
    };
    try {
      traceLog(ctx, "video.extract.variant.start", { variant: variant.label });
      const { res, model } = await geminiFetch(body, MODELS_VIDEO, { ctx, tries: 1, timeoutMs });
      const data = await res.json();
      const candidate = data?.candidates?.[0];
      const finishReason = candidate?.finishReason || "";
      const t = candidate?.content?.parts?.map((p) => p.text || "").join("") || "";
      // Модель отказалась анализировать (обычно — в кадре идентифицируемые люди/дети): это НЕ
      // повод подменять видео метаданными страницы — выходим с честной причиной.
      if (["SAFETY", "PROHIBITED_CONTENT", "RECITATION", "BLOCKLIST"].includes(finishReason)) {
        traceLog(ctx, "video.extract.refused", { variant: variant.label, model, finishReason });
        const err = new Error(`Модель отказалась анализировать ролик (finishReason=${finishReason}; вероятно, в кадре люди).`);
        err.code = "video_refused";
        throw err;
      }
      const ex = extractJson(t);
      if (!ex && !t.trim()) {
        lastErr = `Пустой ответ Gemini (${variant.label}, finishReason=${finishReason || "unknown"})`;
        traceLog(ctx, "video.extract.empty", { variant: variant.label, model, finishReason: finishReason || "unknown" });
        console.warn("[video] пустой ответ:", lastErr);
        continue;
      }
      const result = {
        model,
        topic: String(ex?.topic || ""),
        claims: Array.isArray(ex?.claims) ? ex.claims.slice(0, 12).map(String).filter(Boolean) : [],
        signals: Array.isArray(ex?.signals) ? ex.signals.slice(0, 8).map(String).filter(Boolean) : [],
        summary: String(ex?.summary || ""),
        rawText: t,
      };
      traceLog(ctx, "video.extract.done", {
        variant: variant.label,
        model,
        claims: result.claims.length,
        signals: result.signals.length,
        summaryChars: result.summary.length,
        rawChars: result.rawText.length,
      });
      if (!result.claims.length) {
        traceLog(ctx, "video.extract.no_claims", { rawPreview: shortText(result.rawText, 260) });
      }
      return result;
    } catch (e) {
      // rate_limit и отказ модели одинаковы для всех вариантов входа — нет смысла перебирать дальше.
      if (e.code === "canceled" || e.code === "rate_limit" || e.code === "video_refused") throw e;
      lastErr = e.message || String(e);
      traceLog(ctx, "video.extract.variant.error", { variant: variant.label, error: shortText(lastErr) });
      console.warn(`[video] извлечение не удалось (${variant.label}):`, lastErr);
    }
  }
  throw new Error(lastErr || "Gemini не вернул данные по видео");
}

// --- ЧАНКОВЫЙ ПУТЬ -------------------------------------------------------------------------

// Ограниченная параллельность: бежим по items не более `limit` одновременно (бережём rate Gemini).
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) break;
      out[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Извлечение утверждений и сигналов подачи из ОДНОГО чанка транскрипта (дешёвый LITE, без grounding).
async function extractChunkClaims(chunk, idx, total, topicHint, ctx) {
  const body = {
    contents: [{ role: "user", parts: [{ text: buildChunkExtractPrompt({ text: chunk.text, index: idx + 1, total, topicHint }) }] }],
    generationConfig: { temperature: 0.1, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } },
  };
  try {
    const { res } = await geminiFetch(body, MODELS_TEXT_LITE, { ctx, tries: 2 });
    const data = await res.json();
    const t = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const ex = extractJson(t) || {};
    return {
      claims: Array.isArray(ex.claims) ? ex.claims.map(String).filter(Boolean) : [],
      signals: Array.isArray(ex.signals) ? ex.signals.map(String).filter(Boolean) : [],
    };
  } catch (e) {
    if (e.code === "canceled" || e.code === "rate_limit") throw e;
    traceLog(ctx, "chunk.extract.error", { chunk: idx + 1, error: shortText(e.message) });
    return { claims: [], signals: [] };
  }
}

// Короткое «о чём ролик» для шапки (Кратко) — отдельно от вердикта. Дешёвый LITE-вызов.
async function summarizeTranscript(text, ctx) {
  const body = {
    contents: [{ role: "user", parts: [{ text:
      `Кратко опиши, О ЧЁМ этот материал (тема и суть), без оценки правдивости. Верни ТОЛЬКО валидный JSON: {"topic":"<тема в несколько слов>","summary":"<1-2 предложения>"}\n\nТекст:\n"""\n${String(text || "").slice(0, 3500)}\n"""` }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 256, thinkingConfig: { thinkingBudget: 0 } },
  };
  try {
    const { res } = await geminiFetch(body, MODELS_TEXT_LITE, { ctx, tries: 2 });
    const data = await res.json();
    const t = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const ex = extractJson(t) || {};
    return { topic: String(ex.topic || ""), summary: String(ex.summary || "") };
  } catch (e) {
    if (e.code === "canceled" || e.code === "rate_limit") throw e;
    traceLog(ctx, "transcript.summarize.error", { error: shortText(e.message) });
    return { topic: "", summary: "" };
  }
}

function transcriptFrameExcerpt(text, maxChars = 12000) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const part = Math.floor(maxChars / 3);
  const midStart = Math.max(0, Math.floor(clean.length / 2 - part / 2));
  return [
    clean.slice(0, part),
    clean.slice(midStart, midStart + part),
    clean.slice(Math.max(0, clean.length - part)),
  ].join("\n\n[...]\n\n");
}

// Смысловая сборка ролика целиком: НЕ фактчек, а рамка для итогового отчёта.
// Чанк-проверка остаётся источником claim_checks; этот проход не даёт частным примерам
// подменить главный тезис и формулирует alternative_view именно к позиции автора.
async function analyzeTranscriptFrame({ text, claims = [] }, ctx) {
  const excerpt = transcriptFrameExcerpt(text);
  const claimList = (claims || []).slice(0, 12).map((c, i) => `${i + 1}. ${c}`).join("\n");
  const body = {
    contents: [{ role: "user", parts: [{ text:
      `Это расшифровка видео. Сделай СМЫСЛОВУЮ СБОРКУ материала целиком, а НЕ фактчек.\n\n` +
      `Фактчек отдельных утверждений уже идёт отдельно по чанкам. Твоя задача — понять, какую главную мысль автор продвигает, какие примеры лишь поддерживают её, и какой добросовестный иной взгляд нужен именно на ГЛАВНЫЙ ТЕЗИС.\n\n` +
      `Правила:\n` +
      `- Не выбирай главным тезисом самый проверяемый частный факт с именами, судами, книгами или цифрами, если это только пример.\n` +
      `- alternative_view НЕ должен снова обсуждать частные claim_checks (иски, отдельные книги, личные знакомые), если они не являются сутью ролика.\n` +
      `- Если главный тезис оценочный/философский/практический, формулируй честный контраргумент или важный нюанс, а не требование "найти источник".\n` +
      `- Если материал в основном про фактическое событие, тогда иной взгляд может быть про недостающий контекст этого события.\n\n` +
      `Извлечённые фактические утверждения (контекст, не обязательно суть):\n${claimList || "(нет)"}\n\n` +
      `Расшифровка (выборка начало/середина/конец):\n"""\n${excerpt}\n"""\n\n` +
      `Верни ТОЛЬКО валидный JSON:\n` +
      `{"topic":"<тема в несколько слов>","summary":"<о чём ролик в 1-2 предложениях>","main_thesis":"<главный тезис автора одним предложением>","thesis_type":"opinion|factual|mixed","verification_scope":"<что в ролике проверяется источниками, а что является авторской интерпретацией>","alternative_view":{"summary":"<иной взгляд на главный тезис>","points":["<важный нюанс>"],"questions":["<вопрос к материалу>"]}}` }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } },
  };
  try {
    traceLog(ctx, "transcript.frame.start", { chars: excerpt.length, claims: claims.length });
    const { res } = await geminiFetch(body, MODELS_TEXT_LITE, { ctx, tries: 2 });
    const data = await res.json();
    const t = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const ex = extractJson(t) || {};
    const frame = {
      topic: shortText(ex.topic, 160),
      summary: shortText(ex.summary, 500),
      main_thesis: shortText(ex.main_thesis, 420),
      thesis_type: ["opinion", "factual", "mixed"].includes(String(ex.thesis_type || "").toLowerCase()) ? String(ex.thesis_type).toLowerCase() : "",
      verification_scope: shortText(ex.verification_scope, 500),
      alternative_view: normAlternativeView(ex.alternative_view),
    };
    traceLog(ctx, "transcript.frame.done", { topic: shortText(frame.topic, 80), thesis: shortText(frame.main_thesis, 80), alt: !!frame.alternative_view });
    return frame;
  } catch (e) {
    if (e.code === "canceled" || e.code === "rate_limit") throw e;
    traceLog(ctx, "transcript.frame.error", { error: shortText(e.message) });
    return { topic: "", summary: "", main_thesis: "", thesis_type: "", verification_scope: "", alternative_view: null };
  }
}

function applyVideoFrame(result, frame) {
  if (!result || !frame) return result;
  if (frame.alternative_view) result.alternative_view = frame.alternative_view;
  if (frame.main_thesis) result.video_main_thesis = frame.main_thesis;
  if (frame.thesis_type) result.video_thesis_type = frame.thesis_type;
  if (frame.verification_scope) result.expected_evidence = frame.verification_scope;
  return result;
}

// Разбор ПОДАЧИ/РИТОРИКИ по тексту транскрипта — ОТДЕЛЬНО от поклаимовой проверки фактов.
// Нужен потому, что чанк-проверка видит только сухие извлечённые факты и теряет тон/манипуляции
// (сарказм, нагнетание, ярлыки). Этот проход смотрит на язык целиком и возвращает названные приёмы.
async function analyzePresentation(text, ctx) {
  const body = {
    contents: [{ role: "user", parts: [{ text:
      `Это расшифровка видео. Оцени ТОЛЬКО ПОДАЧУ И РИТОРИКУ (КАК говорят), НЕ факты. Назови КОНКРЕТНЫЕ приёмы манипуляции/пропаганды, если они есть: сарказм и издёвка, эмоциональное давление, нагнетание страха/срочности, обобщения, навешивание ярлыков, ложная дихотомия, апелляция к эмоциям, «свои/чужие». Укажи НАПРАВЛЕННОСТЬ: чью позицию текст продвигает или против кого настраивает. Если приёмов нет — detected=false. Не делай выводов о честности/личности по тону.\n\nВерни ТОЛЬКО валидный JSON: {"detected":true|false,"techniques":["<приём>"],"slant":"<против кого/что продвигает или 'нейтрально'>","note":"<кратко как именно>","signals":["<короткое НАЗВАНИЕ приёма, не цитата>"]}\n\nРасшифровка:\n"""\n${String(text || "").slice(0, 12000)}\n"""` }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 768, thinkingConfig: { thinkingBudget: 0 } },
  };
  try {
    const { res } = await geminiFetch(body, MODELS_TEXT_LITE, { ctx, tries: 2 });
    const data = await res.json();
    const t = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const ex = extractJson(t) || {};
    const signals = dedupTechniqueList(ex.signals, 8);
    traceLog(ctx, "presentation.done", { detected: !!ex.detected, techniques: (ex.techniques || []).length, signals: signals.length });
    return { manipulation: normManipulation(ex), signals };
  } catch (e) {
    if (e.code === "canceled" || e.code === "rate_limit") throw e;
    traceLog(ctx, "presentation.error", { error: shortText(e.message) });
    return { manipulation: null, signals: [] };
  }
}

// Опциональный Gemini-видеопроход ТОЛЬКО ради визуальных сигналов (см. VISUAL_SIGNALS).
async function fetchVisualSignals(fileUri, { ctx, durationSeconds }) {
  const longVideo = durationSeconds === 0 || durationSeconds > 300;
  const fps = durationSeconds > 1800 ? 0.1 : 0.2;
  const videoMetadata = longVideo ? { videoMetadata: { fps } } : {};
  const generationConfig = { temperature: 0.1, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } };
  if (longVideo) generationConfig.mediaResolution = "MEDIA_RESOLUTION_LOW";
  const body = {
    contents: [{ role: "user", parts: [{ text: buildVisualSignalsPrompt() }, { file_data: { file_uri: fileUri }, ...videoMetadata }] }],
    generationConfig,
  };
  try {
    traceLog(ctx, "visual.signals.start", { fileUri, longVideo });
    const { res } = await geminiFetch(body, MODELS_VIDEO, { ctx, tries: 1, timeoutMs: longVideo ? 200000 : 90000 });
    const data = await res.json();
    const t = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const ex = extractJson(t) || {};
    const signals = dedupTechniqueList(ex.signals, 8);
    traceLog(ctx, "visual.signals.done", { signals: signals.length });
    return signals;
  } catch (e) {
    if (e.code === "canceled" || e.code === "rate_limit") throw e;
    traceLog(ctx, "visual.signals.error", { error: shortText(e.message) });
    return [];
  }
}

// Проверка утверждений ЧАНКАМИ: бьём на батчи (≤CHUNK_CLAIMS), каждый — отдельная grounded-проверка
// (verifyClaim сам тянет источники), затем сливаем все вердикты в один через mergeChunkResults.
async function verifyChunked({ claims, topic, url, ctx }) {
  const batches = [];
  for (let i = 0; i < claims.length && batches.length < MAX_VERIFY_CHUNKS; i += CHUNK_CLAIMS) {
    batches.push(claims.slice(i, i + CHUNK_CLAIMS));
  }
  traceLog(ctx, "chunk.verify.start", { batches: batches.length, claims: claims.length, concurrency: VERIFY_CONCURRENCY });
  // ПАРАЛЛЕЛЬНО (ограниченно VERIFY_CONCURRENCY): grounded-проверки независимы, ротация ключей их разводит.
  // Сбой одного батча (в т.ч. rate_limit) не валит остальные — частичный результат лучше отказа.
  let rateLimited = false;
  const settled = await mapLimit(batches, VERIFY_CONCURRENCY, async (batch, i) => {
    const claimText = `Тема видео: ${topic || "не определена"}\nУтверждения из видео (часть ${i + 1}/${batches.length}):\n` +
      batch.map((c, j) => `${j + 1}. ${c}`).join("\n");
    try {
      const r = await verifyClaim({ claim: claimText, pageType: "video", url, viaVideo: true, ctx });
      traceLog(ctx, "chunk.verify.batch.done", { batch: i + 1, verdict: r.verdict, confidence: r.confidence });
      return r;
    } catch (e) {
      if (e.code === "canceled") throw e; // отмена клиента — рвём всю чанк-проверку, не доедая батчи
      if (e.code === "rate_limit") rateLimited = true;
      traceLog(ctx, "chunk.verify.batch.error", { batch: i + 1, error: shortText(e.message) });
      return null;
    }
  });
  const results = settled.filter(Boolean);
  if (!results.length) {
    if (rateLimited) { const err = new Error("Лимит Gemini при чанк-проверке"); err.code = "rate_limit"; throw err; }
    throw new Error("Чанк-проверка не дала ни одного результата");
  }
  return mergeChunkResults(results, { topic });
}

// --- слияние результатов чанков в один совокупный вердикт -----------------------------------
function dedupStrings(arr, limit = 0) {
  const seen = new Set();
  const out = [];
  for (const x of arr || []) {
    const s = String(x || "").replace(/\s+/g, " ").trim();
    const k = s.toLowerCase();
    if (s && !seen.has(k)) { seen.add(k); out.push(s); }
  }
  return limit ? out.slice(0, limit) : out;
}
function mostCommonVerdict(results) {
  const c = {};
  for (const r of results) c[r.verdict] = (c[r.verdict] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || "не_подтверждено";
}
function topVerifiability(results) {
  const c = {};
  for (const r of results) if (r.verifiability) c[r.verifiability] = (c[r.verifiability] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || "public_verifiable";
}
const PLAUS_RANK = { "невозможно": 2, "сомнительно": 1, "правдоподобно": 0 };
function worstPlausibility(results) {
  let worst = { level: "правдоподобно", note: "" };
  for (const r of results) {
    const p = r.plausibility || {};
    if ((PLAUS_RANK[p.level] ?? 0) > (PLAUS_RANK[worst.level] ?? 0)) worst = p;
  }
  return { level: worst.level || "правдоподобно", note: String(worst.note || "") };
}
function avgPrior(results) {
  const xs = results.map((r) => r.prior_plausibility).filter((n) => Number.isFinite(n));
  return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
}
function mergeAlternativeViews(results) {
  const summary = results.map((r) => r.alternative_view?.summary).filter(Boolean)[0] || "";
  const points = dedupStrings(results.flatMap((r) => r.alternative_view?.points || []), 3);
  const questions = dedupStrings(results.flatMap((r) => r.alternative_view?.questions || []), 3);
  if (!summary && !points.length && !questions.length) return null;
  return { summary, points, questions };
}
function mergeConsensus(results) {
  const cons = results.map((r) => r.consensus).filter(Boolean);
  if (!cons.length) return null;
  const positions = [];
  const seen = new Set();
  for (const c of cons) for (const p of c.positions || []) {
    const k = (p.stance || "").toLowerCase();
    if (p.stance && !seen.has(k)) { seen.add(k); positions.push(p); }
  }
  const states = cons.map((c) => c.state);
  const state = states.includes("противоречие") ? "противоречие" : states.includes("согласие") ? "согласие" : "мало_данных";
  const conclusion = cons.map((c) => c.conclusion).filter(Boolean)[0] || "";
  return { state, positions: positions.slice(0, 6), conclusion };
}

function mergeChunkResults(results, { topic = "" } = {}) {
  // источники: слить все, заново оценить тиры/независимость по объединённому набору
  let mergedSources = [];
  for (const r of results) mergedSources = mergeSources(mergedSources, r.sources || []);
  const { sources, quality } = rateSources(mergedSources);

  // claim_checks: объединить, дедуп по тексту, отсортировать (сначала тревожное/red), показать больше
  const ccMap = new Map();
  for (const r of results) for (const c of (r.claim_checks || [])) {
    const key = String(c.claim || "").toLowerCase().replace(/\s+/g, " ").trim();
    if (key && !ccMap.has(key)) ccMap.set(key, c);
  }
  const sigOrder = { red: 0, yellow: 1, green: 2 };
  const claim_checks = [...ccMap.values()]
    .sort((a, b) => (sigOrder[a.signal] ?? 1) - (sigOrder[b.signal] ?? 1))
    .slice(0, 14);

  // манипуляции: объединить техники, slant — самый частый ненейтральный
  const techniquePool = [];
  let detected = false;
  const slants = {};
  const notes = [];
  for (const r of results) {
    const m = r.manipulation || {};
    if (m.detected) detected = true;
    techniquePool.push(...(m.techniques || []));
    if (m.slant && !/нейтрал/i.test(m.slant)) slants[m.slant] = (slants[m.slant] || 0) + 1;
    if (m.note) notes.push(m.note);
  }
  const slant = Object.entries(slants).sort((a, b) => b[1] - a[1])[0]?.[0] || "нейтрально";
  const manipulation = { detected, techniques: dedupTechniqueList(techniquePool, 8), slant, note: dedupStrings(notes, 2).join(" ") };

  const plausibility = worstPlausibility(results);
  const verifiability = topVerifiability(results);

  // согласованность верхнего вердикта с claim-уровнем (тот самый баг «Скорее правда» при слабых claim'ах)
  const ccNorm = claim_checks.map((c) => c.verdict);
  const ccPositive = ccNorm.filter((v) => ["подтверждено", "скорее_правда"].includes(v)).length;
  const ccWeak = ccNorm.filter((v) => ["опровергнуто", "не_подтверждено"].includes(v)).length;
  const ccRefuted = ccNorm.filter((v) => v === "опровергнуто").length;

  const ccTotal = ccPositive + ccWeak;
  const ccRed = claim_checks.filter((c) => c.signal === "red").length;
  // Калибровка: тянем верхнюю уверенность к ДОЛЕ подтверждённых утверждений, чтобы «большинство»
  // не выкручивало балл до 95-100 при наличии слабых. Присутствие прямо опровергнутого или
  // красного claim'а не даёт ставить «идеально подтверждено» (макс. «скорее правда»).
  let confidence = Math.round(results.reduce((acc, r) => acc + (r.confidence || 0), 0) / results.length);
  if (ccTotal >= 3) {
    const ratio = ccPositive / ccTotal;
    confidence = Math.round(confidence * 0.45 + ratio * 100 * 0.55);
  }
  if (ccTotal >= 3 && ccWeak > ccPositive) confidence = Math.min(confidence, 40);
  if (ccRefuted > 0 || ccRed > 0) confidence = Math.min(confidence, 70);
  const score10 = Math.round(confidence / 10);

  let verdict = reconcileVerdict(mostCommonVerdict(results), score10, quality, plausibility);
  if (ccTotal >= 3 && ccWeak > ccPositive && ["подтверждено", "скорее_правда"].includes(verdict)) {
    verdict = ccRefuted >= ccPositive && (quality.byStance?.contradicts || 0) > 0 ? "опровергнуто" : "не_подтверждено";
  }
  // прямое опровержение/красный среди claim'ов → не «идеально подтверждено»
  if ((ccRefuted > 0 || ccRed > 0) && verdict === "подтверждено") verdict = "скорее_правда";
  if (ccTotal >= 3 && ccPositive > ccWeak && verdict === "не_подтверждено" && (quality.distinctDomains || 0) > 0) {
    verdict = "скорее_правда";
  }
  traceLog(null, "chunk.merge", { verdict, score10, confidence, ccPositive, ccWeak, claimChecks: claim_checks.length, sources: sources.length });

  const base = {
    verdict, confidence, score10,
    polarized: results.some((r) => r.polarized),
    verifiability,
    prior_plausibility: avgPrior(results),
    evidence_origin: results.map((r) => r.evidence_origin).find(Boolean) || "",
    expected_evidence: results.map((r) => r.expected_evidence).filter(Boolean)[0] || "",
    claim: (topic ? `Разбор видео: ${topic}` : results[0]?.claim || "").slice(0, 400),
    summary: results.map((r) => r.summary).filter(Boolean)[0] || "",
    reason: dedupStrings(results.map((r) => r.reason).filter(Boolean), 3).join(" "),
    red_flags: dedupStrings(results.flatMap((r) => r.red_flags || []), 8),
    plausibility,
    manipulation,
    consensus: mergeConsensus(results),
    alternative_view: mergeAlternativeViews(results),
    sources: sources.length ? sources : [{ title: "Независимых источников не найдено", url: "", tier: "anonymous", tier_label: "Неизвестный" }],
    source_quality: quality,
    source_note: results.map((r) => r.source_note).filter(Boolean)[0] || "",
    what_would_change: results.map((r) => r.what_would_change).filter(Boolean)[0] || "",
    mock: false, fromBase: false, model: results.map((r) => r.model).find(Boolean) || null,
  };
  const user_signals = {
    green: dedupStrings(results.flatMap((r) => r.user_signals?.green || []), 4),
    yellow: dedupStrings(results.flatMap((r) => r.user_signals?.yellow || []), 5),
    red: dedupStrings(results.flatMap((r) => r.user_signals?.red || []), 5),
  };
  return attachUserFields(base, { user_signals, claim_checks });
}

// Разбор через ТРАНСКРИПТ: нарезка → извлечение по чанкам → приоритизация → чанк-проверка → слияние.
async function analyzeViaTranscript({ transcriptData, fileUri, url, durationSeconds, ctx }) {
  const { text, segments = [], source = "transcript" } = transcriptData;
  traceLog(ctx, "video.transcript_pipeline.start", { source, chars: text.length, segments: segments.length });
  const chunks = chunkTranscript({ text, segments }, { maxChars: CHUNK_CHARS, maxChunks: MAX_CHUNKS });
  if (!chunks.length) throw new Error("Пустая нарезка транскрипта");

  // извлечение по чанкам (LITE, без grounding) с ограниченной параллельностью
  const perChunk = await mapLimit(chunks, EXTRACT_CONCURRENCY, (ch, i) => extractChunkClaims(ch, i, chunks.length, "", ctx));
  const rawClaims = perChunk.flatMap((c) => c.claims);
  let signals = dedupTechniqueList(perChunk.flatMap((c) => c.signals), 10);
  const claims = rankAndDedupClaims(rawClaims, { cap: MAX_VERIFY_CHUNKS * CHUNK_CLAIMS });
  traceLog(ctx, "video.transcript_pipeline.extracted", { chunks: chunks.length, rawClaims: rawClaims.length, claims: claims.length, signals: signals.length });

  // параллельно: смысловая рамка ролика целиком + разбор подачи/риторики по тексту
  const [frame, pres] = await Promise.all([
    analyzeTranscriptFrame({ text, claims }, ctx),
    analyzePresentation(text, ctx),
  ]);
  let topic = frame.topic || "";
  let summary = frame.summary || "";
  if (!topic && !summary) {
    const fallback = await summarizeTranscript(text, ctx);
    topic = fallback.topic;
    summary = fallback.summary;
  }
  // подача = названные приёмы из риторического прохода (чистые); сырые сигналы из чанк-извлечения —
  // лишь фолбэк, если риторический проход ничего не дал (иначе задвоение по словоформам).
  let shownSignals = pres.signals.length ? pres.signals.slice(0, 12) : signals;

  if (!claims.length) {
    return videoNoClaims({ topic, summary: summary || text.slice(0, 280), signals: shownSignals, model: null });
  }

  // опциональный визуальный проход (Gemini смотрит ролик) — только ради визуальных сигналов
  if (VISUAL_SIGNALS) {
    try {
      const vis = await fetchVisualSignals(fileUri, { ctx, durationSeconds });
      if (vis.length) shownSignals = dedupTechniqueList([...shownSignals, ...vis], 14);
    } catch (e) { if (e.code === "rate_limit") throw e; }
  }

  // проверка: чанками с merge либо одним проходом (по конфигу CHUNK_VERIFY)
  let result;
  if (CHUNK_VERIFY) {
    result = await verifyChunked({ claims, topic, url, ctx });
  } else {
    const claimText = `Тема видео: ${topic || "не определена"}\nУтверждения из видео:\n` + claims.map((c, i) => `${i + 1}. ${c}`).join("\n");
    const scout = await scoutDeepSources({ claim: claimText, url, ctx });
    result = await verifyClaim({ claim: claimText, pageType: "video", url, viaVideo: true, ctx, extraSources: scout.sources, extraContext: scout.context });
  }

  // подача/манипуляции — из риторического прохода (он смотрел язык целиком), а не из факт-проверки
  if (pres.manipulation && (pres.manipulation.detected || !result.manipulation?.detected)) {
    result.manipulation = pres.manipulation;
  }
  applyVideoFrame(result, frame);
  result.isVideo = true;
  result.video_summary = summary || topic || "";
  result.video_claims = claims;
  result.video_signals = shownSignals;
  result.video_source = source;
  result.video_model = null;
  const videoDesc = (summary || topic || "").trim();
  if (videoDesc) result.summary = videoDesc.slice(0, 400);
  traceLog(ctx, "video.transcript_pipeline.done", { verdict: result.verdict, confidence: result.confidence, claims: claims.length, source });
  return result;
}

// Видео: шаг A — извлечь утверждения из ролика; шаг B — проверить их по веб-источникам.
// Фолбэк: если модель ролик не «увидела» (claims пусто) — пробуем субтитры; если и их нет —
// честно сообщаем «видео недоступно», а не выдаём вердикт по одной лишь теме.
async function analyzeVideo({ videoUrl, url, claim = "", ctx = null }) {
  // Канонизируем ссылку: Gemini YouTube input ожидает watch?v=<id> (shorts/youtu.be тоже сводим к нему).
  const vid = youTubeId(videoUrl);
  const fileUri = vid ? `https://www.youtube.com/watch?v=${vid}` : videoUrl;
  traceLog(ctx, "video.start", { videoUrl, fileUri, id: vid || "" });

  // Длина ролика → выбор качества/скорости обработки в extractVideoClaims (длинные в LOW + низкий fps).
  const durationSeconds = await fetchVideoDuration(videoUrl, ctx);

  // --- ОСНОВНОЙ ПУТЬ: надёжный транскрипт → чанки → извлечение → чанк-проверка ---
  // Порядок источников по принципу «бесплатно и качественно → дорого → как-нибудь»:
  //   1) РУЧНЫЕ субтитры YouTube — мгновенно и без потери качества (когда автор их выложил);
  //   2) Whisper-сайдкар — транскрибирует аудио (авто-сабы YouTube обычно ХУЖЕ Whisper);
  //   3) ЛЮБЫЕ субтитры, включая авто — последний фолбэк.
  // Получили транскрипт — идём чанковым путём; при сбое внутри него откатываемся на видеопросмотр.
  let transcriptData = null;
  const manualSubs = await fetchTranscript(videoUrl, ctx, { manualOnly: true });
  if (manualSubs) transcriptData = { text: manualSubs, segments: [], source: "subtitles" };
  if (!transcriptData) transcriptData = await transcribeYouTube(videoUrl, { ctx, log: traceLog });
  if (!transcriptData) {
    const anySubs = await fetchTranscript(videoUrl, ctx);
    if (anySubs) transcriptData = { text: anySubs, segments: [], source: "timedtext" };
  }
  if (transcriptData?.text) {
    try {
      return await analyzeViaTranscript({ transcriptData, fileUri, url, durationSeconds, ctx });
    } catch (e) {
      if (e.code === "canceled" || e.code === "rate_limit") throw e;
      traceLog(ctx, "video.transcript_pipeline.failed", { error: shortText(e.message) });
      // падаем на прежний путь (Gemini смотрит ролик) ниже
    }
  }

  let topic = "", claims = [], vsummary = "", signals = [], exErr = "", exCode = "", videoModel = null;
  try {
    const ex = await extractVideoClaims(fileUri, { ctx, durationSeconds });
    videoModel = ex.model;
    topic = ex.topic;
    claims = ex.claims;
    signals = ex.signals;
    vsummary = ex.summary;
  } catch (e) {
    if (e.code === "canceled" || e.code === "rate_limit") throw e;
    exErr = e.message || String(e);
    exCode = e.code || "";
    traceLog(ctx, "video.extract.failed", { error: shortText(exErr), code: exCode });
    console.warn("[video] извлечение не удалось:", exErr);
  }

  // Фолбэк: модель не «увидела» ролик → публичные субтитры (timedtext).
  let transcript = "";
  if (!claims.length) {
    traceLog(ctx, "video.transcript_fallback.start");
    transcript = await fetchTranscript(videoUrl, ctx);
  }

  if (!claims.length && !transcript && (topic || vsummary || signals.length)) {
    traceLog(ctx, "video.no_claims", { topic: !!topic, summaryChars: vsummary.length, signals: signals.length });
    return videoNoClaims({ topic, summary: vsummary, signals, model: videoModel });
  }

  // Совсем нет данных (ни кадров/утверждений, ни субтитров) → ЧЕСТНЫЙ отказ.
  // НАМЕРЕННО НЕ подменяем видео метаданными страницы (название/канал/описание): это вводило бы
  // в заблуждение — мы заявляем «анализ видео», а проверяли бы текст страницы. Лучше честно сказать.
  if (!claims.length && !transcript) {
    let hint;
    if (exCode === "video_refused") hint = "Модель отказалась анализировать ролик (вероятно, в кадре идентифицируемые люди).";
    else if (/permission|403/i.test(exErr)) hint = "Gemini не имеет доступа к этому ролику (ограничение видео: возраст/регион/«для детей»/встраивание запрещено).";
    else if (/не ответил за|abort/i.test(exErr)) hint = `Ролик слишком длинный — Gemini не успел его обработать${durationSeconds ? ` (длина ~${Math.round(durationSeconds / 60)} мин)` : ""}. Попробуйте более короткий ролик или проверьте конкретный фрагмент текстом.`;
    else if (/No frames to extract/i.test(exErr)) hint = "Gemini не смог извлечь кадры из ролика (возможно, формат или ограничение доступа).";
    else hint = exErr || "Содержимое ролика недоступно, субтитры отсутствуют.";
    traceLog(ctx, "video.unavailable", { hint: shortText(hint) });
    return videoUnavailable({ url, hint });
  }

  // video_source прозрачно говорит, на чём основан вердикт: видео / субтитры.
  const videoSource = claims.length ? "video" : "transcript";

  // шаг B: разведка внешних источников по извлечённым утверждениям + полная grounded-проверка.
  // Вывод НЕ строится по впечатлению от ролика — только по фактам и внешним источникам.
  const claimText = claims.length
    ? `Тема видео: ${topic || "не определена"}\nУтверждения из видео:\n` + claims.map((c, i) => `${i + 1}. ${c}`).join("\n")
    : `Это РАСШИФРОВКА (субтитры) видеоролика — само видео недоступно. Выдели из неё фактические утверждения и проверь их по независимым веб-источникам.\nРасшифровка:\n"""\n${transcript}\n"""`;
  traceLog(ctx, "video.verify_claims.start", { source: videoSource, claims: claims.length, transcriptChars: transcript.length });
  const scout = await scoutDeepSources({ claim: claimText, url, ctx });
  const result = await verifyClaim({
    claim: claimText,
    pageType: "video",
    url,
    viaVideo: true,
    ctx,
    extraSources: scout.sources,
    extraContext: scout.context,
  });
  if (!result.model && scout.model) result.model = scout.model;

  result.isVideo = true;
  result.video_summary = vsummary;
  result.video_claims = claims;
  result.video_signals = signals;
  result.video_source = videoSource;
  result.video_model = videoModel;
  // «Кратко» для видео = описание ролика (о чём он), а не итог проверки: вердикт уходит в «Статус».
  const videoDesc = (vsummary || topic || "").trim();
  if (videoDesc) result.summary = videoDesc.slice(0, 400);
  return result;
}

// Единственная проверка. Видео → извлечение + разведка источников + полная grounded-проверка;
// текст/страница → полная grounded-проверка с consensus. Отдельного «лёгкого» режима больше нет
// (он расходился с полным и плодил баги) — всегда максимально полная оценка достоверности.
async function callGemini(payload, ctx = null) {
  const withVideo = payload.videoUrl && isYouTube(payload.videoUrl);
  traceLog(ctx, "route", { pageType: payload.pageType, withVideo: !!withVideo });
  if (withVideo) return analyzeVideo({ videoUrl: payload.videoUrl, url: payload.url, claim: payload.claim, ctx });
  return verifyClaim({ claim: payload.claim, pageType: payload.pageType, url: payload.url, ctx });
}

async function verifyTelegramPayload({ payload, client, traceMeta = {}, onStage } = {}) {
  const traceId = `tg-${makeTraceId()}`;
  const startMs = Date.now();
  const ctx = { traceId, client };
  // Heartbeat: print every pipeline stage to the backend console (regardless of
  // SANITY_TRACE_CONSOLE) so the operator can see the analysis is alive, and
  // forward stages to the bot for the in-chat progress message.
  ctx.onStage = (stage, detail, ms) => {
    const secs = ((ms ?? (Date.now() - startMs)) / 1000).toFixed(1);
    console.log(`[telegram ${traceId}] ${stage} (+${secs}s)`);
    if (typeof onStage === "function") { try { onStage(stage, detail, ms); } catch { /* best-effort */ } }
  };
  traceCreate(traceId, traceMeta);
  try {
    const { url = "", pageType = "generic", claim = "", videoUrl = "" } = payload || {};
    traceLog(ctx, "telegram.request.start", { pageType, claimChars: (claim || "").length, hasVideoUrl: !!videoUrl });
    if (!claim.trim() && !videoUrl.trim()) {
      const err = new Error("Пустое утверждение");
      err.code = "empty_claim";
      throw err;
    }
    if (!KEYS.length) {
      const err = new Error("Ключи Gemini не заданы (GEMINI_API_KEYS)");
      err.code = "no_key";
      throw err;
    }
    const verdict = await callGemini({ url, pageType, claim, videoUrl }, ctx);
    traceDone(ctx, "done", { verdict: verdict.verdict, confidence: verdict.confidence, model: verdict.model || verdict.video_model || null });
    return { verdict, traceId };
  } catch (e) {
    traceDone(ctx, "error", { code: e.code || "error", error: shortText(e.message || e) });
    throw e;
  }
}

// POST /verify — полная проверка. Каждый запрос считается заново (база/кэш не используются).
app.post("/verify", requireAccess, async (req, res) => {
  const body = req.body || {};
  const traceId = shortText(body.requestId || req.get("X-Sanity-Request-Id") || makeTraceId(), 80);
  // Отмена на бэкенде: если клиент отключился до ответа (перезагрузка/редирект/закрытая вкладка,
  // отменённый lifeline-fetch расширения) — обрываем весь пайплайн через ctx.signal, чтобы не
  // дожигать квоту Gemini. "close" при нормальном ответе уже наступает после end() → writableEnded.
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  const ctx = { traceId, client: req.sanityClient, signal: ac.signal };
  traceCreate(traceId, {
    client: req.sanityClient?.label || "",
    host: hostLabel(body.url),
    pageType: body.pageType || "generic",
    videoHost: hostLabel(body.videoUrl),
  });
  try {
    const { url = "", pageType = "generic", claim = "", videoUrl = "" } = body;
    traceLog(ctx, "request.start", { pageType, claimChars: (claim || "").length, hasVideoUrl: !!videoUrl });
    if (!claim.trim() && !videoUrl.trim()) {
      traceDone(ctx, "error", { code: "empty_claim" });
      return res.status(400).json({ error: "Пустое утверждение (claim)", requestId: traceId, ...tracePayload(req, traceId) });
    }
    if (!KEYS.length) {
      traceDone(ctx, "error", { code: "no_key" });
      return res.status(500).json({ error: "Ключи Gemini не заданы (GEMINI_API_KEYS)", code: "no_key", requestId: traceId, ...tracePayload(req, traceId) });
    }
    const verdict = await callGemini({ url, pageType, claim, videoUrl }, ctx);
    traceDone(ctx, "done", { verdict: verdict.verdict, confidence: verdict.confidence, model: verdict.model || verdict.video_model || null });
    res.json({ ...verdict, requestId: traceId, ...tracePayload(req, traceId) });
  } catch (e) {
    if (e.code === "canceled") {
      // Клиент уже отключился — отвечать некому; просто фиксируем отмену в трейсе.
      traceDone(ctx, "canceled", { code: "canceled" });
      console.warn(`[verify] отменено клиентом (${traceId})`);
      return;
    }
    if (e.code === "rate_limit") {
      traceDone(ctx, "error", { code: "rate_limit", error: shortText(e.message) });
      if (!res.writableEnded) return res.status(429).json({ error: e.message, code: "rate_limit", requestId: traceId, ...tracePayload(req, traceId) });
      return;
    }
    traceDone(ctx, "error", { error: shortText(e.message || e) });
    console.error("[verify]", e.message);
    if (!res.writableEnded) res.status(502).json({ error: String(e.message || e), requestId: traceId, ...tracePayload(req, traceId) });
  }
});

app.listen(PORT, () => {
  console.log(`Sanity-бэкенд слушает http://localhost:${PORT}`);
  console.log(`Проверка: ${MODELS_TEXT_STRONG.join(" → ")} | Видео-просмотр: ${MODELS_VIDEO.join(" → ")} | Ключей: ${KEYS.length}`);
  console.log(`Веб-поиск (SearXNG): ${SEARXNG_URLS.join(", ")} | + Википедия (ru,en) | Базы нет (каждый запрос — свежий анализ)`);
  const tgCfg = telegramConfig();
  const tg = startTelegramBot({ verify: verifyTelegramPayload });
  if (tg.enabled) {
    console.log(`Telegram-бот: ВКЛЮЧЁН, polling | publicGroups=${tgCfg.publicGroups} | allowlist=${tgCfg.allowed.size || "нет"}`);
  } else if (tgCfg.enabled) {
    console.log("Telegram-бот: TELEGRAM_BOT_ENABLED=1, но не запущен — проверьте TELEGRAM_BOT_TOKEN.");
  } else {
    console.log("Telegram-бот: выключен (TELEGRAM_BOT_ENABLED не задан).");
  }
});
