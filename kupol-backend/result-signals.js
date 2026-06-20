// Sanity — пользовательские сигналы и claim-level нормализация.
// Этот модуль не ходит в сеть и не знает про Gemini: только превращает аналитический
// результат в понятные зелёные/жёлтые/красные сигналы для обычного пользователя.

const VERDICTS = [
  "подтверждено", "скорее_правда", "не_подтверждено",
  "манипуляция", "опровергнуто", "спорно",
];

function shortText(s, n = 220) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
}

function normalizeVerdict(v) {
  const x = String(v || "").toLowerCase().replace(/\s+/g, "_");
  return VERDICTS.includes(x) ? x : "не_подтверждено";
}

function cleanList(v, limit = 5) {
  const arr = Array.isArray(v) ? v : [];
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const s = shortText(x, 180);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

function normUserSignals(s) {
  return {
    green: cleanList(s?.green || s?.trust || s?.ok, 4),
    yellow: cleanList(s?.yellow || s?.caution || s?.warn, 5),
    red: cleanList(s?.red || s?.danger || s?.risk, 5),
  };
}

function signalForVerdict(verdict) {
  if (["подтверждено", "скорее_правда"].includes(verdict)) return "green";
  if (["опровергнуто", "манипуляция"].includes(verdict)) return "red";
  return "yellow";
}

function normClaimChecks(items, quality = {}, topVerifiability = "") {
  const arr = Array.isArray(items) ? items : [];
  // Без внешних пруфов высокая уверенность по claim'у — это собственное знание модели,
  // а не проверенный факт. Срезаем потолок и убираем «зелёный», чтобы не выдавать
  // мнение за подтверждение (вердикт по claim'у должен опираться на источники).
  const noSources = (quality.distinctDomains || 0) === 0;
  const topSelfEvident = topVerifiability === "self_evident";
  // До 14: при чанковой проверке сюда стекаются утверждения со всех кусков ролика, и резать
  // их до 8 снова прятало бы нагруженные тезисы (ровно то «горлышко», что мы чиним).
  return arr.slice(0, 14).map((x) => {
    let verdict = normalizeVerdict(x?.verdict);
    let signal = ["green", "yellow", "red"].includes(String(x?.signal || "").toLowerCase())
      ? String(x.signal).toLowerCase()
      : signalForVerdict(verdict);
    let confidence = Math.max(0, Math.min(100, parseInt(x?.confidence, 10) || 0));
    const claim_type = String(x?.claim_type || "").toLowerCase().trim();
    // self_evident (по claim'у ИЛИ по всему субъекту) — артефакт сам себя подтверждает → НЕ трогаем.
    // Для остальных типов без внешних пруфов: режем потолок (не «подтверждено» без источников),
    // метку приводим к полосе доверия (чтобы не было «скорее правда · 40%»), «зелёный» убираем.
    if (noSources && claim_type !== "self_evident" && !topSelfEvident) {
      confidence = Math.min(confidence, 65);
      if (!["спорно", "манипуляция"].includes(verdict)) {
        verdict = verdict === "опровергнуто" ? "не_подтверждено" // без пруфов опровержение голословно
          : confidence >= 50 ? "скорее_правда" : "не_подтверждено";
      }
      if (signal !== "red") { // явную тревогу модели сохраняем; иначе — по вердикту, но без «green»
        signal = signalForVerdict(verdict);
        if (signal === "green") signal = "yellow";
      }
    }
    return {
      claim: shortText(x?.claim || x?.text || "", 220),
      verdict,
      confidence,
      signal,
      claim_type,
      evidence: shortText(x?.evidence || x?.support || "", 260),
      conflict: shortText(x?.conflict || x?.contradiction || "", 220),
    };
  }).filter((x) => x.claim);
}

function mergeSignals(modelSignals, fallbackSignals) {
  const out = { green: [], yellow: [], red: [] };
  for (const key of ["green", "yellow", "red"]) {
    out[key] = cleanList([...(modelSignals?.[key] || []), ...(fallbackSignals?.[key] || [])], key === "green" ? 4 : 5);
  }
  return out;
}

function deriveUserSignals({ verdict, confidence, verifiability = "public_verifiable", polarized = false, source_quality, quality = source_quality || {}, manipulation, red_flags = [], consensus, sourceNote, source_note }) {
  const green = [], yellow = [], red = [];
  const domains = quality.distinctDomains || 0;
  const tier1 = quality.tier1 || 0;
  const byContext = quality.byContext || {};
  const byEvidenceType = quality.byEvidenceType || {};
  const byStance = quality.byStance || {};
  const knownContexts = ["ru", "ua", "international"].filter((k) => byContext[k] > 0);
  const selfEvident = verifiability === "self_evident";
  const SIDE_LABEL = { ru: "РФ", ua: "укр.", international: "международные" };
  // Зелёный «можно доверять» допустим без внешних источников ТОЛЬКО для self_evident (артефакт = пруф).
  const greenOk = domains > 0 || selfEvident;

  // Позитив в «Можно доверять» — только при реальных источниках/self_evident. Без источников
  // НЕ дублируем «подтверждений нет» (это уже сказано в статусе и в строке про проверяемость ниже).
  if (verdict === "подтверждено" && greenOk) {
    green.push(selfEvident ? "Подтверждается самим материалом (страницей/роликом)." : "Основной факт подтверждается внешними источниками.");
  }
  if (verdict === "скорее_правда" && greenOk) {
    green.push(selfEvident ? "Соответствует тому, что есть в самом материале." : "Факт выглядит скорее подтверждённым, но не идеально доказанным.");
  }
  if (verdict === "спорно") yellow.push("По теме есть спор или разные версии источников.");
  if (verdict === "не_подтверждено") yellow.push("Прямых подтверждений по теме не нашлось — вывод собран по косвенным признакам.");
  if (verdict === "опровергнуто") red.push("Утверждение расходится с найденными фактами.");
  if (verdict === "манипуляция") red.push("Подача выглядит манипулятивной или недобросовестной.");

  // Количество/авторитет источников = «можно доверять» ТОЛЬКО когда источники реально ПОДДЕРЖИВАЮТ
  // утверждение (stance=supports). Если они лишь «упоминают» тему или опровергают — их наличие НЕ повод
  // доверять (был баг: «+6 источников, согласие лагерей» при том, что все claim_checks опровергнуты).
  const refuted = (byStance.contradicts || 0) > (byStance.supports || 0);
  const supported = (byStance.supports || 0) > 0 && !refuted;
  if (supported) {
    if (domains >= 3) green.push(`Найдено несколько внешних источников: ${domains}.`);
    if (tier1 > 0) green.push("Есть источник с редакционной или официальной ответственностью.");
    if (byEvidenceType.primary > 0) green.push("Есть первичный или официальный источник.");
    if (knownContexts.length >= 2) green.push("Есть источники из разных информационных контекстов.");
  } else if ((byStance.supports || 0) === 0 && (byStance.contradicts || 0) === 0 && domains > 0) {
    yellow.push(`Источники упоминают тему (${domains}), но прямо не подтверждают утверждение.`);
  }
  if (byStance.supports > 0) green.push("Часть источников прямо поддерживает проверяемое утверждение.");
  if (byStance.contradicts > 0) red.push("Есть источники, которые прямо противоречат утверждению.");
  if (byStance.supports > 0 && byStance.contradicts > 0) yellow.push("Источники не согласны между собой: есть и подтверждения, и опровержения.");
  // Анти-перекос на поляризованных темах: жёлтый показываем ТОЛЬКО при РЕАЛЬНОЙ односторонности
  // пула — есть источники с явной стороной и все на одной (supportSides===1). Если стороны у
  // источников нет (supportSides===0), молчим: иначе обычный ролик получал ложное «нужна другая
  // сторона». Синхронно с порогом в sources.js synthesizeConfidence.
  if (polarized && (byStance.supports || 0) > 0) {
    const supportSides = quality.supportSides || 0;
    if (supportSides >= 2) green.push("Подтверждается источниками с разных сторон — это надёжнее, чем один ракурс.");
    else if (supportSides === 1) {
      const side = SIDE_LABEL[quality.dominantSide];
      const sfx = side ? ` (${side})` : "";
      if ((quality.supportInternationalPrimary || 0) > 0) yellow.push(`Подтверждения в основном с одной стороны${sfx}, но есть независимые первичные данные.`);
      else yellow.push(`Подтверждения идут в основном с одной стороны${sfx} — для полноты картины стоит услышать иной взгляд.`);
    }
  }
  // Про отсутствие источников НЕ дублируем здесь: это уже сказано в статусе (status_note)
  // и в разборе балла. В «Осторожно» — только то, что добавляет новое.
  if (domains > 0 && tier1 === 0) yellow.push("Источники есть, но без сильного редакционного/официального подтверждения.");
  if (domains === 1) yellow.push("Найден только один внешний домен — возможна перепечатка или слабая проверка.");
  // Только когда сторона У ИСТОЧНИКОВ РЕАЛЬНО ОДНА (===1), а не когда её вообще нет (===0):
  // иначе обычный ролик без гео-тегов получал ложное «контекст односторонний».
  if (domains >= 3 && knownContexts.length === 1) yellow.push("Источники есть, но все с одного ракурса.");

  if (confidence <= 35) yellow.push("Уверенность низкая: вывод нельзя считать твёрдым.");
  if (consensus?.state === "противоречие") yellow.push("Источники расходятся между собой.");
  if (consensus?.state === "мало_данных") yellow.push("Данных мало для уверенного вывода.");
  if (manipulation?.detected) red.push("Есть признаки манипулятивной подачи.");
  for (const f of red_flags || []) red.push(f);
  // source_note добавляем, только если выше уже НЕ сказали про отсутствие источников (иначе дубль).
  const note = sourceNote || source_note;
  if (note && domains > 0) yellow.push(note);

  return normUserSignals({ green, yellow, red });
}

// Оговорка к «Статусу» о слабости пруфов/проверяемости. Манипуляции сюда НЕ входят — они
// вынесены в отдельную ось «Подача» (иначе балл истинности и метка снова бы противоречили).
function statusCaveat({ verdict, quality = {}, claim_checks = [], verifiability = "public_verifiable" }) {
  const distinct = quality.distinctDomains || 0;
  const supports = quality.byStance?.supports || 0;
  const someSupport = supports > 0 ||
    (claim_checks || []).some((c) => c.signal === "green" || ["подтверждено", "скорее_правда"].includes(c.verdict));
  // Опровергнуто — метка сама по себе ясна; «оспаривается» тут была бы ложью (мы пришли к опровержению).
  if (verdict === "опровергнуто") return "";
  if (verifiability === "self_evident") return ""; // источники не требуются — оговорка не нужна
  if (verifiability === "contested") return "источники расходятся, единой версии нет";
  if (verifiability === "closed_by_nature" && distinct === 0) {
    return "тема закрытая, прямых пруфов нет — оценка по косвенным признакам";
  }
  if (["не_подтверждено", "спорно"].includes(verdict) && someSupport) {
    return "но часть сведений выглядит правдоподобной";
  }
  if (distinct === 0) {
    return "публичных подтверждений не нашлось — отнеситесь с осторожностью";
  }
  return "";
}

// Прозрачный разбор балла достоверности: какие КОНКРЕТНЫЕ факторы его повысили (＋), понизили (－)
// или нейтральны (·). Это объяснение «откуда берётся балл» (см. METHODOLOGY.md, шкала /10).
// Манипуляции тут НЕ участвуют — они на отдельной оси «Подача».
function buildScoreBreakdown({ verifiability = "public_verifiable", plausibility, source_quality, quality = source_quality || {}, evidence_origin, polarized = false }) {
  const up = [], down = [], info = [];
  const domains = quality.distinctDomains || 0;
  const tier1 = quality.tier1 || 0;
  const byStance = quality.byStance || {};
  const byContext = quality.byContext || {};
  const knownContexts = ["ru", "ua", "international"].filter((k) => byContext[k] > 0);
  const supportSides = quality.supportSides || 0;

  const supports = byStance.supports || 0;
  const contradicts = byStance.contradicts || 0;
  const refuted = contradicts > supports; // источники в основном ПРОТИВ утверждения

  const lvl = plausibility?.level;
  if (lvl === "невозможно") down.push("Физически или логически невозможно");
  else if (lvl === "сомнительно") down.push("Сомнительно по логике и фактам");
  else up.push("Правдоподобно по сути");

  if (verifiability === "self_evident") up.push("Проверяется по самому материалу");
  // Наличие/авторитетность источников — это ＋ ТОЛЬКО если они НЕ опровергают. Если источники
  // против утверждения, их авторитетность и количество работают ПРОТИВ него, а не на доверие
  // (иначе ложный тезис выглядел бы надёжным из-за «5 авторитетных источников», которые его и громят).
  if (refuted) {
    down.push(tier1 > 0 ? "Авторитетные источники опровергают утверждение" : "Источники опровергают утверждение");
  } else if (supports > 0) {
    up.push("Источники подтверждают утверждение");
    if (tier1 > 0) up.push("Есть авторитетный источник (редакция/официальный)");
    if (domains >= 3) up.push(`Несколько независимых источников (${domains})`);
    if (knownContexts.length >= 2) up.push("Согласие источников с разных сторон");
    if (contradicts > 0) down.push("Часть источников опровергает утверждение");
  } else if (domains > 0) {
    // источники лишь упоминают тему — это не подтверждение конкретного утверждения
    info.push(`Источники упоминают тему (${domains}), но прямо не подтверждают`);
  }
  if (evidence_origin === "single") down.push("Похоже на перепечатки одного источника");
  // Анти-перекос на поляризованных темах: одна сторона vs кросс-проверка.
  if (polarized && (supports > 0 || contradicts > 0)) {
    if (supportSides >= 2) up.push("Подтверждается источниками с разных сторон");
    else if (supportSides === 1 && supports > 0 && (quality.supportInternationalPrimary || 0) === 0) down.push("Подтверждения в основном с одной стороны — нужен иной взгляд");
  }
  if (domains === 0 && verifiability !== "self_evident") {
    if (verifiability === "closed_by_nature") info.push("Тема закрытая — внешних пруфов ожидаемо нет");
    else info.push("Прямых внешних подтверждений не нашлось");
  }
  return { up, down, info };
}

export function attachUserFields(result, parsed = {}) {
  const modelSignals = normUserSignals(parsed.user_signals);
  const fallback = deriveUserSignals(result);
  const claim_checks = normClaimChecks(parsed.claim_checks, result.source_quality, result.verifiability);
  return {
    ...result,
    score10: result.score10 != null ? result.score10 : Math.round((result.confidence || 0) / 10),
    score_breakdown: buildScoreBreakdown(result),
    user_signals: mergeSignals(modelSignals, fallback),
    claim_checks,
    status_note: statusCaveat({
      verdict: result.verdict,
      quality: result.source_quality,
      claim_checks,
      verifiability: result.verifiability,
    }),
  };
}
