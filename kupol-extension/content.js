// Sanity — content script
// Ручной режим: в углу — анимированная спираль; проверка только по клику.
// Базы/кэша нет: каждый запрос — свежий анализ. Результат раскрывается по клику.

(() => {
  if (window.__sanityLoaded) return;
  window.__sanityLoaded = true;

  const V = {
    подтверждено:    { label: "Подтверждено",    fg: "#15803D" },
    скорее_правда:   { label: "Скорее правда",   fg: "#4D7C0F" },
    не_подтверждено: { label: "Не подтверждено", fg: "#57534E" },
    манипуляция:     { label: "Манипуляция",     fg: "#B45309" },
    опровергнуто:    { label: "Опровергнуто",    fg: "#B91C1C" },
    спорно:          { label: "Спорно",          fg: "#6D28D9" },
  };
  const TIER = {
    tier1:     { dot: "#15803D", t: "Редакция" },
    tier2:     { dot: "#B45309", t: "Агрегатор" },
    anonymous: { dot: "#94A3B8", t: "Неизвестный" },
  };
  // Проверяемость: как именно оценивалось (см. METHODOLOGY.md) — объясняет, почему источники
  // нужны/не нужны и как трактуется их отсутствие.
  const VERIF = {
    self_evident:      "проверяется по самому материалу — внешние источники не требуются",
    public_verifiable: "публично проверяемый факт — внешние источники должны быть",
    closed_by_nature:  "закрытая по природе тема — прямых пруфов ожидаемо нет",
    contested:         "оспаривается: источники расходятся",
    opinion:           "оценочное суждение, не проверяемый факт",
    prediction:        "прогноз о будущем — подтвердить нельзя",
  };
  const ACCENT = "#3B82F6", INK = "#0E1B2A";
  const SETTINGS_KEY = "kupol_settings";
  const DEFAULT_SETTINGS = { backendUrl: "http://localhost:8787", showTrace: false };
  let settings = { ...DEFAULT_SETTINGS };

  async function refreshSettings() {
    try {
      const r = await chrome.storage.local.get(SETTINGS_KEY);
      settings = { ...DEFAULT_SETTINGS, ...(r[SETTINGS_KEY] || {}) };
    } catch {
      settings = { ...DEFAULT_SETTINGS };
    }
    return settings;
  }

  // ---- определение типа страницы ----
  function youtubeUrl() {
    const h = location.hostname, href = location.href;
    if (/youtu\.be\//.test(href)) return href;
    if (h.includes("youtube.com") && /\/watch\?/.test(href) && /[?&]v=/.test(href)) return href;
    if (h.includes("youtube.com") && /\/shorts\//.test(href)) return href;
    return "";
  }
  function detectPageType() {
    if (youtubeUrl()) return "video";
    const host = location.hostname;
    const jobHosts = ["hh.ru", "rabota", "superjob", "zarplata", "trudvsem", "avito.ru"];
    const onJobHost = jobHosts.some((h) => host.includes(h));
    const isVacUrl = /vacancy|vakansii|vacanc|rabota|job/i.test(location.href);
    const bodyTop = (document.body?.innerText || "").slice(0, 4000);
    const vacWords = /вакансия|оклад|з\/п|зарплата|график работы|обязанности|требования/i.test(bodyTop);
    if ((onJobHost && isVacUrl) || (vacWords && /вакансия|оклад/i.test(bodyTop))) return "vacancy";
    const hasArticle = document.querySelector('article, [itemtype*="Article"], [property="og:type"][content="article"]');
    const wordy = (document.body?.innerText || "").trim().length > 900;
    if (hasArticle || wordy) return "article";
    return "generic";
  }
  function meta(name) {
    const el = document.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
    return el ? el.getAttribute("content") : "";
  }
  function extractClaim(pageType) {
    const title = meta("og:title") || document.title || "";
    const desc = meta("og:description") || meta("description") || "";
    if (pageType === "video") {
      const h1 = (document.querySelector("h1, #title h1 yt-formatted-string")?.innerText || "").trim();
      const channel = (document.querySelector("#owner #channel-name a, ytd-channel-name a")?.innerText || "").trim();
      const description = (document.querySelector("#description-inline-expander, ytd-text-inline-expander, #description")?.innerText || "").trim();
      return [`YouTube-видео`, title, h1, channel ? `Канал: ${channel}` : "", desc, description]
        .filter(Boolean).join(". ").replace(/\s+/g, " ").slice(0, 1400);
    }
    if (pageType === "vacancy") {
      const main = document.querySelector('[data-qa="vacancy-description"], .vacancy-description, main, article');
      const body = (main?.innerText || document.body.innerText || "").slice(0, 600);
      return [title, body].filter(Boolean).join(". ").slice(0, 800);
    }
    if (pageType === "article") {
      const firstP = Array.from(document.querySelectorAll("article p, main p, p"))
        .map((p) => p.innerText.trim()).find((t) => t.length > 80) || "";
      return [title, desc || firstP].filter(Boolean).join(" — ").slice(0, 800);
    }
    const site = meta("og:site_name") || location.hostname;
    const h1 = (document.querySelector("h1")?.innerText || "").trim();
    const subs = Array.from(document.querySelectorAll("h2, h3")).map((h) => h.innerText.trim()).filter(Boolean).slice(0, 4).join("; ");
    const paras = Array.from(document.querySelectorAll("main p, article p, section p, p")).map((p) => p.innerText.trim()).filter((t) => t.length > 60).slice(0, 3).join(" ");
    return [`Сайт: ${site}`, title, h1, desc, subs, paras].filter(Boolean).join(". ").replace(/\s+/g, " ").slice(0, 900);
  }
  function selectedText() {
    const s = (window.getSelection?.().toString() || "").trim();
    return s.length > 25 ? s : "";
  }

  // ---- спираль (мысль) ----
  function spiralD(cx, cy, rMax, turns, steps = 120, B = 0.18) {
    const tMax = turns * 2 * Math.PI, scale = rMax / Math.exp(B * tMax);
    let d = "";
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * tMax, r = scale * Math.exp(B * t), a = -t;
      d += (i ? "L" : "M") + (cx + r * Math.cos(a)).toFixed(2) + " " + (cy + r * Math.sin(a)).toFixed(2) + " ";
    }
    return d;
  }
  const SPIRAL = spiralD(18, 18, 13, 2.6);
  function spiralSvg(cls) {
    return `<svg class="${cls}" width="26" height="26" viewBox="0 0 36 36">
      <path d="${SPIRAL}" fill="none" stroke="url(#sg)" stroke-width="3.6" stroke-linecap="round"/>
      <circle cx="31" cy="18" r="2.6" fill="#6366F1"/>
      <defs><linearGradient id="sg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#22D3EE"/><stop offset=".55" stop-color="#3B82F6"/><stop offset="1" stop-color="#6366F1"/>
      </linearGradient></defs></svg>`;
  }

  // ---- UI (Shadow DOM) ----
  const hostEl = document.createElement("div");
  hostEl.style.cssText = "position:fixed;z-index:2147483000;bottom:18px;right:18px;";
  document.documentElement.appendChild(hostEl);
  const root = hostEl.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      @keyframes sp-rot { to { transform: rotate(360deg) } }
      @keyframes sp-pulse { 0%,100% { transform: scale(1) } 50% { transform: scale(1.08) } }
      * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, sans-serif }
      .orb { width:44px; height:44px; border-radius:50%; background:#fff; border:1px solid #DCE3EA;
        box-shadow:0 4px 16px #0e1b2a22; cursor:pointer; display:flex; align-items:center; justify-content:center;
        transition:box-shadow .15s, transform .15s }
      .orb:hover { box-shadow:0 6px 22px #0e1b2a33; transform:translateY(-1px) }
      .orb svg { display:block }
      .idle svg { animation: sp-rot 7s linear infinite }
      .think svg { animation: sp-rot 1.1s linear infinite }
      .pill { display:flex; align-items:center; gap:8px; padding:9px 13px; border-radius:22px;
        background:#fff; border:1px solid #D6DEE5; box-shadow:0 4px 16px #0e1b2a22; cursor:pointer;
        font-size:13px; font-weight:600; color:${INK}; max-width:300px }
      .pill:hover { box-shadow:0 6px 20px #0e1b2a33 }
      .dot { width:9px; height:9px; border-radius:50%; flex-shrink:0 }
      .menu { position:absolute; bottom:52px; right:0; width:248px; background:#fff; border:1px solid #E2E8F0;
        border-radius:12px; box-shadow:0 12px 40px #0e1b2a33; padding:6px; display:none }
      .menu.open { display:block }
      .mi { padding:9px 11px; border-radius:8px; font-size:13px; cursor:pointer; color:${INK} }
      .mi:hover { background:#F1F5F9 }
      .mi small { display:block; color:#94A3B8; font-size:11px; margin-top:1px }
      .panel { position:absolute; bottom:52px; right:0; width:336px; max-height:74vh; overflow:auto;
        background:#fff; border:1px solid #E2E8F0; border-radius:14px; box-shadow:0 12px 40px #0e1b2a33;
        padding:16px 16px 12px; display:none; color:${INK} }
      .panel.open { display:block }
      .row { font-size:13px; line-height:1.5; margin:0 0 10px; color:#1F2937 }
      .row b { color:${INK} }
      .status { font-weight:700; font-size:15px }
      .mlist { margin:4px 0 0; padding-left:18px }
      .mlist li { font-size:13px; line-height:1.45; margin:2px 0; color:#B45309 }
      .brk { list-style:none; margin:5px 0 0; padding:0 }
      .brk li { font-size:12.5px; line-height:1.5; margin:2px 0; color:#334155; display:flex; gap:7px; align-items:flex-start }
      .brksign { flex-shrink:0; font-weight:700; width:12px; text-align:center }
      .brk-up .brksign { color:#15803D }
      .brk-down .brksign { color:#B91C1C }
      .brk-info .brksign { color:#94A3B8 }
      .none { color:#15803D; font-size:13px }
      .sigbox { margin:2px 0 10px }
      .siggrp { margin:6px 0; padding:7px 8px; border-radius:8px; border:1px solid #E2E8F0; background:#FBFCFD }
      .siggrp.red { border-color:#FECACA; background:#FEF2F2 }
      .siggrp.yellow { border-color:#FDE68A; background:#FFFBEB }
      .siggrp.green { border-color:#BBF7D0; background:#F0FDF4 }
      .sighead { display:flex; align-items:center; gap:6px; font-size:12px; font-weight:700; margin-bottom:3px }
      .sigdot { width:8px; height:8px; border-radius:50%; flex-shrink:0 }
      .siggrp.red .sigdot { background:#B91C1C }
      .siggrp.yellow .sigdot { background:#B45309 }
      .siggrp.green .sigdot { background:#15803D }
      .siggrp.red .sighead { color:#991B1B }
      .siggrp.yellow .sighead { color:#92400E }
      .siggrp.green .sighead { color:#166534 }
      .siggrp ul { margin:0; padding-left:16px }
      .siggrp li { font-size:12px; line-height:1.4; margin:2px 0; color:#334155 }
      .claimbox { margin:2px 0 10px; border-top:1px solid #EEF1F4; padding-top:8px }
      .claimtitle { font-size:12px; font-weight:700; color:${INK}; margin-bottom:5px }
      .claimrow { display:grid; grid-template-columns:10px 1fr; gap:7px; margin:5px 0; align-items:start }
      .claimdot { width:8px; height:8px; border-radius:50%; margin-top:5px }
      .claimdot.green { background:#15803D }
      .claimdot.yellow { background:#B45309 }
      .claimdot.red { background:#B91C1C }
      .claimtxt { font-size:12px; line-height:1.35; color:#1F2937 }
      .claimmeta { color:#64748B; font-size:11px; margin-top:2px }
      .altbox { margin:2px 0 10px; padding:8px 10px; border-radius:8px; border:1px solid #C7D2FE; background:#EEF2FF }
      .althead { display:flex; align-items:center; gap:6px; font-size:12px; font-weight:700; color:#3730A3; margin-bottom:4px }
      .altsum { font-size:12.5px; line-height:1.45; color:#334155 }
      .altlist { margin:4px 0 0; padding-left:16px }
      .altlist li { font-size:12px; line-height:1.4; margin:2px 0; color:#334155 }
      .altqlbl { font-size:11px; font-weight:600; color:#4338CA; margin-top:6px }
      .altq li { color:#475569 }
      .sourceitem { margin-top:7px }
      .srow { display:flex; align-items:baseline; gap:7px }
      .stier { width:8px; height:8px; border-radius:50%; flex-shrink:0; position:relative; top:1px }
      a.src { font-size:12px; color:${ACCENT}; text-decoration:none; flex:1; min-width:0; word-break:break-word; overflow-wrap:anywhere }
      a.src:hover { text-decoration:underline }
      .smeta { margin:1px 0 0 15px; font-size:10px; color:#94A3B8; line-height:1.3 }
      .snote { margin:2px 0 0 15px; color:#64748B; font-size:11px; line-height:1.35 }
      .logbox { margin-top:10px; border-top:1px solid #EEF1F4; padding-top:9px }
      .logtitle { font-size:12px; font-weight:700; color:${INK}; margin-bottom:6px }
      .logline { font-size:11px; line-height:1.35; color:#64748B; margin:3px 0; word-break:break-word }
      .logline b { color:#334155; font-weight:600 }
      .err { color:#B91C1C }
      .foot { margin-top:10px; border-top:1px solid #EEF1F4; padding-top:8px; font-size:10.5px; color:#9AA4B2; line-height:1.4 }
      .x { position:absolute; top:10px; right:12px; cursor:pointer; color:#94A3B8; font-size:18px; line-height:1 }
    </style>
    <div id="anchor"></div>
    <div class="menu" id="menu"></div>
    <div class="panel" id="panel"></div>
  `;
  const anchor = root.getElementById("anchor");
  const menu = root.getElementById("menu");
  const panel = root.getElementById("panel");
  function closePopovers() { menu.classList.remove("open"); panel.classList.remove("open"); }
  let traceTimer = null;
  let activeRequestId = "";
  let activeTrace = [];

  const STAGES = {
    "request.start": "запрос принят",
    "route": "выбран маршрут",
    "video.start": "готовлю ссылку на видео",
    "video.extract.start": "передаю видео в Gemini",
    "video.extract.variant.start": "пробую формат видео-входа",
    "gemini.try_pair": "выбираю модель и ключ",
    "gemini.fetch.start": "жду ответ Gemini",
    "gemini.fetch.ok": "Gemini ответил",
    "video.extract.done": "утверждения из видео извлечены",
    "video.extract.no_claims": "Gemini не выделил утверждения",
    "video.extract.empty": "пустой ответ по видео",
    "video.extract.variant.error": "ошибка видео-входа",
    "video.extract.failed": "извлечение видео не удалось",
    "video.transcript_fallback.start": "пробую субтитры",
    "transcript.fetch_page.start": "загружаю страницу YouTube",
    "transcript.fetch_track.start": "загружаю дорожку субтитров",
    "transcript.done": "субтитры получены",
    "transcript.no_caption_tracks": "субтитры не найдены",
    "video.verify_claims.start": "проверяю утверждения по источникам",
    "web.search.start": "ищу источники в открытом вебе",
    "web.search.done": "веб-источники найдены",
    "web.search.empty": "веб-поиск без результатов",
    "wiki.start": "ищу в Википедии",
    "wiki.done": "Википедия проверена",
    "read.start": "читаю тексты найденных страниц",
    "read.done": "тексты источников прочитаны",
    "deep.scout.start": "ищу внешние источники",
    "deep.scout.batch.start": "поиск по группе утверждений",
    "deep.scout.batch.done": "источники найдены",
    "deep.scout.done": "разведка источников завершена",
    "verify.strong.start": "сверяю с источниками и противоречиями",
    "verify.strong.done": "проверка завершена",
    "done": "готово",
    "error": "ошибка",
  };
  function makeRequestId() {
    return "sanity-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  }
  function stopTracePolling() {
    if (traceTimer) clearInterval(traceTimer);
    traceTimer = null;
  }
  function detailText(detail) {
    if (!detail || typeof detail !== "object") return "";
    const keys = Object.keys(detail).filter((k) => !["fileUri", "videoUrl"].includes(k));
    if (!keys.length) return "";
    return " · " + keys.slice(0, 4).map((k) => `${k}: ${String(detail[k]).slice(0, 80)}`).join(", ");
  }
  function renderTrace(events) {
    const lines = (events || []).slice(-10).map((e) => {
      const sec = e.ms != null ? Math.round(e.ms / 1000) + "с" : "";
      const label = STAGES[e.stage] || e.stage || "шаг";
      return `<div class="logline"><b>${esc(sec)}</b> ${esc(label)}${esc(detailText(e.detail))}</div>`;
    }).join("");
    return `<div class="logbox"><div class="logtitle">Журнал проверки</div>${lines || `<div class="logline">ожидаю первый шаг…</div>`}</div>`;
  }
  function renderLoadingPanel(msg, events) {
    panel.innerHTML = `<span class="x" id="kpx">×</span><div class="row status">${esc(msg || "Sanity думает…")}</div>${settings.showTrace ? renderTrace(events) : ""}<div class="foot">${settings.showTrace ? "Если проверка зависнет, последние строки покажут, где именно она остановилась." : "Проверка идёт через локальный бэкенд."}</div>`;
    root.getElementById("kpx").onclick = () => panel.classList.remove("open");
    panel.classList.add("open");
  }
  function updateTrace(trace) {
    if (!trace || trace.id !== activeRequestId) return;
    activeTrace = trace.events || [];
    renderLoadingPanel("Sanity проверяет…", activeTrace);
  }
  function startTracePolling(requestId) {
    stopTracePolling();
    if (!settings.showTrace) return;
    const poll = () => chrome.runtime.sendMessage({ type: "trace", requestId }, (resp) => {
      if (chrome.runtime.lastError) return;
      if (resp && resp.ok) updateTrace(resp.trace);
    });
    traceTimer = setInterval(poll, 1800);
    setTimeout(poll, 700);
  }

  // ---- состояния ----
  function showIdle() {
    stopTracePolling();
    activeRequestId = "";
    closePopovers();
    anchor.innerHTML = `<div class="orb idle" id="orb" title="Sanity — проверить">${spiralSvg("s")}</div>`;
    root.getElementById("orb").onclick = openMenu;
  }
  function openMenu() {
    panel.classList.remove("open");
    const sel = selectedText();
    const isVid = !!youtubeUrl();
    // Одна полноценная проверка (разбор противоречий между источниками встроен) — отдельного
    // «Поиска правды» больше нет: проверка всегда максимально полная.
    menu.innerHTML = `
      ${isVid ? `<div class="mi" id="mi-video">🎬 Проверить это видео<small>извлечёт утверждения и сверит с источниками</small></div>` : ""}
      <div class="mi" id="mi-page">Проверить эту страницу<small>факты, источники, противоречия, подача</small></div>
      <div class="mi" id="mi-sel" style="${sel ? "" : "opacity:.45;pointer-events:none"}">Проверить выделённый текст<small>${sel ? sel.slice(0, 40) + "…" : "сначала выделите фрагмент"}</small></div>
    `;
    if (isVid) root.getElementById("mi-video").onclick = () => run("video");
    root.getElementById("mi-page").onclick = () => run("page");
    root.getElementById("mi-sel").onclick = () => run("selection");
    menu.classList.toggle("open");
  }
  function showLoading(msg, requestId) {
    closePopovers();
    activeRequestId = requestId || "";
    activeTrace = [{ ms: 0, stage: "request.start", detail: { client: "sent" } }];
    anchor.innerHTML = `<div class="pill"><div class="think">${spiralSvg("s")}</div><span>${msg || "Sanity думает…"}</span></div>`;
    renderLoadingPanel(msg, activeTrace);
  }
  function showResult(d) {
    stopTracePolling();
    closePopovers();
    const v = V[d.verdict] || V["не_подтверждено"];
    anchor.innerHTML = `<div class="pill" id="pill">
      <span class="dot" style="background:${v.fg}"></span>
      <span style="color:${v.fg}">${v.label}</span>
      ${d.score10 != null ? `<span style="color:#94A3B8;font-weight:400">· ${d.score10}/10</span>` : ""}
    </div>`;
    renderPanel(d, v);
    root.getElementById("pill").onclick = () => panel.classList.toggle("open");
    panel.classList.add("open"); // сразу показываем результат
  }
  function showRateLimit(msg, traceEvents) {
    stopTracePolling();
    closePopovers();
    anchor.innerHTML = `<div class="pill" id="pill"><span class="dot" style="background:#B45309"></span><span style="color:#B45309">Лимит проверок</span></div>`;
    panel.innerHTML = `<span class="x" id="kpx">×</span><div class="row status" style="color:#B45309">Лимит бесплатных проверок</div><div class="row">${esc(msg || "")}</div>${settings.showTrace ? renderTrace(traceEvents || activeTrace || []) : ""}<div class="foot">Поминутный лимит сбрасывается через минуту, суточный — после полуночи (тихоокеанское время).</div>`;
    root.getElementById("pill").onclick = () => panel.classList.toggle("open");
    root.getElementById("kpx").onclick = () => panel.classList.remove("open");
    panel.classList.add("open");
  }
  function showError(msg, traceEvents) {
    stopTracePolling();
    closePopovers();
    anchor.innerHTML = `<div class="orb" id="orb" title="Не удалось проверить — нажмите ещё раз">${spiralSvg("s")}</div>`;
    root.getElementById("orb").onclick = openMenu;
    const events = traceEvents || activeTrace || [];
    panel.innerHTML = `<span class="x" id="kpx">×</span><div class="row status err">Проверка остановилась</div><div class="row">${esc(msg || "Неизвестная ошибка")}</div>${settings.showTrace ? renderTrace(events) : ""}<div class="foot">${settings.showTrace ? `Подробный trace также есть в окне сервера и по адресу /debug/trace/${esc(activeRequestId || "")}.` : "Включите журнал проверки в попапе расширения, если нужны технические шаги."}</div>`;
    root.getElementById("kpx").onclick = () => panel.classList.remove("open");
    panel.classList.add("open");
    console.warn("[Sanity]", msg);
  }

  // ---- панель: только Кратко / Статус / Манипуляции / Источники / низ ----
  function renderPanel(d, v) {
    const manips = [];
    if (d.manipulation && d.manipulation.detected && d.manipulation.techniques) manips.push(...d.manipulation.techniques);
    if (Array.isArray(d.video_signals)) manips.push(...d.video_signals);
    const slant = d.manipulation && d.manipulation.detected ? d.manipulation.slant : "";
    const srcs = (d.sources || []).filter((s) => s && s.url);
    panel.innerHTML = `
      <span class="x" id="kpx">×</span>
      ${d.summary ? `<div class="row"><b>Кратко:</b> ${esc(d.summary)}</div>` : ""}
      <div class="row"><b>Статус:</b> <span class="status" style="color:${v.fg}">${v.label}${d.score10 != null ? ` · ${d.score10}/10` : ""}</span>${d.status_note ? ` <span style="color:#475569;font-weight:400;font-size:13px">— ${esc(d.status_note)}</span>` : ""}</div>
      ${renderScoreBreakdown(d.score_breakdown)}
      ${d.verifiability && VERIF[d.verifiability] ? `<div class="row" style="font-size:12px;color:#64748B;margin-top:-2px"><b style="color:#475569">Как проверяли:</b> ${esc(VERIF[d.verifiability])}${d.expected_evidence ? `<br>${esc(d.expected_evidence)}` : ""}</div>` : ""}
      ${renderUserSignals(d.user_signals)}
      ${renderClaimChecks(d.claim_checks)}
      <div class="row"><b>Подача:</b>
        ${manips.length ? `<span style="color:#B45309">⚠ манипуляции</span><ul class="mlist">${manips.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>${slant ? `<div style="font-size:12px;color:#475569;margin-top:3px">Направленность: ${esc(slant)}</div>` : ""}` : ` <span class="none">без явных манипуляций</span>`}
      </div>
      ${renderAltView(d.alternative_view)}
      ${srcs.length ? `<div class="row"><b>Источники:</b>${srcs.map(renderSource).join("")}</div>` : `<div class="row"><b>Источники:</b> <span style="color:#94A3B8">не найдены</span></div>`}
      ${settings.showTrace && Array.isArray(d.trace) ? renderTrace(d.trace) : ""}
      <div class="foot">${d.model ? `Модель ИИ: ${esc(d.model)}${d.isVideo ? (d.video_source === "transcript" ? " · по субтитрам" : d.video_source === "none" ? " · видео недоступно" : " · видео") : ""}<br>` : ""}ИИ может ошибаться — проверяйте важное по первоисточникам.</div>
    `;
    root.getElementById("kpx").onclick = () => panel.classList.remove("open");
  }
  function renderSource(s) {
    const t = TIER[s.tier] || TIER.anonymous;
    const label = [s.stance_label, s.tier_label || t.t, s.type_label, s.context_label, s.evidence_label]
      .filter(Boolean)
      .join(" · ");
    // Метки — ОТДЕЛЬНОЙ строкой под ссылкой, иначе длинный список меток в одном flex-ряду
    // сжимал заголовок до одного символа (сыпался вертикально).
    const meta = label ? `<div class="smeta">${esc(label)}</div>` : "";
    const note = s.assessment_note ? `<div class="snote">${esc(s.assessment_note)}</div>` : "";
    return `<div class="sourceitem"><div class="srow"><span class="stier" style="background:${t.dot}"></span>
      <a class="src" href="${esc(s.url)}" target="_blank" rel="noreferrer">${esc(s.title || s.url)}</a></div>${meta}${note}</div>`;
  }
  // «Иная точка зрения» — конструктивный контр-взгляд для критики (не приговор материалу).
  function renderAltView(a) {
    if (!a) return "";
    const pts = Array.isArray(a.points) ? a.points : [];
    const qs = Array.isArray(a.questions) ? a.questions : [];
    if (!a.summary && !pts.length && !qs.length) return "";
    return `<div class="altbox">
      <div class="althead"><span>🔁</span>Иная точка зрения</div>
      ${a.summary ? `<div class="altsum">${esc(a.summary)}</div>` : ""}
      ${pts.length ? `<ul class="altlist">${pts.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
      ${qs.length ? `<div class="altqlbl">Спросите себя:</div><ul class="altlist altq">${qs.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}
    </div>`;
  }
  function renderScoreBreakdown(b) {
    if (!b) return "";
    const items = [
      ...(b.up || []).map((t) => ["up", "＋", t]),
      ...(b.down || []).map((t) => ["down", "－", t]),
      ...(b.info || []).map((t) => ["info", "·", t]),
    ];
    if (!items.length) return "";
    return `<div class="row" style="margin-bottom:6px"><b>Из чего складывается:</b>
      <ul class="brk">${items.map(([cls, sign, t]) => `<li class="brk-${cls}"><span class="brksign">${sign}</span>${esc(t)}</li>`).join("")}</ul></div>`;
  }
  function renderUserSignals(s) {
    if (!s) return "";
    const groups = [
      ["red", "Красные сигналы", s.red || []],
      ["yellow", "Осторожно", s.yellow || []],
      ["green", "Можно доверять", s.green || []],
    ].filter((g) => Array.isArray(g[2]) && g[2].length);
    if (!groups.length) return "";
    return `<div class="sigbox">${groups.map(([cls, title, items]) => `
      <div class="siggrp ${cls}">
        <div class="sighead"><span class="sigdot"></span>${esc(title)}</div>
        <ul>${items.slice(0, 5).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
      </div>`).join("")}</div>`;
  }
  function renderClaimChecks(items) {
    if (!Array.isArray(items) || !items.length) return "";
    return `<div class="claimbox"><div class="claimtitle">Проверенные утверждения</div>${items.slice(0, 5).map((c) => {
      const sig = ["green", "yellow", "red"].includes(c.signal) ? c.signal : "yellow";
      const vv = V[c.verdict] || V["не_подтверждено"];
      const cscore = c.confidence != null ? Math.round(c.confidence / 10) : null;
      const meta = [vv.label + (cscore != null ? ` · ${cscore}/10` : ""), c.evidence, c.conflict ? `Расхождение: ${c.conflict}` : ""].filter(Boolean).join(" · ");
      return `<div class="claimrow"><span class="claimdot ${sig}"></span><div><div class="claimtxt">${esc(c.claim || "")}</div><div class="claimmeta">${esc(meta)}</div></div></div>`;
    }).join("")}</div>`;
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

  async function run(mode) {
    await refreshSettings();
    const pageType = mode === "video" ? "video" : detectPageType();
    const claim = mode === "selection" ? selectedText() : extractClaim(pageType);
    const videoUrl = mode === "video" ? youtubeUrl() : "";
    if (!claim && !videoUrl) { showIdle(); return; }
    const requestId = makeRequestId();
    showLoading(mode === "video" ? "Sanity смотрит видео…" : "Sanity проверяет…", requestId);
    startTracePolling(requestId);
    chrome.runtime.sendMessage(
      { type: "verify", requestId, url: location.href, pageType, claim, videoUrl },
      (resp) => {
        if (chrome.runtime.lastError) { showError(chrome.runtime.lastError.message || "канал service worker закрылся"); return; }
        if (!resp) { showError("нет ответа от service worker"); return; }
        if (resp.showTrace != null) settings.showTrace = !!resp.showTrace;
        if (resp.ok) showResult(resp.verdict);
        else if (resp.code === "rate_limit") showRateLimit(resp.error, resp.trace);
        else showError(resp.error, resp.trace);
      }
    );
  }

  // ---- SPA-навигация: сброс под новую страницу ----
  let lastHref = location.href;
  function onNav() { if (location.href !== lastHref) { lastHref = location.href; showIdle(); } }
  const _push = history.pushState; history.pushState = function () { _push.apply(this, arguments); onNav(); };
  const _replace = history.replaceState; history.replaceState = function () { _replace.apply(this, arguments); onNav(); };
  window.addEventListener("popstate", onNav);
  window.addEventListener("yt-navigate-finish", onNav);
  setInterval(onNav, 1200);

  refreshSettings().finally(showIdle);
})();
