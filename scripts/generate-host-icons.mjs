import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assets = join(root, "apps", "host-desktop", "assets");
const build = join(root, "apps", "host-desktop", "build");
mkdirSync(assets, { recursive: true });
mkdirSync(build, { recursive: true });

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    rows[rowStart] = 0;
    rgba.copy(rows, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function hexToRgb(hex) {
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function roundedRectContains(x, y, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(x - cx) - halfW + radius;
  const dy = Math.abs(y - cy) - halfH + radius;
  if (dx <= 0 && dy <= 0) return true;
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return ox * ox + oy * oy <= radius * radius;
}

function segmentDistance(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

function drawIcon(size, colorA, colorB, { transparent = false, supersample = 3 } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const from = hexToRgb(colorA);
  const to = hexToRgb(colorB);
  const scale = size / 32;
  const nodes = [
    [16, 9.4, 2.7],
    [8.8, 21.4, 2.7],
    [23.2, 21.4, 2.7],
  ];
  const lines = [
    [15.2, 11.7, 9.6, 19.0],
    [16.8, 11.7, 22.4, 19.0],
    [11.5, 21.4, 20.5, 21.4],
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      for (let sy = 0; sy < supersample; sy++) {
        for (let sx = 0; sx < supersample; sx++) {
          const px = (x + (sx + 0.5) / supersample) / scale;
          const py = (y + (sy + 0.5) / supersample) / scale;
          if (transparent) {
            if (!roundedRectContains(px, py, 16, 16, 13.5, 13.5, 8.2)) continue;
          } else if (!roundedRectContains(px, py, 16, 16, 16, 16, 8.6)) {
            continue;
          }
          const mix = Math.max(0, Math.min(1, (px + py) / 64));
          let r = from[0] + (to[0] - from[0]) * mix;
          let g = from[1] + (to[1] - from[1]) * mix;
          let b = from[2] + (to[2] - from[2]) * mix;
          let white = false;
          for (const [nx, ny, radius] of nodes) {
            if (Math.hypot(px - nx, py - ny) <= radius) { white = true; break; }
          }
          if (!white) {
            for (const [ax, ay, bx, by] of lines) {
              if (segmentDistance(px, py, ax, ay, bx, by) <= 0.82) { white = true; break; }
            }
          }
          if (white) { r = 255; g = 255; b = 255; }
          rSum += r;
          gSum += g;
          bSum += b;
          aSum += 1;
        }
      }
      const samples = supersample * supersample;
      const index = (y * size + x) * 4;
      rgba[index] = Math.round(rSum / Math.max(1, aSum));
      rgba[index + 1] = Math.round(gSum / Math.max(1, aSum));
      rgba[index + 2] = Math.round(bSum / Math.max(1, aSum));
      rgba[index + 3] = Math.round((aSum / samples) * 255);
    }
  }
  return encodePng(size, size, rgba);
}

const icon = drawIcon(512, "#2563eb", "#0d9488", { supersample: 2 });
writeFileSync(join(assets, "icon.png"), icon);
writeFileSync(join(build, "icon.png"), icon);

const states = [
  ["online", "#10b981", "#059669"],
  ["connecting", "#f59e0b", "#d97706"],
  ["offline", "#94a3b8", "#64748b"],
];
for (const [name, colorA, colorB] of states) {
  const png = drawIcon(32, colorA, colorB, { transparent: true, supersample: 5 });
  writeFileSync(join(assets, `tray-${name}.png`), png);
}

console.log("Icons written:", ["icon.png", "tray-online.png", "tray-connecting.png", "tray-offline.png"].join(", "));
