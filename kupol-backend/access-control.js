// Operational access layer for hosted Sanity.
//
// This is intentionally separate from fact-checking logic: it tracks only service usage
// (counts, budget units, model calls), never claims, page text, URLs, or verdicts.

import crypto from "crypto";
import fs from "fs";
import path from "path";

const env = process.env;

function parseList(value) {
  return String(value || "").split(",").map((x) => x.trim()).filter(Boolean);
}

function intEnv(name, fallback, lo = 0) {
  const n = parseInt(env[name] || "", 10);
  return Number.isFinite(n) && n >= lo ? n : fallback;
}

function flagEnv(name, fallback = false) {
  const raw = env[name];
  if (raw == null || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function minuteKey() {
  return new Date().toISOString().slice(0, 16);
}

function sha(value, len = 16) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, len);
}

function tokenHash(token) {
  return sha(`token:${token}`, 32);
}

function safeEq(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function bearer(req) {
  const h = req.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

function localIp(ip) {
  const s = String(ip || "");
  return s === "::1" || s === "127.0.0.1" || s === "::ffff:127.0.0.1" || s.startsWith("::ffff:127.");
}

function parseTokenEntry(entry, index, defaults) {
  // Supported:
  //   token
  //   label:token
  //   label:token:dailyRequests
  //   label:token:dailyRequests:dailyUnits
  const parts = String(entry || "").split(":");
  const token = parts.length === 1 ? parts[0].trim() : parts[1].trim();
  if (!token) return null;
  const hash = tokenHash(token);
  const label = (parts.length === 1 ? "" : parts[0]).trim() || `client-${index + 1}-${hash.slice(0, 6)}`;
  const dailyRequests = parseInt(parts[2] || "", 10);
  const dailyUnits = parseInt(parts[3] || "", 10);
  return {
    id: `token:${hash.slice(0, 16)}`,
    hash,
    label,
    dailyRequests: Number.isFinite(dailyRequests) && dailyRequests >= 0 ? dailyRequests : defaults.clientDailyRequests,
    dailyUnits: Number.isFinite(dailyUnits) && dailyUnits >= 0 ? dailyUnits : defaults.clientDailyUnits,
    perMinute: defaults.clientPerMinute,
  };
}

const defaults = {
  clientDailyRequests: intEnv("SANITY_CLIENT_DAILY_REQUESTS", 10000),
  clientDailyUnits: intEnv("SANITY_CLIENT_DAILY_UNITS", 10000),
  clientPerMinute: intEnv("SANITY_CLIENT_RPM", 6),
};

const tokenEntries = parseList(env.SANITY_ACCESS_TOKENS);
const tokenClients = new Map();
for (const [i, entry] of tokenEntries.entries()) {
  const client = parseTokenEntry(entry, i, defaults);
  if (client) tokenClients.set(client.hash, client);
}

const requireAuthEnv = flagEnv("SANITY_REQUIRE_AUTH", false);

export const accessConfig = {
  authRequired: requireAuthEnv || tokenClients.size > 0,
  publicAccess: flagEnv("SANITY_PUBLIC_ACCESS", !requireAuthEnv && tokenClients.size === 0),
  tokenCount: tokenClients.size,
  globalDailyRequests: intEnv("SANITY_GLOBAL_DAILY_REQUESTS", 10000),
  globalDailyUnits: intEnv("SANITY_DAILY_BUDGET_UNITS", 10000),
  maxConcurrent: intEnv("SANITY_MAX_CONCURRENT", 2),
  clientMaxConcurrent: intEnv("SANITY_CLIENT_MAX_CONCURRENT", 1),
  clientDailyRequests: defaults.clientDailyRequests,
  clientDailyUnits: defaults.clientDailyUnits,
  clientPerMinute: defaults.clientPerMinute,
  requestUnitCost: intEnv("SANITY_REQUEST_UNIT_COST", 1),
  flashUnitCost: intEnv("SANITY_UNIT_COST_FLASH", 10),
  flashLiteUnitCost: intEnv("SANITY_UNIT_COST_FLASH_LITE", 2),
  defaultModelUnitCost: intEnv("SANITY_UNIT_COST_MODEL_DEFAULT", 5),
  traceConsole: flagEnv("SANITY_TRACE_CONSOLE", false),
  debugPublic: flagEnv("SANITY_DEBUG_PUBLIC", false),
  hasDebugToken: !!env.SANITY_DEBUG_TOKEN,
};

const usageFile = path.resolve(env.SANITY_USAGE_FILE || path.join(process.cwd(), "data", "usage.json"));
let usage = loadUsage();
let globalInFlight = 0;
const clientInFlight = new Map();

function emptyUsage() {
  return {
    date: todayKey(),
    global: { requests: 0, completed: 0, errors: 0, denied: 0, units: 0, geminiCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    clients: {},
  };
}

function loadUsage() {
  try {
    const parsed = JSON.parse(fs.readFileSync(usageFile, "utf8"));
    if (parsed?.date === todayKey() && parsed.global && parsed.clients) return parsed;
  } catch {
    // Missing or malformed usage file: start a fresh day.
  }
  return emptyUsage();
}

function saveUsage() {
  try {
    fs.mkdirSync(path.dirname(usageFile), { recursive: true });
    fs.writeFileSync(`${usageFile}.tmp`, JSON.stringify(usage, null, 2));
    fs.renameSync(`${usageFile}.tmp`, usageFile);
  } catch (e) {
    console.warn(`[usage] could not persist usage ledger: ${e.message}`);
  }
}

function rollDayIfNeeded() {
  if (usage.date !== todayKey()) {
    usage = emptyUsage();
    saveUsage();
  }
}

function clientRecord(client) {
  rollDayIfNeeded();
  const id = client.id;
  if (!usage.clients[id]) {
    usage.clients[id] = {
      id,
      label: client.label,
      requests: 0,
      completed: 0,
      errors: 0,
      denied: 0,
      units: 0,
      geminiCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      minute: "",
      minuteRequests: 0,
      byModel: {},
    };
  }
  return usage.clients[id];
}

function publicClient(req) {
  const salt = env.SANITY_USAGE_SALT || "sanity-local";
  const ipHash = sha(`${salt}:${req.ip || req.socket?.remoteAddress || "unknown"}`, 12);
  return makeUsageClient({
    id: `anon:${ipHash}`,
    label: `anon-${ipHash}`,
  });
}

function fail(status, code, error) {
  return { ok: false, status, code, error };
}

export function authenticateRequest(req) {
  const rawToken = (req.get("x-sanity-access-token") || bearer(req)).trim();

  if (rawToken) {
    const hash = tokenHash(rawToken);
    const client = tokenClients.get(hash);
    if (client) return { ok: true, client };
    return fail(403, "invalid_token", "Неверный токен доступа");
  }

  if (!accessConfig.authRequired || accessConfig.publicAccess) {
    return { ok: true, client: publicClient(req) };
  }

  if (accessConfig.tokenCount === 0) {
    return fail(503, "auth_not_configured", "Доступ по токену обязателен, но SANITY_ACCESS_TOKENS не задан");
  }
  return fail(401, "auth_required", "Нужен токен доступа");
}

function canStart(client) {
  rollDayIfNeeded();
  const rec = clientRecord(client);
  const nowMinute = minuteKey();
  if (rec.minute !== nowMinute) {
    rec.minute = nowMinute;
    rec.minuteRequests = 0;
  }

  if (globalInFlight >= accessConfig.maxConcurrent) return fail(429, "server_busy", "Сервис занят: превышен общий лимит параллельных проверок");
  if ((clientInFlight.get(client.id) || 0) >= accessConfig.clientMaxConcurrent) return fail(429, "client_busy", "У вас уже есть активная проверка");
  if (usage.global.requests + 1 > accessConfig.globalDailyRequests) return fail(429, "global_daily_limit", "Суточный лимит проверок сервиса исчерпан");
  if (usage.global.units + accessConfig.requestUnitCost > accessConfig.globalDailyUnits) return fail(429, "global_budget_limit", "Суточный бюджет сервиса исчерпан");
  if (rec.requests + 1 > client.dailyRequests) return fail(429, "client_daily_limit", "Ваш суточный лимит проверок исчерпан");
  if (rec.units + accessConfig.requestUnitCost > client.dailyUnits) return fail(429, "client_budget_limit", "Ваш суточный бюджет проверок исчерпан");
  if (rec.minuteRequests + 1 > client.perMinute) return fail(429, "client_rate_limit", "Слишком много проверок за минуту");
  return { ok: true, rec };
}

export function makeUsageClient({ id, label, dailyRequests, dailyUnits, perMinute }) {
  const safeId = String(id || "").trim();
  if (!safeId) throw new Error("usage client id is required");
  return {
    id: safeId,
    label: String(label || safeId).trim(),
    dailyRequests: Number.isFinite(Number(dailyRequests)) ? Number(dailyRequests) : accessConfig.clientDailyRequests,
    dailyUnits: Number.isFinite(Number(dailyUnits)) ? Number(dailyUnits) : accessConfig.clientDailyUnits,
    perMinute: Number.isFinite(Number(perMinute)) ? Number(perMinute) : accessConfig.clientPerMinute,
  };
}

export function beginUsage(client) {
  const start = canStart(client);
  if (!start.ok) {
    usage.global.denied += 1;
    if (client) clientRecord(client).denied += 1;
    saveUsage();
    return start;
  }

  const rec = start.rec;
  usage.global.requests += 1;
  usage.global.units += accessConfig.requestUnitCost;
  rec.requests += 1;
  rec.units += accessConfig.requestUnitCost;
  rec.minuteRequests += 1;
  globalInFlight += 1;
  clientInFlight.set(client.id, (clientInFlight.get(client.id) || 0) + 1);
  saveUsage();

  return {
    ok: true,
    client,
    dailyRemaining: Math.max(0, client.dailyRequests - rec.requests),
    budgetRemaining: Math.max(0, client.dailyUnits - rec.units),
    finish(statusCode = 200) {
      finishRequest(client, statusCode);
    },
  };
}

export function requireAccess(req, res, next) {
  const auth = authenticateRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error, code: auth.code });

  const usageStart = beginUsage(auth.client);
  if (!usageStart.ok) {
    return res.status(usageStart.status).json({ error: usageStart.error, code: usageStart.code });
  }

  req.sanityClient = auth.client;
  req.sanityUsageStarted = true;
  res.set("X-Sanity-Client", auth.client.label);
  res.set("X-Sanity-Daily-Remaining", String(usageStart.dailyRemaining));
  res.set("X-Sanity-Budget-Remaining", String(usageStart.budgetRemaining));
  // Освобождаем слот ровно один раз: "finish" — нормальный ответ; "close" — оборванное
  // соединение (MV3 усыпил service worker на долгой видео-проверке, таймаут, закрытая вкладка).
  // Без обработки "close" счётчик in-flight «утекал» и навсегда блокировал клиента (client_busy).
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    usageStart.finish(res.statusCode);
  };
  res.on("finish", settle);
  res.on("close", settle);
  next();
}

function finishRequest(client, statusCode) {
  if (!client) return;
  rollDayIfNeeded();
  globalInFlight = Math.max(0, globalInFlight - 1);
  clientInFlight.set(client.id, Math.max(0, (clientInFlight.get(client.id) || 0) - 1));
  const rec = clientRecord(client);
  if (statusCode >= 200 && statusCode < 400) {
    usage.global.completed += 1;
    rec.completed += 1;
  } else {
    usage.global.errors += 1;
    rec.errors += 1;
  }
  saveUsage();
}

function costForModel(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("flash-lite")) return accessConfig.flashLiteUnitCost;
  if (m.includes("flash")) return accessConfig.flashUnitCost;
  return accessConfig.defaultModelUnitCost;
}

export function recordGeminiCall(client, model, usageMetadata = {}) {
  if (!client) return;
  rollDayIfNeeded();
  const rec = clientRecord(client);
  const units = costForModel(model);
  const inputTokens = Number(usageMetadata.promptTokenCount || usageMetadata.inputTokenCount || 0) || 0;
  const outputTokens = Number(usageMetadata.candidatesTokenCount || usageMetadata.outputTokenCount || 0) || 0;
  const totalTokens = Number(usageMetadata.totalTokenCount || inputTokens + outputTokens || 0) || 0;

  usage.global.units += units;
  usage.global.geminiCalls += 1;
  usage.global.inputTokens += inputTokens;
  usage.global.outputTokens += outputTokens;
  usage.global.totalTokens += totalTokens;

  rec.units += units;
  rec.geminiCalls += 1;
  rec.inputTokens += inputTokens;
  rec.outputTokens += outputTokens;
  rec.totalTokens += totalTokens;
  rec.byModel[model] = rec.byModel[model] || { calls: 0, units: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  rec.byModel[model].calls += 1;
  rec.byModel[model].units += units;
  rec.byModel[model].inputTokens += inputTokens;
  rec.byModel[model].outputTokens += outputTokens;
  rec.byModel[model].totalTokens += totalTokens;
  saveUsage();
}

function debugToken(req) {
  return (req.get("x-sanity-debug-token") || bearer(req)).trim();
}

export function canSeeDebug(req) {
  if (accessConfig.debugPublic) return true;
  if (env.SANITY_DEBUG_TOKEN && safeEq(debugToken(req), env.SANITY_DEBUG_TOKEN)) return true;
  if (!accessConfig.authRequired && localIp(req.ip || req.socket?.remoteAddress)) return true;
  return false;
}

export function wantsTrace(req) {
  return ["1", "true", "yes", "on"].includes(String(req.get("x-sanity-debug") || "").toLowerCase());
}

export function requireDebugAccess(req, res, next) {
  if (canSeeDebug(req)) return next();
  return res.status(403).json({ error: "debug access denied", code: "debug_forbidden" });
}

export function usageSnapshot() {
  rollDayIfNeeded();
  return {
    date: usage.date,
    config: {
      authRequired: accessConfig.authRequired,
      publicAccess: accessConfig.publicAccess,
      tokenCount: accessConfig.tokenCount,
      globalDailyRequests: accessConfig.globalDailyRequests,
      globalDailyUnits: accessConfig.globalDailyUnits,
      maxConcurrent: accessConfig.maxConcurrent,
      clientMaxConcurrent: accessConfig.clientMaxConcurrent,
      clientDailyRequests: accessConfig.clientDailyRequests,
      clientDailyUnits: accessConfig.clientDailyUnits,
      clientPerMinute: accessConfig.clientPerMinute,
    },
    inFlight: {
      global: globalInFlight,
      clients: Object.fromEntries([...clientInFlight.entries()].filter(([, n]) => n > 0)),
    },
    global: usage.global,
    clients: Object.values(usage.clients).map((c) => ({
      id: c.id,
      label: c.label,
      requests: c.requests,
      completed: c.completed,
      errors: c.errors,
      denied: c.denied,
      units: c.units,
      geminiCalls: c.geminiCalls,
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      totalTokens: c.totalTokens,
      byModel: c.byModel,
    })),
  };
}

function escapeRegex(s) {
  return String(s).replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function originMatches(origin, pattern) {
  if (pattern === "*") return true;
  if (origin === pattern) return true;
  if (pattern.includes("*")) {
    const re = new RegExp(`^${escapeRegex(pattern).replace(/\*/g, ".*")}$`);
    return re.test(origin);
  }
  return false;
}

export function corsOptions() {
  const allowed = parseList(env.SANITY_CORS_ORIGINS);
  return {
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      if (!allowed.length) return cb(null, true);
      if (allowed.some((p) => originMatches(origin, p))) return cb(null, true);
      return cb(null, false);
    },
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Sanity-Access-Token",
      "X-Sanity-Request-Id",
      "X-Sanity-Debug",
      "X-Sanity-Debug-Token",
    ],
    methods: ["GET", "POST", "OPTIONS"],
    maxAge: 600,
  };
}
