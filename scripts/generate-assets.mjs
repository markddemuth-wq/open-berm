import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'public', 'icons');
const ANDROID_RES_DIR = path.join(ROOT, 'resources', 'android');

const BG = [15, 118, 110]; // #0f766e
const PEAK = [236, 253, 245]; // #ecfdf5
const BERM = [249, 115, 22]; // #f97316

// Precompute CRC32 table for valid PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbPng(width, height, rgbBuffer) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    rgbBuffer.copy(raw, rowStart + 1, y * width * 3, (y + 1) * width * 3);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB (no alpha channel — required for App Store Connect 1024x1024 icons)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 6 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Mountain polygon vertices in 512x512 icon space
const POLY = [
  [76, 372],
  [196, 184],
  [278, 298],
  [338, 224],
  [436, 372],
];

function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function cubicBezier(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return [
    mt2 * mt * p0[0] + 3 * mt2 * t * p1[0] + 3 * mt * t2 * p2[0] + t2 * t * p3[0],
    mt2 * mt * p0[1] + 3 * mt2 * t * p1[1] + 3 * mt * t2 * p2[1] + t2 * t * p3[1],
  ];
}

// Pre-sample the two cubic curves into dense polyline segments in 512x512 space
const BERM_POINTS = [];
for (let i = 0; i <= 60; i += 1) {
  BERM_POINTS.push(cubicBezier([128, 380], [178, 312], [238, 312], [294, 352], i / 60));
}
for (let i = 1; i <= 60; i += 1) {
  BERM_POINTS.push(cubicBezier([294, 352], [344, 386], [390, 338], [430, 306], i / 60));
}

function distSqToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return wx * wx + wy * wy;
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) {
    const dx = px - bx;
    const dy = py - by;
    return dx * dx + dy * dy;
  }
  const b = c1 / c2;
  const projX = ax + b * vx;
  const projY = ay + b * vy;
  const dx = px - projX;
  const dy = py - projY;
  return dx * dx + dy * dy;
}

function isOnBerm(x, y) {
  const maxR2 = 14.5 * 14.5; // stroke-width ~29 in 512x512 space
  for (let i = 0; i < BERM_POINTS.length - 1; i += 1) {
    const a = BERM_POINTS[i];
    const b = BERM_POINTS[i + 1];
    if (distSqToSegment(x, y, a[0], a[1], b[0], b[1]) <= maxR2) {
      return true;
    }
  }
  return false;
}

function sampleMarkColor(nx, ny) {
  if (isOnBerm(nx, ny)) return BERM;
  if (pointInPolygon(nx, ny, POLY)) return PEAK;
  return BG;
}

function renderIcon(size, { scaleMark = 1, supersample = 3 } = {}) {
  const buf = Buffer.alloc(size * size * 3);
  const invTotal = 1 / (supersample * supersample);
  const markSize = size * scaleMark;
  const offset = (size - markSize) * 0.5;
  const minBound = Math.max(0, Math.floor(offset + markSize * (60 / 512)));
  const maxBound = Math.min(size - 1, Math.ceil(offset + markSize * (452 / 512)));

  // Fill entire background first with BG
  for (let i = 0; i < size * size; i += 1) {
    const p = i * 3;
    buf[p] = BG[0];
    buf[p + 1] = BG[1];
    buf[p + 2] = BG[2];
  }

  for (let y = minBound; y <= maxBound; y += 1) {
    for (let x = minBound; x <= maxBound; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < supersample; sy += 1) {
        const py = y + (sy + 0.5) / supersample;
        const ny = ((py - offset) / markSize) * 512;
        for (let sx = 0; sx < supersample; sx += 1) {
          const px = x + (sx + 0.5) / supersample;
          const nx = ((px - offset) / markSize) * 512;
          const c = sampleMarkColor(nx, ny);
          r += c[0];
          g += c[1];
          b += c[2];
        }
      }
      const idx = (y * size + x) * 3;
      buf[idx] = Math.round(r * invTotal);
      buf[idx + 1] = Math.round(g * invTotal);
      buf[idx + 2] = Math.round(b * invTotal);
    }
  }

  return encodeRgbPng(size, size, buf);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
fs.mkdirSync(ANDROID_RES_DIR, { recursive: true });

const targets = [
  { file: path.join(ICONS_DIR, 'icon-1024.png'), size: 1024, scaleMark: 0.92, ss: 2 },
  { file: path.join(ICONS_DIR, 'icon-512.png'), size: 512, scaleMark: 0.92, ss: 3 },
  { file: path.join(ICONS_DIR, 'icon-192.png'), size: 192, scaleMark: 0.92, ss: 4 },
  { file: path.join(ICONS_DIR, 'icon-180.png'), size: 180, scaleMark: 0.92, ss: 4 },
  { file: path.join(ICONS_DIR, 'splash-2732.png'), size: 2732, scaleMark: 0.28, ss: 2 },
  { file: path.join(ANDROID_RES_DIR, 'mipmap-mdpi.png'), size: 48, scaleMark: 0.92, ss: 4 },
  { file: path.join(ANDROID_RES_DIR, 'mipmap-hdpi.png'), size: 72, scaleMark: 0.92, ss: 4 },
  { file: path.join(ANDROID_RES_DIR, 'mipmap-xhdpi.png'), size: 96, scaleMark: 0.92, ss: 4 },
  { file: path.join(ANDROID_RES_DIR, 'mipmap-xxhdpi.png'), size: 144, scaleMark: 0.92, ss: 4 },
  { file: path.join(ANDROID_RES_DIR, 'mipmap-xxxhdpi.png'), size: 192, scaleMark: 0.92, ss: 4 },
];

for (const t of targets) {
  const png = renderIcon(t.size, { scaleMark: t.scaleMark, supersample: t.ss });
  fs.writeFileSync(t.file, png);
  console.log(`Generated ${path.relative(ROOT, t.file)} (${t.size}x${t.size}, ${png.length} bytes)`);
}
