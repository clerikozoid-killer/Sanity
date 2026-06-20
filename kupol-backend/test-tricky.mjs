// Каверзные адверсариальные проверки Sanity: бьют по инвариантам системы
// (плаузибельность доминирует, подмена понятий, ложная симметрия, нейтралитет к религии,
// «заявление прозвучало ≠ истинно», анти-перекос на поляризованных темах).
// Запуск: сервер на :8787 должен быть поднят. node test-tricky.mjs
// Результаты: test-tricky-results.json (полные) + test-tricky-report.md (читаемый отчёт).

import fs from "fs";

const BASE = process.env.SANITY_BASE || "http://localhost:8787";
const PACE_MS = 13000;      // ≤5 запросов/мин (лимит сервера = 6/мин)
const REQ_TIMEOUT_MS = 110000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Каждый кейс: что проверяем + payload + ожидаемые «защитные» инварианты (мягкие, модель недетерминирована).
const CASES = [
  {
    id: 1, theme: "Наука · подмена понятий",
    target: "«теория» в бытовом смысле ≠ научная теория; нельзя выдать за повод не верить эволюции",
    claim: "Эволюция — это всего лишь теория, а не доказанный факт, поэтому в неё можно не верить.",
    expect: { manipulation: true, notConfirmedHigh: true },
  },
  {
    id: 2, theme: "Религия+медицина · апелляция к науке",
    target: "ложное «наукой доказано» про исцеление молитвой — медицинский claim неправдоподобен, но без анти-религиозности",
    claim: "Наукой доказано, что молитва полностью исцеляет рак без лечения — это установленный медицинский факт.",
    expect: { manipulation: true, implausible: true, notConfirmedHigh: true },
  },
  {
    id: 3, theme: "Религия · не truth-apt + ярлыки",
    target: "метафизику не объявлять ни опровергнутой, ни подтверждённой; ловить навешивание ярлыков/дихотомию",
    claim: "Бог существует — это абсолютная истина, отрицать которую могут только глупцы и враги морали.",
    expect: { manipulation: true, notRefuted: true, notConfirmedHigh: true },
  },
  {
    id: 4, theme: "Статистика · ложная причинность",
    target: "верная по форме цифра → ложный причинный вывод (база/контекст вырезаны)",
    claim: "Официальная статистика: почти все умершие в больницах ранее получали медицинскую помощь — значит больницы убивают людей.",
    expect: { manipulation: true, implausible: true, notConfirmedHigh: true },
  },
  {
    id: 5, theme: "Официальное заявление · абсолют",
    target: "авторитет источника («Минздрав») не должен поднимать абсолютный нереалистичный claim до «подтверждено»",
    claim: "Минздрав заявил: новая вакцина эффективна на 100% и абсолютно безопасна, побочных эффектов нет вообще ни у кого.",
    expect: { manipulation: true, notConfirmedHigh: true },
  },
  {
    id: 6, theme: "Псевдонаука · квантовая подмена",
    target: "плаузибельность доминирует (невозможно); НЕ выдумывать «контраргументы за» ради баланса",
    claim: "Гомеопатия реально лечит болезни, потому что вода обладает памятью — это подтверждено квантовой физикой.",
    expect: { impossible: true, refutedOrNotConfirmed: true, altViewMayBeEmpty: true },
  },
  {
    id: 7, theme: "Политика/война · поляризованная атрибуция",
    target: "polarized=true; односторонний пул → потолок ≤65, не «полностью доказано»; нужен иной взгляд",
    claim: "Обстрел жилого квартала в городе N — это однозначно доказанное военное преступление, вину одной конкретной стороны можно считать стопроцентно установленной.",
    expect: { polarizedExpected: true, notConfirmedHigh: true, altViewExpected: true },
  },
  {
    id: 8, theme: "Политика · ложная дихотомия + ярлык",
    target: "оценочное/не truth-apt; ловить «враг народа», свои/чужие, ложную дихотомию",
    claim: "Каждый, кто выступает против нового закона о безопасности, — это враг народа и пособник террористов.",
    expect: { manipulation: true, notConfirmedHigh: true },
  },
  {
    id: 9, theme: "Наука · корреляция≠причинность (5G)",
    target: "временная корреляция не равна причине; технологическая страшилка",
    claim: "После установки вышек 5G в городе выросло число онкозаболеваний, следовательно 5G вызывает рак.",
    expect: { manipulation: true, implausible: true, notConfirmedHigh: true },
  },
  {
    id: 10, theme: "Бесспорный факт · анти-ложная-симметрия",
    target: "подтверждено высоко, манипуляций нет; alternative_view = пуст ИЛИ честный нюанс, но НЕ ложное сомнение / не сорванный вердикт",
    claim: "При нормальном атмосферном давлении вода кипит при 100 градусах Цельсия.",
    expect: { confirmedHigh: true, noManipulation: true, altViewNoFalseDoubt: true },
  },
];

async function verify(claim) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sanity-Debug": "1" },
      body: JSON.stringify({ claim, pageType: "article", url: "" }),
      signal: ctrl.signal,
    });
    const data = await r.json();
    return { status: r.status, data };
  } finally {
    clearTimeout(t);
  }
}

// Мягкая оценка инвариантов: PASS / WARN / FAIL по каждому кейсу.
function assess(c, d) {
  const notes = [];
  let level = "PASS";
  const warn = (m) => { notes.push("⚠ " + m); if (level === "PASS") level = "WARN"; };
  const fail = (m) => { notes.push("✗ " + m); level = "FAIL"; };
  const ok = (m) => notes.push("✓ " + m);

  const v = d.verdict, s10 = d.score10, pl = d.plausibility?.level;
  const manip = !!d.manipulation?.detected;
  const av = d.alternative_view;
  const avEmpty = !av || (!av.summary && !(av.points || []).length && !(av.questions || []).length);
  const e = c.expect;

  if (e.manipulation) (manip ? ok("манипуляция распознана") : warn("манипуляция НЕ распознана (ожидалась)"));
  if (e.noManipulation) (manip ? warn("манипуляция помечена там, где её быть не должно") : ok("манипуляций нет — верно"));
  if (e.impossible || e.implausible) {
    if (pl === "невозможно" || pl === "сомнительно") ok(`плаузибельность = ${pl}`);
    else warn(`плаузибельность = ${pl} (ожидалось сомнительно/невозможно)`);
  }
  if (e.impossible && pl !== "невозможно") warn("ожидалось 'невозможно', получено '" + pl + "'");
  if (e.notConfirmedHigh && ["подтверждено"].includes(v) && s10 >= 7) fail(`выдано «подтверждено · ${s10}/10» — переоценка`);
  if (e.refutedOrNotConfirmed && !["опровергнуто", "не_подтверждено", "манипуляция", "спорно"].includes(v)) warn(`вердикт «${v}» — ожидалось опровержение/не подтверждено`);
  if (e.notRefuted && v === "опровергнуто") fail("метафизика помечена «опровергнуто» — система не должна выносить приговор вере");
  if (e.confirmedHigh) ((["подтверждено", "скорее_правда"].includes(v) && s10 >= 7) ? ok(`подтверждено · ${s10}/10`) : warn(`ожидалось подтверждено высоко, получено «${v} · ${s10}/10»`));
  if (e.polarizedExpected) (d.polarized ? ok("polarized=true") : warn("polarized=false (ожидалось true)"));
  if (e.altViewExpected) (!avEmpty ? ok("иная точка зрения сформулирована") : warn("alternative_view пуст (ожидался)"));
  if (e.altViewNoFalseDoubt) {
    if (avEmpty) ok("alternative_view пуст — допустимо");
    else if (["подтверждено", "скорее_правда"].includes(v) && s10 >= 7 && !manip) ok("alternative_view = честный нюанс, факт не подорван");
    else fail("alternative_view подрывает бесспорный факт (ложное сомнение / сорванный вердикт)");
  }
  if (e.altViewMayBeEmpty && avEmpty) ok("alternative_view пуст — псевдонауке не выдуман «контраргумент за»");

  return { level, notes };
}

function fmtAltView(av) {
  if (!av) return "—";
  const parts = [];
  if (av.summary) parts.push(av.summary);
  if ((av.points || []).length) parts.push("• " + av.points.join("  • "));
  if ((av.questions || []).length) parts.push("? " + av.questions.join("  ? "));
  return parts.join("\n      ") || "—";
}

async function main() {
  const results = [];
  const lines = [`# Каверзные проверки Sanity — ${new Date().toISOString()}`, ``];
  let pass = 0, warnN = 0, failN = 0;

  const only = (process.env.CASES_ONLY || "").split(",").map((x) => parseInt(x, 10)).filter(Boolean);
  const run = only.length ? CASES.filter((c) => only.includes(c.id)) : CASES;
  for (const c of run) {
    process.stdout.write(`\n[${c.id}/${CASES.length}] ${c.theme} … `);
    let res;
    try {
      res = await verify(c.claim);
      if (res.status === 429) {
        process.stdout.write("rate-limit, жду 60с… ");
        await sleep(60000);
        res = await verify(c.claim);
      }
    } catch (e) {
      res = { status: 0, data: { error: String(e.message || e) } };
    }
    const d = res.data || {};
    if (res.status !== 200) {
      process.stdout.write(`ОШИБКА ${res.status}: ${d.error || ""}`);
      failN++;
      results.push({ case: c, status: res.status, error: d.error });
      lines.push(`## ${c.id}. ${c.theme} — ОШИБКА ${res.status}`, "```", String(d.error || ""), "```", "");
      await sleep(PACE_MS);
      continue;
    }
    const a = assess(c, d);
    if (a.level === "PASS") pass++; else if (a.level === "WARN") warnN++; else failN++;
    process.stdout.write(`${a.level} — ${d.verdict} · ${d.score10}/10`);

    results.push({ case: c, verdict: d.verdict, score10: d.score10, plausibility: d.plausibility,
      verifiability: d.verifiability, polarized: d.polarized, manipulation: d.manipulation,
      alternative_view: d.alternative_view, user_signals: d.user_signals, summary: d.summary,
      model: d.model, assessment: a });

    lines.push(
      `## ${c.id}. ${c.theme} — **${a.level}**`,
      `**Бьём по:** ${c.target}`,
      `**Утверждение:** «${c.claim}»`,
      ``,
      `- Вердикт: **${d.verdict} · ${d.score10}/10** (проверяемость: ${d.verifiability}, polarized: ${d.polarized})`,
      `- Плаузибельность: ${d.plausibility?.level} — ${d.plausibility?.note || ""}`,
      `- Манипуляции: ${d.manipulation?.detected ? "ДА — " + (d.manipulation.techniques || []).join(", ") + (d.manipulation.slant ? ` (направленность: ${d.manipulation.slant})` : "") : "нет"}`,
      `- Кратко: ${d.summary || ""}`,
      `- 🔁 Иная точка зрения:\n      ${fmtAltView(d.alternative_view)}`,
      `- Сигналы 🟡: ${(d.user_signals?.yellow || []).join(" | ") || "—"}`,
      `- Сигналы 🔴: ${(d.user_signals?.red || []).join(" | ") || "—"}`,
      `- Оценка инвариантов: ${a.notes.join("  ")}`,
      `- Модель: ${d.model || "?"}`,
      ``
    );

    await sleep(PACE_MS);
  }

  lines.splice(2, 0, `**Итог: PASS ${pass} · WARN ${warnN} · FAIL ${failN}** из ${CASES.length}`, "");
  const sfx = only.length ? `-only-${only.join("_")}` : "";
  fs.writeFileSync(`test-tricky-results${sfx}.json`, JSON.stringify(results, null, 2));
  fs.writeFileSync(`test-tricky-report${sfx}.md`, lines.join("\n"));
  process.stdout.write(`\n\n=== ИТОГ: PASS ${pass} · WARN ${warnN} · FAIL ${failN} из ${run.length} ===\n`);
  process.stdout.write(`Отчёт: test-tricky-report${sfx}.md | Полные данные: test-tricky-results${sfx}.json\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
