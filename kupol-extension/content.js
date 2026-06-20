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

  // ---- компас истины ----
  // Циферблат — статичная картинка (icons/compass-dial.png, без стрелки), стрелка — вектор поверх:
  // крутится при анализе и встаёт на деление вердикта. Стрелка отрисована в стиле оригинала.
  const DIAL_URL = chrome.runtime.getURL("icons/compass-dial.png");
  // Угол стрелки (0° = вверх, на «Truth/Правду»; по часовой стрелке). Деления циферблата:
  // Truth↑ Disput→ Lie↓ Fraud←. Углы знаковые — стрелка идёт кратчайшим путём.
  const ANG = {
    подтверждено: 0, скорее_правда: -18, спорно: 90,
    не_подтверждено: 132, опровергнуто: 180, манипуляция: -90,
  };
  const NEEDLE = `<svg class="ndl" viewBox="0 0 100 100" aria-hidden="true">
      <polygon points="50,15 43,50 50,50" fill="#5aa0ff"/>
      <polygon points="50,15 57,50 50,50" fill="#2f6fd6"/>
      <polygon points="50,85 43,50 50,50" fill="#6b7480"/>
      <polygon points="50,85 57,50 50,50" fill="#3a4250"/>
      <circle cx="50" cy="50" r="7.5" fill="#e3e6eb" stroke="#b3bac6" stroke-width="1.1"/>
      <circle cx="50" cy="50" r="3.4" fill="#fff"/><circle cx="50" cy="50" r="1.4" fill="#9aa1ad"/>
    </svg>`;
  // size = "orbcmp" (44px, кликабельный орб) | "pillcmp" (26px, внутри пилюли)
  function compass(size, state = "") { return `<div class="cmp ${size} ${state}">${NEEDLE}</div>`; }

  // ---- UI (Shadow DOM) ----
  const hostEl = document.createElement("div");
  hostEl.style.cssText = "position:fixed;z-index:2147483000;bottom:18px;right:18px;";
  document.documentElement.appendChild(hostEl);
  const root = hostEl.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      @keyframes cmp-spin { to { transform: rotate(360deg) } }
      * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, sans-serif }
      .cmp { position:relative; background-image:url(${DIAL_URL}); background-size:contain;
        background-repeat:no-repeat; background-position:center; cursor:pointer }
      .cmp .ndl { position:absolute; left:0; top:0; width:100%; height:100%; display:block;
        transform-origin:50% 50%; transition:transform 1.25s cubic-bezier(.2,1.3,.3,1) }
      .orbcmp { width:44px; height:44px; filter:drop-shadow(0 4px 12px #0e1b2a38); transition:transform .15s }
      .orbcmp:hover { transform:translateY(-1px) }
      .pillcmp { width:26px; height:26px; flex-shrink:0 }
      .cmp.idle .ndl { animation: cmp-spin 8s linear infinite }
      .cmp.think .ndl { animation: cmp-spin 1s linear infinite; transition:none }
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
      .moreBtn { display:inline-block; background:none; border:none; padding:2px 0; margin:0 0 8px; cursor:pointer; font-size:12px; font-weight:600; color:#64748B }
      .moreBtn:hover { color:#334155 }
      .moreBox { margin:0 0 2px }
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
  let lifelinePort = null;
  let lifelineBeat = null;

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
    "transcript.frame.start": "собираю смысл ролика",
    "transcript.frame.done": "смысл ролика собран",
    "transcript.frame.error": "смысловая сборка не удалась",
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
  // «Lifeline»-порт держит проверку привязанной к этой странице. Пока порт открыт — запрос
  // в service worker жив; рвём порт (уход со страницы, перезагрузка, редирект, новый запрос) —
  // SW отменяет fetch, серверное соединение закрывается, и слот in-flight освобождается сразу.
  // Полный reload/redirect рвут порт автоматически (контекст контента уничтожается); SPA-навигация
  // (YouTube) контент не уничтожает — там порт закрывает showIdle() через onNav().
  function openLifeline(requestId) {
    closeLifeline();
    try {
      lifelinePort = chrome.runtime.connect({ name: "verify-lifeline" });
      lifelinePort.postMessage({ requestId });
      // Heartbeat: MV3 усыпляет service worker после ~30с без событий, обрывая канал ответа
      // («message channel closed before a response was received»). Пинги по порту сбрасывают
      // таймер простоя и держат SW живым всю длинную проверку (часовые видео).
      lifelineBeat = setInterval(() => {
        try { lifelinePort.postMessage({ ping: Date.now() }); } catch { /* порт уже закрыт */ }
      }, 20000);
    } catch { lifelinePort = null; }
  }
  function closeLifeline() {
    if (lifelineBeat) { clearInterval(lifelineBeat); lifelineBeat = null; }
    if (lifelinePort) { try { lifelinePort.disconnect(); } catch { /* уже закрыт */ } lifelinePort = null; }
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
    closeLifeline();
    activeRequestId = "";
    closePopovers();
    anchor.innerHTML = `<div class="cmp orbcmp idle" id="orb" title="Sanity — проверить">${NEEDLE}</div>`;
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
    anchor.innerHTML = `<div class="pill"><div class="cmp pillcmp think">${NEEDLE}</div><span>${msg || "Sanity думает…"}</span></div>`;
    renderLoadingPanel(msg, activeTrace);
  }
  function showResult(d) {
    stopTracePolling();
    closePopovers();
    const v = V[d.verdict] || V["не_подтверждено"];
    anchor.innerHTML = `<div class="pill" id="pill">
      <div class="cmp pillcmp" id="cmpr">${NEEDLE}</div>
      <span style="color:${v.fg}">${v.label}</span>
      ${d.score10 != null ? `<span style="color:#94A3B8;font-weight:400">· ${d.score10}/10</span>` : ""}
    </div>`;
    renderPanel(d, v);
    // Стрелка «доезжает» от верха (Правда) к делению вердикта — двойной rAF, чтобы сработал transition.
    const ang = ANG[d.verdict] != null ? ANG[d.verdict] : ANG["не_подтверждено"];
    const ndl = root.getElementById("cmpr").querySelector(".ndl");
    requestAnimationFrame(() => requestAnimationFrame(() => { ndl.style.transform = "rotate(" + ang + "deg)"; }));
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
    anchor.innerHTML = `<div class="cmp orbcmp idle" id="orb" title="Не удалось проверить — нажмите ещё раз">${NEEDLE}</div>`;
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
    const seenManips = new Set();
    const addManips = (items) => {
      for (const item of Array.isArray(items) ? items : []) {
        const s = String(item || "").replace(/\s+/g, " ").trim();
        const k = s.toLowerCase();
        if (!s || seenManips.has(k)) continue;
        seenManips.add(k);
        manips.push(s);
      }
    };
    if (d.manipulation && d.manipulation.detected && d.manipulation.techniques) addManips(d.manipulation.techniques);
    if (Array.isArray(d.video_signals)) addManips(d.video_signals);
    const slant = d.manipulation && d.manipulation.detected ? d.manipulation.slant : "";
    const topManips = manips.slice(0, 10); // максимум 10 основных приёмов, остальное — лишний шум
    const srcs = (d.sources || []).filter((s) => s && s.url);
    // Второстепенные блоки — под кнопкой «Подробнее», чтобы итог не был «простынёй».
    const details = [
      d.verifiability && VERIF[d.verifiability] ? `<div class="row" style="font-size:12px;color:#64748B"><b style="color:#475569">Как проверяли:</b> ${esc(VERIF[d.verifiability])}${d.expected_evidence ? `<br>${esc(d.expected_evidence)}` : ""}</div>` : "",
      renderUserSignals(d.user_signals),
      renderClaimChecks(d.claim_checks),
      srcs.length ? `<div class="row"><b>Источники:</b>${srcs.map(renderSource).join("")}</div>` : `<div class="row"><b>Источники:</b> <span style="color:#94A3B8">не найдены</span></div>`,
    ].filter(Boolean).join("");
    panel.innerHTML = `
      <span class="x" id="kpx">×</span>
      ${d.summary ? `<div class="row"><b>Кратко:</b> ${esc(d.summary)}</div>` : ""}
      <div class="row"><b>Статус:</b> <span class="status" style="color:${v.fg}">${v.label}${d.score10 != null ? ` · ${d.score10}/10` : ""}</span>${d.status_note ? ` <span style="color:#475569;font-weight:400;font-size:13px">— ${esc(d.status_note)}</span>` : ""}</div>
      ${renderScoreBreakdown(d.score_breakdown)}
      <div class="row"><b>Подача:</b>
        ${topManips.length ? `<span style="color:#B45309">⚠ манипуляции</span><ul class="mlist">${topManips.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>${slant ? `<div style="font-size:12px;color:#475569;margin-top:3px">Направленность: ${esc(slant)}</div>` : ""}` : ` <span class="none">без явных манипуляций</span>`}
      </div>
      ${renderAltView(d.alternative_view)}
      ${details ? `<button class="moreBtn" id="kpmore">Подробнее ▾</button><div class="moreBox" id="kpdetails" style="display:none">${details}</div>` : ""}
      ${settings.showTrace && Array.isArray(d.trace) ? renderTrace(d.trace) : ""}
      <div class="foot">${d.model ? `Модель ИИ: ${esc(d.model)}${d.isVideo ? (d.video_source === "transcript" ? " · по субтитрам" : d.video_source === "none" ? " · видео недоступно" : " · видео") : ""}<br>` : ""}ИИ может ошибаться — проверяйте важное по первоисточникам.</div>
    `;
    root.getElementById("kpx").onclick = () => panel.classList.remove("open");
    const moreBtn = root.getElementById("kpmore");
    if (moreBtn) moreBtn.onclick = () => {
      const box = root.getElementById("kpdetails");
      const shown = box.style.display !== "none";
      box.style.display = shown ? "none" : "block";
      moreBtn.textContent = shown ? "Подробнее ▾" : "Свернуть ▴";
    };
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
    openLifeline(requestId);
    chrome.runtime.sendMessage(
      { type: "verify", requestId, url: location.href, pageType, claim, videoUrl },
      (resp) => {
        // Устаревший ответ: пользователь уже ушёл со страницы или запустил новую проверку
        // (старый fetch при этом отменён через lifeline). Не трогаем UI и чужой lifeline.
        if (requestId !== activeRequestId) return;
        closeLifeline();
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
