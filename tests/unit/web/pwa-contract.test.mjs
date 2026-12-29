import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICON_FILES = [
  { file: "icon-192.png", size: 192 },
  { file: "icon-512.png", size: 512 },
  { file: "icon-maskable-512.png", size: 512 },
  { file: "apple-touch-icon.png", size: 180 },
  { file: "favicon-16.png", size: 16 },
  { file: "favicon-32.png", size: 32 },
];
const MANIFEST_PATH = resolve("web/public/manifest.webmanifest");
const ICONS_DIRECTORY = resolve("web/public/icons");
const GENERATOR_PATH = resolve("scripts/generate-pwa-icons.mjs");

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function paeth(left, up, upLeft) {
  const prediction = left + up - upLeft;
  const leftDistance = Math.abs(prediction - left);
  const upDistance = Math.abs(prediction - up);
  const upLeftDistance = Math.abs(prediction - upLeft);
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) return left;
  if (upDistance <= upLeftDistance) return up;
  return upLeft;
}

function decodePng(buffer) {
  assert.deepEqual(buffer.subarray(0, 8), PNG_SIGNATURE, "PNG signature must match");
  let offset = 8;
  let header;
  const idat = [];
  let sawEnd = false;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const checksum = buffer.readUInt32BE(offset + 8 + length);
    assert.equal(checksum, crc32(buffer.subarray(offset + 4, offset + 8 + length)), `${type} CRC`);
    offset += 12 + length;
    if (type === "IHDR") {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data.readUInt8(8),
        colorType: data.readUInt8(9),
        compression: data.readUInt8(10),
        filter: data.readUInt8(11),
        interlace: data.readUInt8(12),
      };
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  assert.ok(header, "missing IHDR");
  assert.equal(sawEnd, true, "missing IEND");
  assert.equal(offset, buffer.length, "unexpected bytes after IEND");
  assert.equal(header.bitDepth, 8);
  assert.equal(header.colorType, 2, "icons must be opaque 8-bit RGB");
  assert.equal(header.compression, 0);
  assert.equal(header.filter, 0);
  assert.equal(header.interlace, 0);

  const raw = inflateSync(Buffer.concat(idat));
  const bitsPerPixel = 3;
  const stride = header.width * bitsPerPixel;
  assert.equal(raw.length, (stride + 1) * header.height);
  const pixels = Buffer.alloc(stride * header.height);
  for (let y = 0; y < header.height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = raw[rowStart];
    assert.ok(filterType >= 0 && filterType <= 4, `unsupported filter ${filterType}`);
    for (let x = 0; x < stride; x += 1) {
      const source = raw[rowStart + 1 + x];
      const left = x >= bitsPerPixel ? pixels[y * stride + x - bitsPerPixel] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= bitsPerPixel ? pixels[(y - 1) * stride + x - bitsPerPixel] : 0;
      let value;
      if (filterType === 0) value = source;
      else if (filterType === 1) value = source + left;
      else if (filterType === 2) value = source + up;
      else if (filterType === 3) value = source + Math.floor((left + up) / 2);
      else value = source + paeth(left, up, upLeft);
      pixels[y * stride + x] = value & 0xff;
    }
  }
  return { ...header, pixels };
}

function pixelAt(png, x, y) {
  const offset = (y * png.width + x) * 3;
  return [png.pixels[offset], png.pixels[offset + 1], png.pixels[offset + 2]];
}

function listFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(path));
    else files.push(path);
  }
  return files;
}

test("web app manifest is installable, same-origin, and avoids related apps or service workers", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.equal(manifest.id, "/");
  assert.equal(manifest.name, "pi-kit");
  assert.equal(manifest.short_name, "pi-kit");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.trim().length > 0);
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.theme_color, "#141414");
  assert.equal(manifest.background_color, "#141414");
  assert.equal(Object.hasOwn(manifest, "prefer_related_applications"), false);
  assert.equal(Object.keys(manifest).some((key) => /service.?worker/i.test(key)), false);
  assert.doesNotMatch(JSON.stringify(manifest), /https?:\/\//);

  assert.ok(Array.isArray(manifest.icons));
  const expected = new Map([
    ["/icons/icon-192.png", { sizes: "192x192", purpose: "any" }],
    ["/icons/icon-512.png", { sizes: "512x512", purpose: "any" }],
    ["/icons/icon-maskable-512.png", { sizes: "512x512", purpose: "maskable" }],
  ]);
  for (const [src, details] of expected) {
    const icon = manifest.icons.find((entry) => entry.src === src);
    assert.ok(icon, `missing manifest icon ${src}`);
    assert.equal(icon.sizes, details.sizes);
    assert.equal(icon.type, "image/png");
    assert.equal(icon.purpose, details.purpose);
  }
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\/icons\/[a-z0-9.-]+\.png$/);
  }
});

test("base layout exposes shared PWA metadata on all pages", () => {
  const base = readFileSync(resolve("web/layouts/base.astro"), "utf8");
  assert.match(
    base,
    /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" \/>/,
  );
  assert.match(base, /<meta name="color-scheme" content="dark" \/>/);
  assert.match(base, /<meta name="theme-color" content="#141414" \/>/);
  assert.match(base, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
  assert.match(base, /<link rel="icon" type="image\/png" sizes="32x32" href="\/icons\/favicon-32\.png" \/>/);
  assert.match(base, /<link rel="icon" type="image\/png" sizes="16x16" href="\/icons\/favicon-16\.png" \/>/);
  assert.match(base, /<link rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png" \/>/);
  assert.match(base, /<meta name="mobile-web-app-capable" content="yes" \/>/);
  assert.match(base, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
  assert.match(base, /<meta name="apple-mobile-web-app-title" content="pi-kit" \/>/);
  assert.match(base, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" \/>/);
  assert.match(base, /<title>\{translate\(locale, title\)\}<\/title>/);

  for (const page of ["index.astro", "login.astro", "notifications.astro", "operations.astro"]) {
    const source = readFileSync(resolve("web/pages", page), "utf8");
    assert.match(source, /import Base from "\.\.\/layouts\/base\.astro";/, page);
    assert.match(source, /<Base locale=\{locale\}/, page);
  }
});

test("page brand marks render the same asset as the manifest 192px icon", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const manifestIcon = manifest.icons.find((icon) => icon.sizes === "192x192" && icon.purpose === "any");
  assert.ok(manifestIcon, "manifest must declare an any-purpose 192px icon");

  const component = readFileSync(resolve("web/components/brand-mark.astro"), "utf8");
  const brandImage = /<img\b[^>]*>/.exec(component)?.[0] ?? "";
  assert.ok(brandImage, "brand mark component must render an image");
  assert.equal(/\bsrc="([^"]+)"/.exec(brandImage)?.[1], manifestIcon.src);
  assert.match(brandImage, /\bwidth="\d+"/);
  assert.match(brandImage, /\bheight="\d+"/);
  assert.match(brandImage, /\balt=""/);
  assert.match(brandImage, /\baria-hidden="true"/);
  assert.doesNotMatch(component, /<script\b/i);

  for (const page of ["index.astro", "login.astro"]) {
    const source = readFileSync(resolve("web/pages", page), "utf8");
    assert.match(source, /import BrandMark from "\.\.\/components\/brand-mark\.astro";/, page);
    assert.match(source, /<BrandMark\b/, page);
    assert.doesNotMatch(source, /class="brand-(?:logo|mark)"[^>]*>\s*π/, page);
    for (const match of source.matchAll(/<img\b[^>]*class="[^"]*brand-(?:logo|mark)[^"]*"[^>]*>/g)) {
      assert.equal(/\bsrc="([^"]+)"/.exec(match[0])?.[1], manifestIcon.src, page);
    }
  }

  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  for (const selector of [".brand-logo", ".brand-mark"]) {
    const escaped = selector.replaceAll(".", "\\.");
    const block = new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    assert.ok(block, `missing CSS block for ${selector}`);
    assert.doesNotMatch(block, /gradient|font-size|font-weight/, selector);
    assert.match(block, /object-fit:\s*cover/, selector);
    assert.match(block, /border-radius:/, selector);
  }
});

test("PWA icons are opaque RGB PNGs with correct dimensions and safe maskable geometry", () => {
  for (const icon of ICON_FILES) {
    const file = resolve(ICONS_DIRECTORY, icon.file);
    assert.equal(existsSync(file), true, `missing ${icon.file}`);
    const png = decodePng(readFileSync(file));
    assert.equal(png.width, icon.size, icon.file);
    assert.equal(png.height, icon.size, icon.file);
  }

  const apple = decodePng(readFileSync(resolve(ICONS_DIRECTORY, "apple-touch-icon.png")));
  for (const [x, y] of [[0, 40], [40, 0], [179, 40], [40, 179], [0, 0], [179, 179]]) {
    const [red, green, blue] = pixelAt(apple, x, y);
    assert.ok(Math.max(red, green, blue) < 120, "apple-touch-icon must have a full opaque background, not rounded corners");
  }

  const maskable = decodePng(readFileSync(resolve(ICONS_DIRECTORY, "icon-maskable-512.png")));
  for (const [x, y] of [[0, 0], [511, 0], [0, 511], [511, 511]]) {
    const [red, green, blue] = pixelAt(maskable, x, y);
    assert.ok(Math.max(red, green, blue) < 120, "maskable icon must be full-bleed");
  }
  const half = maskable.width / 2;
  const safeRadius = maskable.width * 0.4;
  let brightCount = 0;
  let maxBrightRadius = 0;
  for (let y = 0; y < maskable.height; y += 1) {
    for (let x = 0; x < maskable.width; x += 1) {
      const [red, green, blue] = pixelAt(maskable, x, y);
      if (red >= 200 && green >= 200 && blue >= 200) {
        brightCount += 1;
        const dx = x + 0.5 - half;
        const dy = y + 0.5 - half;
        maxBrightRadius = Math.max(maxBrightRadius, Math.hypot(dx, dy));
      }
    }
  }
  assert.ok(brightCount > 1000, "maskable icon must contain a visible white glyph");
  assert.ok(maxBrightRadius <= safeRadius + 0.75, `maskable glyph radius ${maxBrightRadius} exceeds safe circle ${safeRadius}`);
});

test("icon generator reproduces committed icons deterministically from pure Node built-ins", () => {
  const source = readFileSync(GENERATOR_PATH, "utf8");
  assert.doesNotMatch(source, /from\s+["'](?!node:)/, "generator must only import Node built-ins");
  assert.doesNotMatch(source, /require\(/);
  assert.match(source, /node:zlib/);
  assert.match(source, /node:fs/);
  assert.match(source, /--out/);

  const directory = mkdtempSync(join(tmpdir(), "pi-kit-pwa-icons-"));
  try {
    const result = spawnSync(process.execPath, [GENERATOR_PATH, "--out", directory], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    for (const icon of ICON_FILES) {
      const generated = decodePng(readFileSync(join(directory, icon.file)));
      const committed = decodePng(readFileSync(resolve(ICONS_DIRECTORY, icon.file)));
      assert.equal(generated.width, committed.width, icon.file);
      assert.equal(generated.height, committed.height, icon.file);
      assert.deepEqual(generated.pixels, committed.pixels, `${icon.file} drifted from generator output`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("web app ships no service worker, registration, or offline cache", () => {
  for (const file of listFiles(resolve("web"))) {
    const name = relative(resolve("web"), file).replaceAll("\\", "/");
    assert.doesNotMatch(name, /(^|\/)(sw|service-worker|serviceworker)\.(?:js|mjs|ts)$/i, name);
    assert.doesNotMatch(name, /offline\.html$/i, name);
    if (!/\.(?:astro|css|js|mjs|ts|tsx|json|webmanifest)$/.test(name)) continue;
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /serviceWorker|navigator\.serviceWorker|workbox|caches\.open|offline\.html/i, name);
  }
});

test("standalone CSS uses safe-area insets without regressing the mobile shell", () => {
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  assert.match(css, /body\.chat-page \{[^}]*height: 100dvh;/s);
  assert.ok(css.includes("env(safe-area-inset-top"));
  assert.ok(css.includes("env(safe-area-inset-bottom"));
  assert.ok(css.includes("env(safe-area-inset-left"));
  assert.ok(css.includes("env(safe-area-inset-right"));
  assert.match(css, /--safe-top:\s*env\(safe-area-inset-top/);
  assert.match(css, /--safe-bottom:\s*env\(safe-area-inset-bottom/);
  assert.match(css, /@media \(display-mode: standalone\) and \(max-width: 767px\)/);
  assert.match(css, /@media \(display-mode: standalone\) and \(max-width: 767px\)[\s\S]*--safe-bottom:\s*max\(env\(safe-area-inset-bottom, 0px\), 3rem\)/);
  const standaloneBlock = /@media \(display-mode: standalone\) and \(max-width: 767px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assert.match(standaloneBlock, /body\.chat-page\s*\{[^}]*--safe-bottom:\s*max\(env\(safe-area-inset-bottom, 0px\), 3rem\)/s);
  assert.doesNotMatch(standaloneBlock, /:root\s*\{/);
  assert.doesNotMatch(standaloneBlock, /\.composer-wrap\s*\{/);
  assert.doesNotMatch(standaloneBlock, /\.sidebar\s*\{/);
  assert.match(css, /@media \(min-width: 768px\)/);

  const blocks = new Map();
  for (const selector of [".sidebar", ".chat-header", ".composer-wrap", ".login-shell", ".notifications-shell", ".operations-shell"]) {
    const escaped = selector.replaceAll(".", "\\.");
    const match = new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css);
    assert.ok(match, `missing CSS block for ${selector}`);
    blocks.set(selector, match[1]);
  }
  assert.match(blocks.get(".sidebar"), /max\(0rem, var\(--safe-top\)\)/);
  assert.match(blocks.get(".sidebar"), /max\(0rem, var\(--safe-bottom\)\)/);
  assert.match(blocks.get(".chat-header"), /max\(\.65rem, var\(--safe-top\)\)/);
  assert.match(blocks.get(".composer-wrap"), /padding:[^;]*max\(\.75rem, var\(--safe-bottom\)\)/s);
  assert.match(blocks.get(".composer-wrap"), /padding:[^;]*var\(--chat-gutter-left\)/s);
  assert.match(blocks.get(".composer-wrap"), /padding:[^;]*var\(--chat-gutter-right\)/s);
  assert.match(blocks.get(".composer-wrap"), /var\(--safe-top\)/);
  const header = blocks.get(".chat-header");
  assert.match(header, /max\(\.65rem, var\(--safe-top\)\)/);
  assert.match(header, /var\(--chat-gutter-left\)/);
  assert.match(header, /var\(--chat-gutter-right\)/);
  assert.doesNotMatch(header, /safe-area-inset-bottom|--safe-bottom/);
  assert.match(css, /--chat-gutter-left:\s*max\(var\(--chat-gutter\), var\(--safe-left\)\)/);
  assert.match(css, /--chat-gutter-right:\s*max\(var\(--chat-gutter\), var\(--safe-right\)\)/);
  for (const selector of [".login-shell", ".notifications-shell", ".operations-shell"]) {
    const block = blocks.get(selector);
    for (const side of ["top", "right", "bottom", "left"]) {
      assert.match(block, new RegExp(`var\\(--safe-${side}\\)`), `${selector} ${side}`);
    }
  }
  const centeredRules = new Map();
  for (const selector of [".tool-card", ".thinking-panel", ".history-compaction"]) {
    const escaped = selector.replaceAll(".", "\\.");
    const match = new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css);
    assert.ok(match, `missing CSS block for ${selector}`);
    centeredRules.set(selector, match[1]);
  }
  for (const [selector, block] of centeredRules) {
    assert.match(block, /margin:[^;]*auto/, `${selector} must center horizontally`);
  }
});

test("/api/events propagates abort signals and no-transform streaming headers", () => {
  const events = readFileSync(resolve("web/pages/api/events.ts"), "utf8");
  assert.match(events, /engineFetch\("\/v1\/events",\s*\{\s*signal:\s*request\.signal\s*\}\)/s);
  assert.match(events, /text\/event-stream/);
  assert.match(events, /"cache-control":\s*"no-cache, no-transform"/);
  assert.match(events, /connection:\s*"keep-alive"/);
  assert.match(events, /"x-accel-buffering":\s*"no"/);
  assert.match(events, /await isAuthenticated\(request\)/);
});

test("Astro CSP, static public assets, package files, and web Dockerfile cover the PWA shell", () => {
  const config = readFileSync(resolve("astro.config.mjs"), "utf8");
  assert.match(config, /publicDir: "\.\/web\/public"/);
  assert.match(config, /staticHeaders: true/);
  assert.match(config, /security:\s*\{\s*csp:\s*\{/s);
  assert.match(config, /manifest-src 'self'/);
  assert.match(config, /img-src 'self'/);
  assert.match(config, /frame-src 'self'/);

  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.ok(manifest.files.includes("web/"));
  assert.match(manifest.scripts["pwa:icons"], /scripts\/generate-pwa-icons\.mjs/);
  assert.match(manifest.scripts["test:integration"], /npm run build && node --test/);

  const dockerfile = readFileSync(resolve(".docker/web/Dockerfile"), "utf8");
  assert.match(dockerfile, /^COPY web \.\/web$/m);
});
