// Sanity — service worker (MV3)
// Только проверка через бэкенд. Базы/истории нет.

const SETTINGS_KEY = "kupol_settings";
const DEFAULTS = { backendUrl: "http://localhost:8787", apiToken: "", debugToken: "", showTrace: false };
// Потолок одной проверки на клиенте. Согласован с серверным дедлайном транскрайбера (45 мин),
// иначе клиент рвёт fetch раньше бэкенда и длинные ролики падают в «AbortError» на полпути.
const VERIFY_TIMEOUT_MS = 45 * 60 * 1000;

async function getSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  const s = { ...DEFAULTS, ...(r[SETTINGS_KEY] || {}) };
  return {
    ...s,
    backendUrl: (s.backendUrl || DEFAULTS.backendUrl).trim(),
    apiToken: (s.apiToken || "").trim(),
    debugToken: (s.debugToken || "").trim(),
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8 * 60 * 1000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(settings, includeDebug = false) {
  const headers = {};
  if (settings.apiToken) headers.Authorization = `Bearer ${settings.apiToken}`;
  if (includeDebug) headers["X-Sanity-Debug"] = "1";
  if (includeDebug && settings.debugToken) headers["X-Sanity-Debug-Token"] = settings.debugToken;
  return headers;
}

// requestId → AbortController активной /verify-проверки. Позволяет content-скрипту через
// «lifeline»-порт отменить запрос при уходе со страницы/перезагрузке/редиректе: abort закрывает
// соединение, сервер ловит "close" и сразу освобождает слот in-flight (иначе он «утекал»).
const lifelines = new Map();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "verify-lifeline") return;
  let requestId = null;
  // requestId приходит первым сообщением; остальные — heartbeat-пинги, они лишь держат SW
  // живым (сам факт приёма сбрасывает таймер простоя) и НЕ должны обнулять requestId.
  port.onMessage.addListener((m) => { if (m && m.requestId) requestId = m.requestId; });
  port.onDisconnect.addListener(() => {
    const ctrl = requestId && lifelines.get(requestId);
    if (ctrl) { try { ctrl.abort(); } catch { /* уже завершён */ } }
  });
});

// Keepalive внутри самого service worker: пока идёт хоть одна проверка, каждые 20с дёргаем
// chrome-API — это сбрасывает 30-секундный таймер простоя MV3 НЕЗАВИСИМО от вкладки (таймеры
// в фоновых вкладках тормозятся до 1/мин, поэтому одних пингов из content-скрипта мало).
let inflightVerifies = 0;
let keepAliveTimer = null;
function keepAliveStart() {
  inflightVerifies += 1;
  if (!keepAliveTimer) keepAliveTimer = setInterval(() => { try { chrome.runtime.getPlatformInfo(() => {}); } catch { /* ignore */ } }, 20000);
}
function keepAliveStop() {
  inflightVerifies = Math.max(0, inflightVerifies - 1);
  if (inflightVerifies === 0 && keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

async function postJson(url, payload, settings) {
  const requestId = payload.requestId || "";
  const ctrl = new AbortController();
  if (requestId) lifelines.set(requestId, ctrl);
  keepAliveStart();
  // Таймаут отменяет с понятной причиной (она попадёт в текст ошибки). Отмена через lifeline
  // (уход со страницы) идёт без причины — её ответ всё равно отбрасывается как устаревший.
  const timer = setTimeout(
    () => ctrl.abort(new DOMException(`Проверка заняла больше ${Math.round(VERIFY_TIMEOUT_MS / 60000)} мин и была прервана`, "TimeoutError")),
    VERIFY_TIMEOUT_MS,
  );
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sanity-Request-Id": requestId,
        ...authHeaders(settings, !!settings.showTrace),
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* нет тела */ }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
    if (requestId) lifelines.delete(requestId);
    keepAliveStop();
  }
}
function verifyUrl(settings) {
  let b = (settings.backendUrl || "").trim().replace(/\/+$/, "").replace(/\/verify$/i, "");
  return b + "/verify";
}
function traceUrl(settings, requestId) {
  let b = (settings.backendUrl || "").trim().replace(/\/+$/, "").replace(/\/verify$/i, "");
  return b + "/debug/trace/" + encodeURIComponent(requestId);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "verify") {
    (async () => {
      try {
        const s = await getSettings();
        const { status, data } = await postJson(verifyUrl(s),
          { requestId: msg.requestId || "", url: msg.url, pageType: msg.pageType, claim: msg.claim, videoUrl: msg.videoUrl || "" }, s);
        const trace = s.showTrace ? (data?.trace || []) : [];
        if (status === 429) { sendResponse({ ok: false, code: "rate_limit", error: data?.error || "Лимит проверок исчерпан", requestId: data?.requestId, trace, showTrace: s.showTrace }); return; }
        if (status !== 200 || !data || data.error) { sendResponse({ ok: false, error: data?.error || ("HTTP " + status), requestId: data?.requestId, trace, showTrace: s.showTrace }); return; }
        if (!s.showTrace) delete data.trace;
        sendResponse({ ok: true, verdict: data, showTrace: s.showTrace });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  if (msg.type === "trace") {
    (async () => {
      try {
        const s = await getSettings();
        if (!s.showTrace || !s.backendUrl || !msg.requestId) { sendResponse({ ok: false, error: "trace unavailable" }); return; }
        const res = await fetchWithTimeout(traceUrl(s, msg.requestId), { headers: authHeaders(s, true) }, 8000);
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) { sendResponse({ ok: false, error: data?.error || ("HTTP " + res.status) }); return; }
        sendResponse({ ok: true, trace: data });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
});
