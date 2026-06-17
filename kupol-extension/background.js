// Sanity — service worker (MV3)
// Только проверка через бэкенд. Базы/истории нет.

const SETTINGS_KEY = "kupol_settings";
const DEFAULTS = { backendUrl: "http://localhost:8787", showTrace: false };

async function getSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  const s = { ...DEFAULTS, ...(r[SETTINGS_KEY] || {}) };
  return { ...s, backendUrl: (s.backendUrl || DEFAULTS.backendUrl).trim() };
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

async function postJson(url, payload) {
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Sanity-Request-Id": payload.requestId || "" },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await res.json(); } catch { /* нет тела */ }
  return { status: res.status, data };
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
          { requestId: msg.requestId || "", url: msg.url, pageType: msg.pageType, claim: msg.claim, videoUrl: msg.videoUrl || "" });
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
        const res = await fetchWithTimeout(traceUrl(s, msg.requestId), {}, 8000);
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) { sendResponse({ ok: false, error: data?.error || ("HTTP " + res.status) }); return; }
        sendResponse({ ok: true, trace: data });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
});
