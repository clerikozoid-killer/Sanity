// Запуск: node chunking.test.mjs
import { chunkTranscript, rankAndDedupClaims, scoreClaim } from "./chunking.js";

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ok  -", name); }
  else { fail++; console.log("FAIL  -", name); }
}

// --- chunkTranscript: тайм-коды ---
{
  const segments = Array.from({ length: 20 }, (_, i) => ({
    start: i * 5, end: i * 5 + 5, text: `Сегмент номер ${i} с некоторым текстом речи здесь.`,
  }));
  const chunks = chunkTranscript({ text: "", segments }, { maxChunks: 4 });
  ok("сегменты режутся не более чем на maxChunks", chunks.length > 0 && chunks.length <= 4);
  ok("у чанков из сегментов есть тайм-коды", chunks.every((c) => typeof c.start === "number" && typeof c.end === "number"));
  ok("первый чанк начинается в 0", chunks[0].start === 0);
  ok("последний чанк покрывает конец", chunks[chunks.length - 1].end >= 95);
}

// --- chunkTranscript: без тайм-кодов, по предложениям ---
{
  const text = Array.from({ length: 30 }, (_, i) => `Это предложение номер ${i} в тексте.`).join(" ");
  const chunks = chunkTranscript({ text }, { maxChunks: 5, maxChars: 200 });
  ok("текст без сегментов делится на несколько чанков", chunks.length > 1 && chunks.length <= 5);
  ok("чанки текста непустые", chunks.every((c) => c.text.length > 0));
}

// --- chunkTranscript: пусто ---
ok("пустой вход → пустая нарезка", chunkTranscript({ text: "" }).length === 0);

// --- scoreClaim: проверяемое > хедж-цифры ---
{
  const verifiable = "В 1937 году Наполеон Хилл выпустил книгу «Думай и богатей», основу индустрии коучинга.";
  const study = "Согласно исследованию Нью-Йоркского университета 2011 года, визуализация успеха снижает готовность к действию.";
  const hedge = "60% людей, которые на это ведутся, если не больше, повышенно внушаемы.";
  ok("датированный факт получает положительный балл", scoreClaim(verifiable) > 0);
  ok("факт с источником получает положительный балл", scoreClaim(study) > 0);
  ok("хедж-цифра получает отрицательный балл", scoreClaim(hedge) < 0);
  ok("проверяемое ранжируется выше хедж-цифры", scoreClaim(study) > scoreClaim(hedge));
}

// --- rankAndDedupClaims: порядок и дедуп ---
{
  const claims = [
    "60% людей, которые на это ведутся, если не больше, повышенно внушаемы.",
    "В 1937 году Наполеон Хилл выпустил книгу «Думай и богатей».",
    "1. В 1937 году Наполеон Хилл выпустил книгу «Думай и богатей».", // дубль с нумерацией
    "Согласно экспертизе по делу Шабутдинова, его деятельность признана манипулятивной.",
    "ну", // слишком короткое
  ];
  const ranked = rankAndDedupClaims(claims, { cap: 10 });
  ok("короткий мусор отфильтрован", !ranked.includes("ну"));
  ok("дубль с нумерацией схлопнут", ranked.filter((c) => /Наполеон Хилл/.test(c)).length === 1);
  ok("проверяемое утверждение идёт раньше хедж-цифры",
    ranked.findIndex((c) => /Хилл|Шабутдинов/.test(c)) < ranked.findIndex((c) => /60%/.test(c)));
  ok("cap соблюдается", rankAndDedupClaims(claims, { cap: 2 }).length === 2);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
