// Sanity — чанкинг транскрипта и приоритизация утверждений.
//
// Чистый модуль: БЕЗ сети и без знания про Gemini (легко тестируется). Назначение:
//   1) нарезать длинный транскрипт на управляемые куски — по тайм-кодам Whisper, а если
//      их нет, по символам/предложениям;
//   2) из множества извлечённых по чанкам утверждений собрать ПРИОРИТЕЗИРОВАННЫЙ,
//      дедуплицированный список: вверх — проверяемое (имена, даты, ссылки на исследования,
//      книги, документы, суды), вниз — расплывчатые хедж-цифры («60%, если не больше»),
//      которые раньше необоснованно тащили на себя весь вердикт ролика.
//
// Промпты чанк-извлечения и опционального визуального прохода тоже здесь — это часть
// той же контрактной логики «что считать утверждением».

const DEFAULTS = {
  maxChars: 1500,     // целевой размер чанка по символам
  maxChunks: 12,      // потолок числа чанков (бюджет извлечения)
  minChunkChars: 400, // мельче не дробим
};

// Делит транскрипт на чанки. С тайм-кодами Whisper группируем сегменты до целевого размера
// (границы кусков совпадают с естественными паузами речи); без них режем по предложениям.
export function chunkTranscript({ text = "", segments = [] } = {}, opts = {}) {
  const { maxChars, maxChunks, minChunkChars } = { ...DEFAULTS, ...opts };
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const segs = (Array.isArray(segments) ? segments : []).filter((s) => s && String(s.text || "").trim());
  const total = segs.length ? segs.reduce((n, s) => n + String(s.text).length, 0) : clean.length;
  if (!total) return [];
  // целимся в ~maxChunks кусков, но не мельче minChunkChars и не крупнее maxChars
  const target = Math.max(minChunkChars, Math.min(maxChars, Math.ceil(total / maxChunks)));

  if (segs.length) {
    const chunks = [];
    let buf = [], start = null, len = 0;
    const flush = () => {
      if (!buf.length) return;
      chunks.push({
        text: buf.map((s) => String(s.text).trim()).join(" ").replace(/\s+/g, " ").trim(),
        start: start ?? 0,
        end: Number(buf[buf.length - 1].end) || start || 0,
      });
      buf = []; len = 0; start = null;
    };
    for (const s of segs) {
      if (start === null) start = Number(s.start) || 0;
      buf.push(s); len += String(s.text).length;
      if (len >= target) flush();
    }
    flush();
    return capChunks(chunks, maxChunks);
  }

  // нет тайм-кодов → режем по предложениям, жадно набирая до target
  const sentences = clean.split(/(?<=[.!?…])\s+/);
  const chunks = [];
  let buf = "";
  for (const sent of sentences) {
    if (buf && (buf.length + sent.length) > target) { chunks.push({ text: buf.trim() }); buf = ""; }
    buf += (buf ? " " : "") + sent;
  }
  if (buf.trim()) chunks.push({ text: buf.trim() });
  return capChunks(chunks, maxChunks);
}

// Не даём числу чанков превысить потолок: хвост сливаем в последний разрешённый, чтобы не
// потерять конец ролика (там часто выводы/итоги).
function capChunks(chunks, maxChunks) {
  if (chunks.length <= maxChunks) return chunks;
  const head = chunks.slice(0, maxChunks - 1);
  const tail = chunks.slice(maxChunks - 1);
  head.push({
    text: tail.map((c) => c.text).join(" ").replace(/\s+/g, " ").trim(),
    start: tail[0]?.start,
    end: tail[tail.length - 1]?.end,
  });
  return head;
}

// --- приоритизация утверждений -------------------------------------------------------------

const HEDGE_RE = /(если не больше|наверн|мне кажется|я думаю|по-моему|вроде бы|как-то так|где-то около|плюс-минус|условно говоря|примерно говоря|кажется)/i;
const SOURCE_RE = /(исследован|согласно|по данным|эксперт|университет|диссертац|профессор|академи|книг[аеуи]|статья|статьи|доклад|forbes|форбс|рбк|вшэ|ран\b|воз\b|опубликов|учёны|учены|суд[аеуо]?\b|экспертиз|расследован|биограф)/i;
const NUM_RE = /(\b\d{1,3}\s?%|\b\d{2,}\b)/;
const YEAR_RE = /\b(18|19|20)\d{2}\b/;
// заглавная буква НЕ в начале строки (после буквы/цифры и пробела) — эвристика на имя собственное
const PROPER_RE = /(?<=[a-zа-яё0-9,»)]\s)[A-ZА-ЯЁ][A-Za-zА-Яа-яёЁ-]{2,}/g;

// Балл «насколько утверждение проверяемо/нагруженно». Чем выше — тем раньше попадёт в проверку.
export function scoreClaim(claim) {
  const s = String(claim || "");
  let score = 0;
  if (YEAR_RE.test(s)) score += 3;                 // конкретная дата
  if (SOURCE_RE.test(s)) score += 3;               // назван источник/исследование/орган/суд
  if ((s.match(PROPER_RE) || []).length >= 1) score += 2; // имена собственные
  if (NUM_RE.test(s)) score += 1;                  // конкретное число/процент
  if (HEDGE_RE.test(s)) score -= 3;                // расплывчатая прикидка
  // хедж-цифра без источника — главный антипаттерн (та самая «60%, если не больше»)
  if (HEDGE_RE.test(s) && NUM_RE.test(s) && !SOURCE_RE.test(s)) score -= 2;
  if (s.length < 40) score -= 1;                   // совсем короткие — обычно лозунги
  return score;
}

function normKey(s) {
  return String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я0-9%]+/gi, " ").replace(/\s+/g, " ").trim();
}

// Сводит утверждения со всех чанков в один список: чистит нумерацию, дедупит (в т.ч.
// подстрочные дубли — оставляем более полную формулировку), сортирует по scoreClaim,
// обрезает до cap. Так наверх всплывают проверяемые тезисы, а хедж-цифры опускаются вниз.
export function rankAndDedupClaims(claims, { cap = 24, minLen = 20 } = {}) {
  const items = [];
  const seen = new Map(); // normKey -> index в items
  for (const raw of Array.isArray(claims) ? claims : []) {
    const claim = String(raw || "").replace(/\s+/g, " ").trim().replace(/^\d+[.)]\s*/, "");
    if (claim.length < minLen) continue;
    const key = normKey(claim);
    if (!key || seen.has(key)) continue;
    // подстрочный дубль: новый ⊂ виденного (или наоборот) — оставляем более длинный
    let dup = false;
    for (const [k, idx] of seen) {
      if (k.includes(key) || key.includes(k)) {
        if (key.length > k.length) {
          items[idx] = { claim, score: scoreClaim(claim) };
          seen.delete(k); seen.set(key, idx);
        }
        dup = true; break;
      }
    }
    if (dup) continue;
    const idx = items.length;
    items.push({ claim, score: scoreClaim(claim) });
    seen.set(key, idx);
  }
  // стабильная сортировка по убыванию балла (внутри равных — порядок появления)
  return items
    .map((x, i) => ({ ...x, i }))
    .sort((a, b) => (b.score - a.score) || (a.i - b.i))
    .slice(0, cap)
    .map((x) => x.claim);
}

// --- промпты -------------------------------------------------------------------------------

export function buildChunkExtractPrompt({ text, index, total, topicHint = "" }) {
  return `Это ФРАГМЕНТ ${index}/${total} расшифровки видео${topicHint ? ` по теме: ${topicHint}` : ""}. Разбери ТОЛЬКО этот фрагмент.

1) claims — конкретные ПРОВЕРЯЕМЫЕ фактические утверждения из фрагмента: события, даты, цифры, цитаты, причинно-следственные связи, биографические факты. ПРИОРИТЕТ — утверждениям с именами людей/организаций, годами, ссылками на исследования, книги, документы, суды («согласно…», «по данным…», «в N году…»). Если у цифры есть источник — включи источник прямо в текст утверждения. НЕ выноси в claims расплывчатые прикидки без опоры («процентов 60, если не больше») как главные факты. НЕ оценивай правдивость — только что именно утверждается.

2) signals — НАБЛЮДАЕМЫЕ В ТЕКСТЕ приёмы подачи: саркастичный/агрессивный тон, нагнетание страха или срочности, обобщения, навешивание ярлыков, эмоциональное давление. Только из слов фрагмента, без догадок о видеоряде.

claims и signals — массивы КОРОТКИХ ПЛОСКИХ СТРОК (одно утверждение = одна строка), без таймкодов и вложенности. Максимум 6 claims и 5 signals из этого фрагмента. Если проверяемых фактов во фрагменте нет — верни пустой claims.

Фрагмент:
"""
${String(text || "").slice(0, 4000)}
"""

Верни ТОЛЬКО валидный JSON: {"claims":["..."],"signals":["..."]}`;
}

export function buildVisualSignalsPrompt() {
  return `Посмотри это видео и зафиксируй ТОЛЬКО ВИЗУАЛЬНЫЕ и ПРОДАКШН-приёмы подачи, которых НЕ слышно в одной лишь речи: цветовые акценты (например красный/неон), мемы и вставки из фильмов, резкие склейки и смена темпа монтажа, экранный текст и плашки, тревожная/нагнетающая музыка, скорость нарезки. НЕ извлекай факты и НЕ оценивай правдивость — это нейтральные наблюдения о ФОРМЕ, не «детектор лжи» и не диагноз человеку.

signals — массив КОРОТКИХ ПЛОСКИХ СТРОК (максимум 8). Верни ТОЛЬКО валидный JSON: {"signals":["..."]}`;
}
