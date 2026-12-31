'use strict';
/**
 * Генерация иконок INFINITY-AGENT без зависимостей:
 * build/icon.png (512x512), build/icons/<N>x<N>.png и build/icon.ico (PNG-внутри ICO, 16…256).
 * Логотип — синий градиентный скруглённый квадрат с белым знаком бесконечности.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(ROOT, 'build');
const ICONS_DIR = path.join(BUILD_DIR, 'icons');

// Лемниската Жероно (горизонтальная восьмёрка) в нормализованных координатах 0..1.
const CURVE_STEPS = 144;
const CURVE = [];
for (let i = 0; i < CURVE_STEPS; i++) {
  const t = (i / CURVE_STEPS) * Math.PI * 2;
  CURVE.push([
    0.5 + 0.30 * Math.cos(t),
    0.5 + 0.34 * Math.sin(t) * Math.cos(t),
  ]);
}
const STROKE_HALF = 0.052;

function curveDistance(x, y) {
  let min2 = Infinity;
  for (let i = 0; i < CURVE.length; i++) {
    const p = CURVE[i];
    const dx = x - p[0];
    const dy = y - p[1];
    const d2 = dx * dx + dy * dy;
    if (d2 < min2) min2 = d2;
  }
  return Math.sqrt(min2);
}

/** SDF скруглённого квадрата: <0 внутри, 0 на границе (нормировано 0..1). */
function roundedRectDist(x, y, half, radius) {
  const qx = Math.abs(x - 0.5) - (half - radius);
  const qy = Math.abs(y - 0.5) - (half - radius);
  const ax = Math.max(qx, 0), ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - radius;
}

function renderIcon(size) {
  const ss = size <= 64 ? 4 : 2;
  const out = Buffer.alloc(size * size * 4);
  const half = 0.5 - 0.06;       // отступ 6% от края
  const radius = 0.24;           // радиус скругления
  const aa = 1.15 / size;        // сглаживание краёв
  const samples = ss * ss;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size;
          const y = (py + (sy + 0.5) / ss) / size;
          const dist = roundedRectDist(x, y, half, radius);
          if (dist > aa) continue;
          const cov = dist < -aa ? 1 : Math.max(0, Math.min(1, 0.5 - dist / (2 * aa)));
          const t = (x + y) / 2;
          let cr = Math.round(51 + (0 - 51) * t);
          let cg = Math.round(149 + (113 - 149) * t);
          let cb = Math.round(255 + (227 - 255) * t);
          // Белый знак бесконечности поверх градиента.
          const d = curveDistance(x, y);
          if (d < STROKE_HALF + aa) {
            const mix = Math.max(0, Math.min(1, (STROKE_HALF - d) / aa + 0.5));
            cr = Math.round(cr * (1 - mix) + 255 * mix);
            cg = Math.round(cg * (1 - mix) + 255 * mix);
            cb = Math.round(cb * (1 - mix) + 255 * mix);
          }
          r += cr * cov; g += cg * cov; b += cb * cov; a += cov;
        }
      }
      const o = (py * size + px) * 4;
      const av = a / samples;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
        out[o + 3] = Math.round(av * 255);
      }
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(e.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
const pngs = new Map();
for (const s of sizes) {
  const png = encodePng(s, renderIcon(s));
  pngs.set(s, png);
  if (s === 512) fs.writeFileSync(path.join(BUILD_DIR, 'icon.png'), png);
  fs.writeFileSync(path.join(ICONS_DIR, `${s}x${s}.png`), png);
  console.log('icon', s + 'x' + s, png.length, 'bytes');
}
const ico = buildIco([16, 24, 32, 48, 64, 128, 256].map((s) => ({ size: s, png: pngs.get(s) })));
fs.writeFileSync(path.join(BUILD_DIR, 'icon.ico'), ico);
console.log('build/icon.ico', ico.length, 'bytes; build/icon.png 512x512 (INFINITY-AGENT)');
