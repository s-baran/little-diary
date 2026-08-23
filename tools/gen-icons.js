// Generator ikon PNG bez zależności zewnętrznych (zlib + CRC32 ze stdliba).
// Rysuje księżyc w nowiu na ciemnym tle, z 3x supersamplingiem dla gładkich krawędzi.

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

const BG = [13, 17, 23];
const MOON = [122, 162, 247];
const SS = 3; // supersampling

function render(size, moonScale) {
  const out = Buffer.alloc(size * size * 4);
  const c = size / 2;
  const r = size * moonScale;          // promień tarczy księżyca
  const cut = r * 1.02;                // promień koła wycinającego
  const dx = r * 0.52, dy = -r * 0.30; // przesunięcie wycięcia

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS - c;
          const py = y + (sy + 0.5) / SS - c;
          const inDisc = px * px + py * py <= r * r;
          const bx = px - dx, by = py - dy;
          const inCut = bx * bx + by * by <= cut * cut;
          if (inDisc && !inCut) hits++;
        }
      }
      const a = hits / (SS * SS);
      const i = (y * size + x) * 4;
      out[i]     = Math.round(BG[0] + (MOON[0] - BG[0]) * a);
      out[i + 1] = Math.round(BG[1] + (MOON[1] - BG[1]) * a);
      out[i + 2] = Math.round(BG[2] + (MOON[2] - BG[2]) * a);
      out[i + 3] = 255;
    }
  }
  return out;
}

const dir = path.join(__dirname, '..', 'public');
const jobs = [
  ['icon-180.png', 180, 0.30],
  ['icon-192.png', 192, 0.30],
  ['icon-512.png', 512, 0.30],
  // maskable: mniejszy księżyc, żeby przeżył przycięcie do koła
  ['icon-512-maskable.png', 512, 0.22],
];

for (const [name, size, scale] of jobs) {
  writePng(path.join(dir, name), size, render(size, scale));
  console.log('zapisano', name, size + 'px');
}
