import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIRECTORY = resolve(SCRIPT_DIRECTORY, "..", "web", "public", "icons");

const ICONS = [
  { file: "icon-192.png", size: 192, glyphScale: 1 },
  { file: "icon-512.png", size: 512, glyphScale: 1 },
  { file: "icon-maskable-512.png", size: 512, glyphScale: 0.8 },
  { file: "apple-touch-icon.png", size: 180, glyphScale: 1 },
  { file: "favicon-16.png", size: 16, glyphScale: 1 },
  { file: "favicon-32.png", size: 32, glyphScale: 1 },
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

function encodeRgbPng(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(2, 9);
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const rowLength = 1 + size * 3;
  const raw = Buffer.alloc(size * rowLength);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * rowLength;
    raw[rowStart] = 0;
    pixels.copy(raw, rowStart + 1, y * size * 3, (y + 1) * size * 3);
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function roundedBoxDistance(px, py, cx, cy, hx, hy, radius) {
  const qx = Math.abs(px - cx) - (hx - radius);
  const qy = Math.abs(py - cy) - (hy - radius);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - radius;
}

function glyphDistance(x, y) {
  const bar = roundedBoxDistance(x, y, 0, -0.48, 0.62, 0.12, 0.06);
  const leftLeg = roundedBoxDistance(x, y, -0.34, 0.11, 0.1, 0.51, 0.06);
  const rightLeg = roundedBoxDistance(x, y, 0.34, 0.07, 0.1, 0.47, 0.06);
  return Math.min(bar, leftLeg, rightLeg);
}

function renderIcon(size, glyphScale) {
  const pixels = Buffer.alloc(size * size * 3);
  const denominator = Math.max(1, size - 1);
  const start = [43, 27, 79];
  const end = [20, 20, 20];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 3;
      const gradient = (x / denominator + y / denominator) / 2;
      const background = start.map((channel, index) => (
        Math.round(channel + (end[index] - channel) * gradient)
      ));

      const normalizedX = ((x + 0.5) / size) * 2 - 1;
      const normalizedY = ((y + 0.5) / size) * 2 - 1;
      const localX = normalizedX / glyphScale;
      const localY = normalizedY / glyphScale;
      const distancePixels = glyphDistance(localX, localY) * glyphScale * (size / 2);
      const coverage = Math.min(1, Math.max(0, 0.5 - distancePixels));

      for (let channel = 0; channel < 3; channel += 1) {
        const base = background[channel];
        pixels[offset + channel] = Math.round(base + (255 - base) * coverage);
      }
    }
  }

  return pixels;
}

function parseArguments(argv) {
  let outDirectory = DEFAULT_OUT_DIRECTORY;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--out") {
      const next = argv[index + 1];
      if (next === undefined || next.length === 0) throw new Error("--out requires a directory");
      outDirectory = resolve(next);
      index += 1;
    } else if (argument.startsWith("--out=")) {
      const value = argument.slice("--out=".length);
      if (value.length === 0) throw new Error("--out requires a directory");
      outDirectory = resolve(value);
    } else if (argument === "--help" || argument === "-h") {
      console.log("Usage: node scripts/generate-pwa-icons.mjs [--out <directory>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return outDirectory;
}

function main() {
  const outDirectory = parseArguments(process.argv.slice(2));
  mkdirSync(outDirectory, { recursive: true });
  for (const icon of ICONS) {
    const pixels = renderIcon(icon.size, icon.glyphScale);
    writeFileSync(join(outDirectory, icon.file), encodeRgbPng(icon.size, pixels));
  }
  console.log(`Generated ${ICONS.length} PWA icons in ${outDirectory}`);
}

main();
