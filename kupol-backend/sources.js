// Sanity — рейтинг источников и дедупликация перепечаток.
// Цель: 10 перепечаток одного релиза ≠ 10 независимых подтверждений.
// Вердикт должен взвешиваться по КАЧЕСТВУ источников, а не их количеству.

// Тиры редакций (РЕДАКТИРУЕМЫЕ списки — это MVP, не истина в последней инстанции).
// tier1  — издания/организации с редакционной ответственностью и проверкой фактов
// tier2  — агрегаторы, блог-платформы, UGC (контент пользователей)
// иначе  — anonymous (неизвестный домен)
const TIER1 = [
  // международные агентства/СМИ
  "reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "afp.com", "bloomberg.com",
  "nytimes.com", "theguardian.com", "wsj.com",
  // справочные/официальные
  "wikipedia.org", "who.int", "un.org", "europa.eu", "nasa.gov", "gov.ru",
  // РФ-издания и инфоагентства (по наличию редакции, без оценки позиции)
  "tass.ru", "ria.ru", "interfax.ru", "rbc.ru", "kommersant.ru", "vedomosti.ru",
  "gazeta.ru", "lenta.ru", "iz.ru", "rg.ru", "fontanka.ru", "meduza.io",
  "mid.ru", "kremlin.ru", "consultant.ru", "garant.ru",
];
const TIER2 = [
  "dzen.ru", "zen.yandex.ru", "pikabu.ru", "reddit.com", "vc.ru", "habr.com",
  "livejournal.com", "medium.com", "t.me", "telegram.org", "vk.com", "ok.ru",
  "youtube.com", "tiktok.com", "x.com", "twitter.com",
];
const OFFICIAL = [
  "who.int", "un.org", "europa.eu", "nasa.gov", "gov.ru", "mid.ru", "kremlin.ru",
  "consultant.ru", "garant.ru",
];
const REFERENCE = ["wikipedia.org", "ruwiki.ru"];
const BIO_AGGREGATORS = ["24smi.org", "uznayvse.ru", "cyclowiki.org"];
const RU_CONTEXT = [
  "tass.ru", "ria.ru", "interfax.ru", "rbc.ru", "kommersant.ru", "vedomosti.ru",
  "gazeta.ru", "lenta.ru", "iz.ru", "rg.ru", "fontanka.ru", "mid.ru", "kremlin.ru",
  "consultant.ru", "garant.ru", "gov.ru", "rapsinews.ru",
];
const UA_CONTEXT = [
  "gordonua.com", "obozrevatel.com", "oboz.info", "tsn.ua", "telegraf.ua",
  "focus.ua", "nv.ua", "stopcor.org", "hromadske.radio", "24tv.ua",
  "apostrophe.ua",
];
const INTERNATIONAL_CONTEXT = [
  "reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "afp.com", "bloomberg.com",
  "nytimes.com", "theguardian.com", "wsj.com", "who.int", "un.org", "europa.eu",
  "nasa.gov",
];

function domainOf(url) {
  try {
    let u = url;
    // grounding Gemini отдаёт редиректы vertexaisearch... — домен берём из title отдельно
    const host = new URL(u).hostname.replace(/^www\./, "");
    return host;
  } catch { return ""; }
}

// title у grounding-источников = реальный домен (напр. "wikipedia.org"); используем его
function effectiveDomain(src) {
  const t = String(src.title || "").trim().toLowerCase();
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(t)) return t.replace(/^www\./, "");
  return domainOf(src.url);
}

function tierOf(domain) {
  if (!domain) return "anonymous";
  if (TIER1.some((d) => domain === d || domain.endsWith("." + d))) return "tier1";
  if (TIER2.some((d) => domain === d || domain.endsWith("." + d))) return "tier2";
  return "anonymous";
}

function typeOf(domain) {
  if (!domain) return "unknown";
  if (OFFICIAL.some((d) => domain === d || domain.endsWith("." + d))) return "official";
  if (REFERENCE.some((d) => domain === d || domain.endsWith("." + d))) return "reference";
  if (BIO_AGGREGATORS.some((d) => domain === d || domain.endsWith("." + d))) return "bio_aggregator";
  if ([...RU_CONTEXT, ...UA_CONTEXT, ...INTERNATIONAL_CONTEXT].some((d) => domain === d || domain.endsWith("." + d))) return "media";
  if (TIER2.some((d) => domain === d || domain.endsWith("." + d))) return "social";
  if (TIER1.some((d) => domain === d || domain.endsWith("." + d))) return "media";
  return "unknown";
}

function contextOf(domain) {
  if (!domain) return "unknown";
  if (RU_CONTEXT.some((d) => domain === d || domain.endsWith("." + d))) return "ru";
  if (UA_CONTEXT.some((d) => domain === d || domain.endsWith("." + d))) return "ua";
  if (INTERNATIONAL_CONTEXT.some((d) => domain === d || domain.endsWith("." + d))) return "international";
  if (TIER2.some((d) => domain === d || domain.endsWith("." + d))) return "platform";
  return "unknown";
}

function evidenceTypeOf(type) {
  if (type === "official") return "primary";
  if (type === "reference") return "reference";
  if (type === "media") return "secondary_media";
  if (type === "social") return "ugc";
  if (type === "bio_aggregator") return "aggregated_bio";
  return "unknown";
}

const TIER_LABEL = { tier1: "Редакция", tier2: "Агрегатор/соцсеть", anonymous: "Неизвестный" };
const TYPE_LABEL = {
  official: "Официальный",
  media: "Медиа",
  reference: "Справочник",
  social: "Соцсеть/UGC",
  bio_aggregator: "Био/агрегатор",
  unknown: "Тип неясен",
};
const CONTEXT_LABEL = {
  ru: "РФ",
  ua: "Украина",
  international: "Междунар.",
  platform: "Платформа",
  unknown: "Контекст неясен",
};
const EVIDENCE_LABEL = {
  primary: "Первичный",
  reference: "Справочный",
  secondary_media: "Медиа-пересказ",
  ugc: "UGC",
  aggregated_bio: "Био-сводка",
  opinion: "Мнение",
  rumor: "Слух",
  unknown: "Доказ. неясно",
};
const STANCE_LABEL = {
  supports: "Подтверждает",
  contradicts: "Опровергает",
  mentions: "Упоминает",
  unclear: "Неясно",
};

function allowed(map, value, fallback) {
  const v = String(value || "").trim();
  return Object.prototype.hasOwnProperty.call(map, v) ? v : fallback;
}

function domainFromFreeText(text) {
  const s = String(text || "").trim().toLowerCase();
  if (!s) return "";
  try {
    if (/^https?:\/\//.test(s)) return new URL(s).hostname.replace(/^www\./, "");
  } catch { /* ignore */ }
  const m = s.match(/(?:^|\s)([a-z0-9.-]+\.[a-z]{2,})(?:\/|\s|$)/);
  return m ? m[1].replace(/^www\./, "") : "";
}

function normAssessment(a) {
  const source = String(a?.source || a?.title || a?.domain || a?.url || "").trim();
  if (!source) return null;
  const stance = allowed(STANCE_LABEL, a?.stance, "unclear");
  const context = allowed(CONTEXT_LABEL, a?.context, "unknown");
  const evidenceType = allowed(EVIDENCE_LABEL, a?.evidenceType || a?.evidence_type, "unknown");
  const type = allowed(TYPE_LABEL, a?.type, "unknown");
  const domainHint = domainFromFreeText(a?.domain || a?.url || source);
  return {
    source,
    domain: domainHint,
    stance,
    context,
    evidenceType,
    type,
    note: String(a?.note || a?.reason || "").replace(/\s+/g, " ").trim().slice(0, 220),
  };
}

export function applySourceAssessments(sources = [], assessments = []) {
  const norm = (Array.isArray(assessments) ? assessments : []).map(normAssessment).filter(Boolean);
  if (!norm.length) return sources;
  return sources.map((s) => {
    if (!s) return s;
    const domain = effectiveDomain(s);
    const hay = `${s.title || ""} ${s.url || ""} ${domain}`.toLowerCase();
    const hit = norm.find((a) => (
      (a.domain && domain && (domain === a.domain || domain.endsWith("." + a.domain) || a.domain.endsWith("." + domain))) ||
      hay.includes(a.source.toLowerCase())
    ));
    if (!hit) return s;
    return {
      ...s,
      stance: hit.stance,
      context: hit.context !== "unknown" ? hit.context : s.context,
      evidenceType: hit.evidenceType !== "unknown" ? hit.evidenceType : (s.evidenceType || s.evidence_type),
      type: hit.type !== "unknown" ? hit.type : s.type,
      assessment_note: hit.note || s.assessment_note || "",
    };
  });
}

function sourceKeys(src) {
  const keys = new Set();
  const domain = effectiveDomain(src);
  const url = String(src?.url || "").trim().toLowerCase();
  if (domain) keys.add(`d:${domain}`);
  if (url) keys.add(`u:${url}`);
  return keys;
}

function known(map, value, unknown) {
  const v = allowed(map, value, "");
  return v && v !== unknown ? v : "";
}

function mergeSourceDetails(primary, extra) {
  const out = { ...primary };
  const stance = known(STANCE_LABEL, extra?.stance, "unclear");
  const context = known(CONTEXT_LABEL, extra?.context, "unknown");
  const evidenceType = known(EVIDENCE_LABEL, extra?.evidenceType || extra?.evidence_type, "unknown");
  const type = known(TYPE_LABEL, extra?.type, "unknown");
  if (stance && (!out.stance || out.stance === "mentions" || out.stance === "unclear")) out.stance = stance;
  if (context && (!out.context || out.context === "unknown")) out.context = context;
  if (evidenceType && (!(out.evidenceType || out.evidence_type) || out.evidenceType === "unknown" || out.evidence_type === "unknown")) out.evidenceType = evidenceType;
  if (type && (!out.type || out.type === "unknown")) out.type = type;
  if (!out.assessment_note && extra?.assessment_note) out.assessment_note = extra.assessment_note;
  if (!out.title && extra?.title) out.title = extra.title;
  return out;
}

export function mergeSources(primarySources = [], secondarySources = []) {
  const out = [];
  const byKey = new Map();

  function remember(src, idx) {
    for (const key of sourceKeys(src)) byKey.set(key, idx);
  }

  for (const src of Array.isArray(primarySources) ? primarySources : []) {
    if (!src) continue;
    const idx = out.length;
    out.push(src);
    remember(src, idx);
  }

  for (const src of Array.isArray(secondarySources) ? secondarySources : []) {
    if (!src) continue;
    const keys = [...sourceKeys(src)];
    const hit = keys.map((key) => byKey.get(key)).find((idx) => idx !== undefined);
    if (hit !== undefined) {
      out[hit] = mergeSourceDetails(out[hit], src);
      remember(out[hit], hit);
      continue;
    }
    if (!src.url) continue;
    const idx = out.length;
    out.push(src);
    remember(src, idx);
  }

  return out;
}

// Размечает источники тирами, дедупит по домену, считает независимость.
export function rateSources(sources = []) {
  const seen = new Set();
  const rated = [];
  for (const s of sources) {
    if (!s || !s.url) continue;
    const domain = effectiveDomain(s);
    const key = domain || s.url;
    if (seen.has(key)) continue; // дедуп перепечаток с одного домена
    seen.add(key);
    const tier = tierOf(domain);
    const type = allowed(TYPE_LABEL, s.type, typeOf(domain));
    const context = allowed(CONTEXT_LABEL, s.context, contextOf(domain));
    const evidenceType = allowed(EVIDENCE_LABEL, s.evidenceType || s.evidence_type, evidenceTypeOf(type));
    const stance = allowed(STANCE_LABEL, s.stance, "mentions");
    rated.push({
      title: s.title || domain || s.url,
      url: s.url,
      domain,
      tier,
      tier_label: TIER_LABEL[tier],
      type,
      type_label: TYPE_LABEL[type],
      context,
      context_label: CONTEXT_LABEL[context],
      evidenceType,
      evidence_label: EVIDENCE_LABEL[evidenceType],
      stance,
      stance_label: STANCE_LABEL[stance],
      assessment_note: s.assessment_note || "",
    });
  }
  const distinctDomains = rated.length;
  const tier1 = rated.filter((r) => r.tier === "tier1").length;
  const tier2 = rated.filter((r) => r.tier === "tier2").length;
  const independent = tier1 + tier2; // независимые = не-аноним
  const byType = rated.reduce((acc, r) => {
    acc[r.type] = (acc[r.type] || 0) + 1;
    return acc;
  }, {});
  const byContext = rated.reduce((acc, r) => {
    acc[r.context] = (acc[r.context] || 0) + 1;
    return acc;
  }, {});
  const byEvidenceType = rated.reduce((acc, r) => {
    acc[r.evidenceType] = (acc[r.evidenceType] || 0) + 1;
    return acc;
  }, {});
  const byStance = rated.reduce((acc, r) => {
    acc[r.stance] = (acc[r.stance] || 0) + 1;
    return acc;
  }, {});
  // Анти-перекос: сколько РАЗНЫХ лагерей (ru/ua/international) среди ПОДДЕРЖИВАЮЩИХ источников,
  // и есть ли НЕЗАВИСИМОЕ ПЕРВИЧНОЕ (международное первичное — расследования ООН/HRW, форензика).
  // Перепечатки одного нарратива одного лагеря НЕ должны давать высокую уверенность.
  const SIDES = ["ru", "ua", "international"];
  const supporters = rated.filter((r) => r.stance === "supports");
  const supportSideSet = new Set(supporters.map((r) => r.context).filter((c) => SIDES.includes(c)));
  const supportSides = supportSideSet.size;
  const supportInternationalPrimary = supporters.filter((r) => r.context === "international" && r.evidenceType === "primary").length;
  // Преобладающий лагерь среди ВСЕХ источников с известным контекстом (для честной пометки).
  const sideCounts = SIDES.map((s) => [s, rated.filter((r) => r.context === s).length]).filter(([, n]) => n > 0);
  sideCounts.sort((a, b) => b[1] - a[1]);
  const knownSideTotal = sideCounts.reduce((s, [, n]) => s + n, 0);
  const dominantSide = sideCounts[0] ? sideCounts[0][0] : "";
  const oneSidedBase = knownSideTotal > 0 && sideCounts.length === 1; // источники только из одного лагеря
  return {
    sources: rated,
    quality: {
      distinctDomains,
      tier1,
      tier2,
      anonymous: distinctDomains - independent,
      independent,
      byType,
      byContext,
      byEvidenceType,
      byStance,
      supportSides,
      supportInternationalPrimary,
      dominantSide,
      oneSidedBase,
    },
  };
}

// Итоговая «насколько можно доверять выводу» = АПРИОР × ДОКАЗАТЕЛЬСТВА, взвешенные по ПРОВЕРЯЕМОСТИ.
// См. METHODOLOGY.md. Ключевая идея: «нет источников» значит РАЗНОЕ для разных типов утверждений,
// поэтому единого потолка нет — его задаёт verifiability.
//  • манипуляции в ЧИСЛО не вмешиваются (идут оговоркой в статусе);
//  • никогда не возвращает 0, если есть содержательный анализ — «0%» это не ответ.
export function synthesizeConfidence(verdict, baseConfidence, quality = {}, opts = {}) {
  const { plausibility, viaVideo = false, verifiability = "public_verifiable", prior = null, evidenceOrigin = "", polarized = false } = opts;
  const { distinctDomains = 0, tier1 = 0, byStance = {}, supportSides = 0, supportInternationalPrimary = 0 } = quality;
  const base = Math.max(0, Math.min(100, Number(baseConfidence) || 0));
  // Априор правдоподобия (знание модели как prior, не как пруф). Если модель не дала — берём base.
  const pri = prior == null ? base : Math.max(0, Math.min(100, Number(prior) || 0));
  const factual = ["подтверждено", "опровергнуто", "скорее_правда"].includes(verdict);
  const supports = byStance.supports || 0;
  const contradicts = byStance.contradicts || 0;
  let c = base;
  let note = "";

  switch (verifiability) {
    case "self_evident": {
      // Артефакт (страница/ролик) сам себя подтверждает — внешние источники не требуются.
      c = Math.min(Math.max(base, pri), 90);
      note = "Проверяется по самому материалу (странице/ролику) — внешние источники не требуются.";
      break;
    }
    case "closed_by_nature": {
      // Прямых пруфов ожидаемо нет — ведёт априор правдоподобия; отсутствие источников НЕ штрафуем.
      c = pri;
      if (distinctDomains > 0 && supports > 0) c = Math.min(100, c + 8);
      if (contradicts > 0) c = Math.max(0, c - 15);
      c = Math.max(25, Math.min(c, 70)); // потолок < «подтверждено»: без пруфов закрытое не подтвердить жёстко
      note = "Тема закрытая по своей природе — прямых внешних пруфов ожидаемо нет; оценка по правдоподобию и косвенным признакам.";
      break;
    }
    case "contested": {
      // Источники расходятся — это спор, а не отсутствие. Держим в средней зоне, не выдаём за истину.
      c = Math.round((base + pri) / 2);
      if (supports > 0 && contradicts > 0) { c = Math.min(c, 55); note = "Источники расходятся — единой достоверной версии нет, показан спор."; }
      else c = Math.min(c, 60);
      break;
    }
    case "opinion": {
      c = Math.min(base, 50);
      note = "Это оценочное суждение, а не проверяемый факт.";
      break;
    }
    case "prediction": {
      c = Math.min(Math.max(base, pri), 55);
      note = "Это прогноз о будущем — подтвердить нельзя, оценено только правдоподобие сценария.";
      break;
    }
    case "public_verifiable":
    default: {
      if (distinctDomains === 0) {
        // Пруфы не нашлись. Но 0 источников значит РАЗНОЕ в зависимости от правдоподобия:
        //  • высокий априор (устоявшийся/очевидный факт) → это скорее промах поиска, не повод душить;
        //  • низкий априор (сомнительное + ненаходимое) → реальный повод сомневаться.
        // Поэтому ведём от априора со скидкой за неподтверждённость, а не плоским потолком 35.
        c = Math.round(pri * 0.7);
        c = Math.max(10, Math.min(c, 70)); // без пруфов потолок < «подтверждено»
        note = viaVideo
          ? "Утверждения из ролика не удалось подтвердить внешними источниками — оценка по правдоподобию."
          : "Прямых внешних подтверждений не нашлось — оценка опирается на правдоподобие факта.";
      } else {
        if (factual && tier1 === 0) { c = Math.min(c, 72); note = "Подтверждения только из слабых/неофициальных источников."; }
        if (factual && distinctDomains === 1) { c = Math.min(c, 60); note = "Источник по сути один — возможна перепечатка, а не независимое подтверждение."; }
        else if (tier1 >= 2) c = Math.min(100, c + 5);
        if (supports > 0 && contradicts > 0) { c = Math.min(c, 65); note = "Источники расходятся между собой — вывод взвешен по совокупности."; }
      }
      break;
    }
  }

  // АНТИ-ПЕРЕКОС — только на РЕАЛЬНО поляризованных ФАКТАХ с РЕАЛЬНОЙ односторонностью пула.
  // Раньше балл резался на ЛЮБОМ материале, который модель пометила polarized, даже когда у
  // источников вообще нет геополитической стороны (обычные ролики/новости): supportSides=0 < 2 →
  // ложный штраф «нет другого лагеря». Теперь режем ТОЛЬКО когда есть источники с ЯВНОЙ стороной
  // (ru/ua/international) и они сконцентрированы на ОДНОЙ (supportSides===1). Нет тегов стороны →
  // никакого «перекоса лагерей» нет, балл не трогаем. Эхо/перепечатки ловит single-кап ниже.
  // Потолки смягчены (65/78 вместо 55/72): это повод услышать иной взгляд, а не приговор.
  if (polarized && factual && supports > 0 && supportSides === 1) {
    if (supportInternationalPrimary > 0) { c = Math.min(c, 78); note = "Подтверждения в основном с одной стороны, но есть независимые первичные данные."; }
    else { c = Math.min(c, 65); note = "Подтверждения идут в основном с одной стороны спора — для полной картины нужен взгляд с другой стороны."; }
  }
  // Перепечатки одного релиза — не независимое подтверждение.
  if (evidenceOrigin === "single" && factual) c = Math.min(c, 65);
  // Плаузибельность ДОМИНИРУЕТ независимо от вердикта: физически/логически невозможное не может быть
  // достоверным, даже если помечено «спорно» и в материале есть верные второстепенные факты
  // (напр. видео про плоскую Землю с верной историч. обвязкой). Сомнительное — потолок ниже среднего.
  if (plausibility?.level === "невозможно") c = Math.min(c, 15);
  else if (plausibility?.level === "сомнительно") c = Math.min(c, 50);

  return { confidence: Math.max(0, Math.min(100, Math.round(c))), sourceNote: note };
}
