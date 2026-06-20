// Sanity — клиент к локальному сервису транскрипции (yt-dlp + faster-whisper).
//
// Включается ТОЛЬКО переменной KUPOL_TRANSCRIBER_URL (напр. http://localhost:8099).
// Если она не задана, сервис недоступен, медленный или вернул пусто — возвращаем null, и
// вызывающий код откатывается на прежний путь (субтитры timedtext → видеопросмотр Gemini).
// Никогда НЕ бросаем: транскрипция — best-effort усиление, а не обязательная зависимость.
//
// ВАЖНО про транспорт: используем встроенный http/https, а НЕ глобальный fetch. У undici
// (движок fetch) есть внутренний bodyTimeout ~300с, который рубит ДОЛГИЕ запросы («fetch
// failed») независимо от нашего AbortController — а транскрипция 30-мин ролика на CPU легко
// дольше. http-клиент даёт честный ОБЩИЙ тайм-кэп без ложного обрыва на пятой минуте.

import http from "node:http";
import https from "node:https";

const SERVICE_URL = (process.env.KUPOL_TRANSCRIBER_URL || "").replace(/\/+$/, "");
// Долгие ролики на CPU транскрибируются минутами — дефолт 45 мин (хватает на часовые видео).
const TIMEOUT_MS = Math.max(30000, parseInt(process.env.KUPOL_TRANSCRIBER_TIMEOUT_MS || "2700000", 10) || 2700000);
const LANG = (process.env.KUPOL_TRANSCRIBER_LANG || "ru").trim();

export function transcriberEnabled() { return !!SERVICE_URL; }

// POST JSON через http/https с жёстким общим тайм-кэпом. Резолвится { status, json } или бросает.
// signal (ctx.signal): клиент отключился → рвём запрос к сайдкару, не дожидаясь конца транскрипции.
function postJson(urlStr, payload, timeoutMs, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error("canceled"), { canceled: true }));
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = u.protocol === "https:" ? https : http;
    const body = Buffer.from(JSON.stringify(payload));
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": body.length },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* json остаётся null */ }
        resolve({ status: res.statusCode || 0, json, raw: data });
      });
    });
    // Жёсткий ОБЩИЙ потолок (не socket-inactivity): транскрипция молчит до готовности.
    const timer = setTimeout(() => { req.destroy(new Error("transcriber timeout")); }, timeoutMs);
    const onAbort = () => req.destroy(Object.assign(new Error("canceled"), { canceled: true }));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); };
    req.on("error", (e) => { cleanup(); reject(e); });
    req.on("close", cleanup);
    req.write(body);
    req.end();
  });
}

// Запрашивает транскрипт ролика у сайдкара. Возвращает { text, segments[], duration, language,
// source:"whisper" } или null. segments несут тайм-коды → естественные границы чанков.
export async function transcribeYouTube(videoUrl, { ctx = null, log = () => {} } = {}) {
  if (!SERVICE_URL) return null;
  if (ctx?.signal?.aborted) { const err = new Error("Проверка отменена: клиент отключился"); err.code = "canceled"; throw err; }
  try {
    log(ctx, "transcribe.start", { service: SERVICE_URL });
    const { status, json, raw } = await postJson(`${SERVICE_URL}/transcribe`, { url: videoUrl, language: LANG }, TIMEOUT_MS, ctx?.signal);
    if (status !== 200) {
      log(ctx, "transcribe.http_error", { status, detail: String(raw || "").slice(0, 200) });
      return null;
    }
    const text = String(json?.text || "").trim();
    if (!text) { log(ctx, "transcribe.empty"); return null; }
    const segments = Array.isArray(json?.segments)
      ? json.segments
          .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || "") }))
          .filter((s) => s.text.trim())
      : [];
    log(ctx, "transcribe.done", { chars: text.length, segments: segments.length, duration: Math.round(Number(json?.duration) || 0) });
    return { text, segments, duration: Number(json?.duration) || 0, language: String(json?.language || LANG), source: "whisper" };
  } catch (e) {
    // Отмена клиента — пробрасываем наверх (пайплайн остановится), это НЕ повод для фолбэка.
    if (e?.canceled || ctx?.signal?.aborted) {
      log(ctx, "transcribe.canceled");
      const err = new Error("Проверка отменена: клиент отключился"); err.code = "canceled"; throw err;
    }
    const timedOut = /timeout/i.test(String(e?.message || ""));
    log(ctx, timedOut ? "transcribe.timeout" : "transcribe.error", { error: String(e?.message || e).slice(0, 200) });
    return null;
  }
}
