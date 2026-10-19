// Generator ikon PNG bez zależności zewnętrznych (zlib + CRC32 ze stdliba).
// Rysuje kartę dzienniczka z zapisanymi liniami, z 3x supersamplingiem
// dla gładkich krawędzi.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function writePng(file, size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // truecolour + alpha
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filtr: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

const BG = [13, 17, 23];      // --bg
const CARD = [122, 162, 247]; // --sleep, główny akcent apki
const SS = 3;                 // supersampling

// Czy punkt leży w prostokącie o zaokrąglonych rogach.
function inRoundRect(px, py, x, y, w, h, r) {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

/* Układ ikony: karta z trzema zapisanymi liniami. Ostatnia krótsza,
   żeby czytało się jak notatka, a nie jak tabela. `scale` steruje
   wielkością karty — wariant maskowalny musi przeżyć przycięcie do koła. */
function render(size, scale) {
  const out = Buffer.alloc(size * size * 4);

  const cardW = size * scale;
  const cardH = cardW * 1.16;
  const cardX = (size - cardW) / 2;
  const cardY = (size - cardH) / 2;
  const cardR = cardW * 0.14;

  const padX = cardW * 0.18;
  const lineH = cardH * 0.088;
  const lineR = lineH / 2;
  const lineX = cardX + padX;
  const fullW = cardW - padX * 2;

  const linie = [
    { y: cardY + cardH * 0.22, w: fullW },
    { y: cardY + cardH * 0.45, w: fullW },
    { y: cardY + cardH * 0.68, w: fullW * 0.58 },
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let trafienia = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (!inRoundRect(px, py, cardX, cardY, cardW, cardH, cardR)) continue;
          // linie są wycinane z karty, więc świecą kolorem tła
          const naLinii = linie.some((l) => inRoundRect(px, py, lineX, l.y, l.w, lineH, lineR));
          if (!naLinii) trafienia++;
        }
      }
      const a = trafienia / (SS * SS);
      const i = (y * size + x) * 4;
      out[i]     = Math.round(BG[0] + (CARD[0] - BG[0]) * a);
      out[i + 1] = Math.round(BG[1] + (CARD[1] - BG[1]) * a);
      out[i + 2] = Math.round(BG[2] + (CARD[2] - BG[2]) * a);
      out[i + 3] = 255;
    }
  }
  return out;
}

const dir = path.join(__dirname, '..', 'public');
/* Nazwy plików są WERSJONOWANE. Obrazki idą z siedmiodniowym cache,
   więc podmiana ikony pod tą samą nazwą nie dotarłaby na telefony przez
   tydzień. Zmiana nazwy to jedyny pewny sposób, żeby weszła od razu —
   przy kolejnej zmianie grafiki podbić na -v3. */
const jobs = [
  ['icon-180-v2.png', 180, 0.52],
  ['icon-192-v2.png', 192, 0.52],
  ['icon-512-v2.png', 512, 0.52],
  // maskable: mniejsza karta, żeby przeżyła przycięcie do koła
  ['icon-512-maskable-v2.png', 512, 0.40],
];

for (const [name, size, scale] of jobs) {
  writePng(path.join(dir, name), size, render(size, scale));
  console.log('zapisano', name, size + 'px');
}
