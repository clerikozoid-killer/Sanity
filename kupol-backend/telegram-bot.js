// Optional Telegram Bot API adapter.
//
// It uses long polling so the local/VPS deployment does not need a public webhook URL.
// Do not run several backend instances with TELEGRAM_BOT_ENABLED=1 at the same time.

import crypto from "crypto";
import { beginUsage, makeUsageClient } from "./access-control.js";

const env = process.env;
const TG_MESSAGE_LIMIT = 4096;

function flagEnv(name, fallback = false) {
  const raw = env[name];
  if (raw == null || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
}

function intEnv(name, fallback, lo = 0) {
  const n = parseInt(env[name] || "", 10);
  return Number.isFinite(n) && n >= lo ? n : fallback;
}

function parseList(value) {
  return String(value || "").split(",").map((x) => x.trim()).filter(Boolean);
}

function sha(value, len = 12) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, len);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function short(s, n = 3800) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
}

function firstUrl(text) {
  const m = String(text || "").match(/https?:\/\/[^\s<>"')]+/i);
  return m ? m[0] : "";
}

function isYouTube(u) {
  return /(?:youtube\.com\/watch|youtu\.be\/|youtube\.com\/shorts\/)/i.test(u || "");
}

function commandOf(text) {
  const m = String(text || "").trim().match(/^\/([a-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  return m ? { name: m[1].toLowerCase(), rest: (m[2] || "").trim() } : null;
}

function removeCheckCommand(text) {
  const cmd = commandOf(text);
  if (!cmd || !["check", "sanity"].includes(cmd.name)) return String(text || "").trim();
  return cmd.rest;
}

function messageText(message) {
  return String(message?.text || message?.caption || message?.quote?.text || "").trim();
}

function forwardedLabel(message) {
  const o = message?.forward_origin;
  if (!o) return "";
  if (o.type === "channel") {
    const chat = o.chat || {};
    return `Переслано из канала: ${chat.title || chat.username || chat.id || "неизвестно"}`;
  }
  if (o.type === "chat") {
    const chat = o.sender_chat || {};
    return `Переслано из чата: ${chat.title || chat.username || chat.id || "неизвестно"}`;
  }
  if (o.type === "user") {
    const u = o.sender_user || {};
    const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || u.id || "пользователь";
    return `Переслано от: ${name}`;
  }
  if (o.type === "hidden_user") return `Переслано от: ${o.sender_user_name || "скрытый отправитель"}`;
  return "Пересланное сообщение";
}

function claimFromMessage(message, cfg) {
  const text = messageText(message);
  const label = forwardedLabel(message);
  return [label, text].filter(Boolean).join("\n\n").slice(0, cfg.maxChars);
}

function chunkText(text, limit = TG_MESSAGE_LIMIT - 200) {
  const src = String(text || "");
  const chunks = [];
  let rest = src;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function formatResult(d) {
  const score10 = d.score10 ?? Math.max(0, Math.min(10, Math.round((Number(d.confidence) || 0) / 10)));
  const lines = [
    `${d.verdict || "результат"} · ${score10}/10`,
    "",
  ];
  if (d.claim) lines.push(`Что проверялось: ${short(d.claim, 500)}`, "");
  if (d.summary) lines.push(`Кратко: ${short(d.summary, 700)}`, "");
  if (d.reason) lines.push(`Почему: ${short(d.reason, 900)}`, "");
  if (d.what_would_change) lines.push(`Что изменило бы вывод: ${short(d.what_would_change, 500)}`, "");

  const signals = d.user_signals || {};
  const red = Array.isArray(signals.red) ? signals.red.slice(0, 3) : [];
  const yellow = Array.isArray(signals.yellow) ? signals.yellow.slice(0, 3) : [];
  const green = Array.isArray(signals.green) ? signals.green.slice(0, 3) : [];
  if (red.length || yellow.length || green.length) {
    lines.push("Сигналы:");
    for (const x of red) lines.push(`- Риск: ${short(x, 180)}`);
    for (const x of yellow) lines.push(`- Осторожно: ${short(x, 180)}`);
    for (const x of green) lines.push(`- Плюс: ${short(x, 180)}`);
    lines.push("");
  }

  const sources = Array.isArray(d.sources) ? d.sources.slice(0, 5) : [];
  if (sources.length) {
    lines.push("Источники:");
    for (const s of sources) {
      const title = short(s.title || s.domain || s.url, 120);
      const stance = s.stance_label || s.stance || "";
      lines.push(`- ${title}${stance ? ` (${stance})` : ""}`);
      if (s.url) lines.push(`  ${s.url}`);
    }
  }
  return lines.join("\n").trim();
}

function helpText() {
  return [
    "Sanity проверяет утверждения через тот же backend, что и расширение.",
    "",
    "В личном чате просто отправьте текст, ссылку, YouTube URL или перешлите сообщение.",
    "В группе используйте /check <текст или ссылка>.",
    "Чтобы проверить конкретное сообщение в группе: ответьте на него командой /check.",
    "",
    "Команды:",
    "/check <текст> — проверить информацию",
    "/help — подсказка",
  ].join("\n");
}

function telegramClientForMessage(message) {
  const chatId = message.chat?.id;
  const salt = env.SANITY_USAGE_SALT || "sanity-local";
  const hash = sha(`${salt}:telegram:${chatId}`, 12);
  return makeUsageClient({
    id: `telegram:${hash}`,
    label: `tg-${hash}`,
    dailyRequests: intEnv("TELEGRAM_BOT_DAILY_REQUESTS", intEnv("SANITY_CLIENT_DAILY_REQUESTS", 10)),
    dailyUnits: intEnv("TELEGRAM_BOT_DAILY_UNITS", intEnv("SANITY_CLIENT_DAILY_UNITS", 120)),
    perMinute: intEnv("TELEGRAM_BOT_RPM", intEnv("SANITY_CLIENT_RPM", 3)),
  });
}

function allowed(message, cfg) {
  const chatId = String(message.chat?.id || "");
  const userId = String(message.from?.id || "");
  const username = message.from?.username ? `@${String(message.from.username).toLowerCase()}` : "";
  const chatUsername = message.chat?.username ? `@${String(message.chat.username).toLowerCase()}` : "";
  if (cfg.allowed.size) return cfg.allowed.has(chatId) || cfg.allowed.has(userId) || (username && cfg.allowed.has(username)) || (chatUsername && cfg.allowed.has(chatUsername));
  if (message.chat?.type === "private") return true;
  return cfg.publicGroups;
}

function shouldHandle(message, cfg) {
  const text = message.text || message.caption || "";
  const cmd = commandOf(text);
  if (cmd && ["start", "help", "check", "sanity"].includes(cmd.name)) return true;
  if (message.chat?.type !== "private") return false;
  if (message.forward_origin && messageText(message)) return true;
  if (message.forward_origin && cfg.checkForwardsWithoutText) return true;
  return !!messageText(message);
}

function payloadFromMessage(message, cfg) {
  const raw = message.text || message.caption || "";
  const cmd = commandOf(raw);
  let claim = "";
  if (cmd && ["check", "sanity"].includes(cmd.name) && cmd.rest) {
    claim = cmd.rest.slice(0, cfg.maxChars);
  } else if (cmd && ["check", "sanity"].includes(cmd.name) && message.reply_to_message) {
    claim = claimFromMessage(message.reply_to_message, cfg);
  } else if (cmd && ["check", "sanity"].includes(cmd.name) && message.external_reply?.quote?.text) {
    claim = String(message.external_reply.quote.text).trim().slice(0, cfg.maxChars);
  } else {
    claim = removeCheckCommand(claimFromMessage(message, cfg)).slice(0, cfg.maxChars);
  }
  const url = firstUrl(claim);
  const videoUrl = isYouTube(url) ? url : "";
  return {
    url,
    videoUrl,
    pageType: videoUrl ? "video" : "generic",
    claim,
  };
}

export function telegramConfig() {
  return {
    enabled: flagEnv("TELEGRAM_BOT_ENABLED", false),
    token: String(env.TELEGRAM_BOT_TOKEN || "").trim(),
    apiBase: String(env.TELEGRAM_BOT_API_BASE || "https://api.telegram.org").replace(/\/+$/, ""),
    publicGroups: flagEnv("TELEGRAM_BOT_PUBLIC_GROUPS", false),
    allowed: new Set(parseList(env.TELEGRAM_BOT_ALLOWED_CHATS).map((x) => x.toLowerCase())),
    maxChars: intEnv("TELEGRAM_BOT_MAX_CHARS", 4000, 200),
    pollTimeoutSec: intEnv("TELEGRAM_BOT_POLL_TIMEOUT", 25, 1),
    dropWebhook: flagEnv("TELEGRAM_BOT_DROP_WEBHOOK", false),
    setCommands: flagEnv("TELEGRAM_BOT_SET_COMMANDS", true),
    checkForwardsWithoutText: flagEnv("TELEGRAM_BOT_CHECK_EMPTY_FORWARDS", false),
  };
}

export function startTelegramBot({ verify }) {
  const cfg = telegramConfig();
  if (!cfg.enabled) return { enabled: false, stop() {} };
  if (!cfg.token) {
    console.warn("[telegram] TELEGRAM_BOT_ENABLED=1, но TELEGRAM_BOT_TOKEN не задан — бот не запущен.");
    return { enabled: false, stop() {} };
  }

  let stopped = false;
  let offset = 0;
  const endpoint = (method) => `${cfg.apiBase}/bot${cfg.token}/${method}`;

  async function api(method, body = {}, timeoutMs = 35000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint(method), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        const retry = data?.parameters?.retry_after;
        const err = new Error(data?.description || `Telegram HTTP ${res.status}`);
        err.retryAfter = retry;
        throw err;
      }
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendMessage(chatId, text, extra = {}) {
    for (const part of chunkText(text)) {
      await api("sendMessage", {
        chat_id: chatId,
        text: part,
        disable_web_page_preview: true,
        ...extra,
      }, 15000);
    }
  }

  async function setupCommands() {
    if (!cfg.setCommands) return;
    await api("setMyCommands", {
      commands: [
        { command: "check", description: "Проверить информацию" },
        { command: "help", description: "Как пользоваться ботом" },
      ],
    }, 15000).catch((e) => {
      console.warn(`[telegram] setMyCommands failed: ${e.message}`);
    });
  }

  async function handleMessage(message) {
    const chatId = message.chat?.id;
    if (!chatId || !shouldHandle(message, cfg)) return;

    const text = message.text || message.caption || "";
    const cmd = commandOf(text);
    if (cmd && ["start", "help"].includes(cmd.name)) {
      await sendMessage(chatId, helpText(), { reply_to_message_id: message.message_id });
      return;
    }

    if (!allowed(message, cfg)) {
      await sendMessage(chatId, "Этот бот закрыт для этого чата. Попросите владельца добавить chat/user id в TELEGRAM_BOT_ALLOWED_CHATS.", { reply_to_message_id: message.message_id });
      return;
    }

    const payload = payloadFromMessage(message, cfg);
    if (!payload.claim && !payload.videoUrl) {
      await sendMessage(chatId, "Пришлите текст, ссылку, YouTube URL, перешлите сообщение или ответьте /check на сообщение в группе.", { reply_to_message_id: message.message_id });
      return;
    }

    const client = telegramClientForMessage(message);
    const usage = beginUsage(client);
    if (!usage.ok) {
      await sendMessage(chatId, usage.error || "Лимит проверок исчерпан.", { reply_to_message_id: message.message_id });
      return;
    }

    await api("sendChatAction", { chat_id: chatId, action: "typing" }, 8000).catch(() => {});
    await sendMessage(chatId, "Принял. Проверяю, это может занять минуту.", { reply_to_message_id: message.message_id });

    let statusCode = 200;
    try {
      const result = await verify({
        payload,
        client,
        traceMeta: {
          channel: "telegram",
          client: client.label,
          pageType: payload.pageType,
          hasUrl: !!payload.url,
          hasVideoUrl: !!payload.videoUrl,
        },
      });
      await sendMessage(chatId, formatResult(result.verdict));
    } catch (e) {
      statusCode = e.code === "rate_limit" ? 429 : 502;
      await sendMessage(chatId, `Не смог проверить: ${short(e.message || e, 800)}`);
    } finally {
      usage.finish(statusCode);
    }
  }

  async function handleUpdate(update) {
    if (update.message) await handleMessage(update.message);
  }

  async function loop() {
    console.log("[telegram] bot polling started");
    await setupCommands();
    if (cfg.dropWebhook) {
      await api("deleteWebhook", { drop_pending_updates: false }, 15000).catch((e) => {
        console.warn(`[telegram] deleteWebhook failed: ${e.message}`);
      });
    }

    while (!stopped) {
      try {
        const updates = await api("getUpdates", {
          offset,
          timeout: cfg.pollTimeoutSec,
          allowed_updates: ["message"],
        }, (cfg.pollTimeoutSec + 10) * 1000);
        for (const update of updates) {
          offset = Math.max(offset, update.update_id + 1);
          handleUpdate(update).catch((e) => console.warn(`[telegram] update failed: ${e.message}`));
        }
      } catch (e) {
        if (!stopped) {
          console.warn(`[telegram] polling error: ${e.message}`);
          await sleep(Math.max(1000, Number(e.retryAfter || 2) * 1000));
        }
      }
    }
    console.log("[telegram] bot polling stopped");
  }

  loop().catch((e) => console.warn(`[telegram] bot stopped after fatal error: ${e.message}`));
  return {
    enabled: true,
    stop() { stopped = true; },
  };
}
