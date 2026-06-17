// Sanity — бэкенд
//
// Эндпоинты:
//   POST /verify  — полная проверка через Gemini + Google Search grounding.
//   GET  /        — живость сервиса.
//
// Базы/кэша НЕТ намеренно: каждый запрос — свежий анализ (нет хранилища, которое можно
// взломать или отравить; нет устаревших вердиктов). Ключ: env GEMINI_API_KEYS.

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
   НО для проверяемо-истинного, бесспорного факта (вода кипит при 100 °C, Москва — столица РФ) НЕ
   выдумывай ложных «контраргументов» ради баланса — ложная симметрия сама по себе манипуляция;
   тогда оставь alternative_view пустым.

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

Верни ТОЛЬКО валидный JSON (без markdown, без пояснений вокруг). Будь ЛАКОНИЧЕН: claim_checks — максимум 6 самых важных утверждений, consensus.positions — максимум 4, alternative_view.points и .questions — максимум по 3; reason/summary/expected_evidence короткими фразами, чтобы ответ поместился целиком. Схема:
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

ВАЖНО про формат: claims и signals — это массивы КОРОТКИХ ПЛОСКИХ СТРОК (одно утверждение = одна строка). НЕ добавляй таймкоды, НЕ оборачивай в объекты {start,end,...}, НЕ вкладывай массивы. Максимум 10 claims. Будь лаконичен, чтобы ответ поместился целиком.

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Запрос одной парой (модель + ключ) с ретраями на временные сбои (503/сетевые).
// На 429 кидает RateLimitError — сигнал верхнему уровню взять следующий ключ/модель.
async function geminiFetchOne(body, model, key, { tries = 3, timeoutMs = 0, ctx = null } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    let res;
    // Свой AbortController с таймаутом: undici по умолчанию рубит запрос на 300с
    // («fetch failed») и НЕ даёт это контролировать — для видео это бьёт по длинным роликам.
    // Сами ставим осмысленный потолок и чистим таймер ДО чтения тела (иначе abort оборвёт body).
    const ctrl = timeoutMs ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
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
    } catch (e) { // сетевой сбой или наш таймаут (abort)
      const aborted = e?.name === "AbortError";
      traceLog(ctx, aborted ? "gemini.fetch.timeout" : "gemini.fetch.network_error", { model, try: i + 1, timeoutMs: timeoutMs || undefined, error: shortText(e.message) });
      lastErr = aborted ? new Error(`Gemini не ответил за ${Math.round(timeoutMs / 1000)}с (${model})`) : e;
      await sleep(500 * (i + 1)); continue;
    } finally {
      if (timer) clearTimeout(timer);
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
async function fetchTranscript(videoUrl, ctx = null) {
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
    // предпочитаем ручные ru/en, затем любые ru/en, иначе первую дорожку (в т.ч. авто)
    const pick = tracks.find((t) => /^(ru|en)/.test(t.languageCode || "") && t.kind !== "asr")
      || tracks.find((t) => /^(ru|en)/.test(t.languageCode || "")) || tracks[0];
    if (!pick?.baseUrl) { traceLog(ctx, "transcript.no_base_url", { tracks: tracks.length }); return ""; }
    traceLog(ctx, "transcript.fetch_track.start", { tracks: tracks.length, language: pick.languageCode || "", kind: pick.kind || "" });
    const xml = await fetch(pick.baseUrl).then((r) => r.text());
    const lines = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)]
      .map((x) => decodeEntities(x[1].replace(/<[^>]+>/g, "")).trim()).filter(Boolean);
    const transcript = lines.join(" ").replace(/\s+/g, " ").trim().slice(0, 6000);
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
function normManipulation(m) {
  return {
    detected: !!m?.detected,
    techniques: Array.isArray(m?.techniques) ? m.techniques.slice(0, 8).map(String) : [],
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
      if (e.code === "rate_limit") throw e;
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
      if (e.code === "rate_limit" || e.code === "video_refused") throw e;
      lastErr = e.message || String(e);
      traceLog(ctx, "video.extract.variant.error", { variant: variant.label, error: shortText(lastErr) });
      console.warn(`[video] извлечение не удалось (${variant.label}):`, lastErr);
    }
  }
  throw new Error(lastErr || "Gemini не вернул данные по видео");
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

  let topic = "", claims = [], vsummary = "", signals = [], exErr = "", exCode = "", videoModel = null;
  try {
    const ex = await extractVideoClaims(fileUri, { ctx, durationSeconds });
    videoModel = ex.model;
    topic = ex.topic;
    claims = ex.claims;
    signals = ex.signals;
    vsummary = ex.summary;
  } catch (e) {
    if (e.code === "rate_limit") throw e;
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

async function verifyTelegramPayload({ payload, client, traceMeta = {} }) {
  const traceId = `tg-${makeTraceId()}`;
  const ctx = { traceId, client };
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
  const ctx = { traceId, client: req.sanityClient };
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
    if (e.code === "rate_limit") {
      traceDone(ctx, "error", { code: "rate_limit", error: shortText(e.message) });
      return res.status(429).json({ error: e.message, code: "rate_limit", requestId: traceId, ...tracePayload(req, traceId) });
    }
    traceDone(ctx, "error", { error: shortText(e.message || e) });
    console.error("[verify]", e.message);
    res.status(502).json({ error: String(e.message || e), requestId: traceId, ...tracePayload(req, traceId) });
  }
});

app.listen(PORT, () => {
  console.log(`Sanity-бэкенд слушает http://localhost:${PORT}`);
  console.log(`Проверка: ${MODELS_TEXT_STRONG.join(" → ")} | Видео-просмотр: ${MODELS_VIDEO.join(" → ")} | Ключей: ${KEYS.length}`);
  console.log(`Веб-поиск (SearXNG): ${SEARXNG_URLS.join(", ")} | + Википедия (ru,en) | Базы нет (каждый запрос — свежий анализ)`);
  startTelegramBot({ verify: verifyTelegramPayload });
});
