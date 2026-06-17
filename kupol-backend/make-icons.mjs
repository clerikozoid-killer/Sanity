// Генератор иконок «Sanity» — «умная спираль» (мысль, закручивающаяся к ясности).
// Логарифмическая спираль с градиентом и точкой-«мыслью» на конце.
// Запуск: node make-icons.mjs

import sharp from "sharp";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "kupol-extension", "icons");
mkdirSync(OUT, { recursive: true });

const C = 64, TURNS = 2.9, B = 0.165, STEPS = 300;

// логарифмическая спираль r = r0 * e^(B*θ); нормируем под радиус ~50
function spiralPath() {
  const tMax = TURNS * 2 * Math.PI;
  const rMax = Math.exp(B * tMax);
  const scale = 50 / rMax;
  const pts = [];
  for (let i = 0; i <= STEPS; i++) {
    const t = (i / STEPS) * tMax;
    const r = scale * Math.exp(B * t);
    // закручиваем «внутрь к концу»: разворачиваем угол, чтобы хвост уходил вправо
    const a = -t + Math.PI * 0.25;
    pts.push([C + r * Math.cos(a), C + r * Math.sin(a)]);
  }
  return { d: pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(" "), end: pts[pts.length - 1], start: pts[0] };
}

const sp = spiralPath();
const sw = 9; // толщина линии

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#22D3EE"/>
      <stop offset="0.55" stop-color="#3B82F6"/>
      <stop offset="1" stop-color="#6366F1"/>
    </linearGradient>
  </defs>
  <path d="${sp.d}" fill="none" stroke="url(#g)" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="${sp.end[0].toFixed(1)}" cy="${sp.end[1].toFixed(1)}" r="${(sw / 2 + 1).toFixed(1)}" fill="#6366F1"/>
</svg>`;

writeFileSync(join(OUT, "icon.svg"), svg);

const buf = Buffer.from(svg);
for (const s of [16, 32, 48, 128]) {
  await sharp(buf, { density: 384 }).resize(s, s).png().toFile(join(OUT, `icon${s}.png`));
  console.log("icon" + s + ".png");
}
console.log("Иконки готовы:", OUT);
