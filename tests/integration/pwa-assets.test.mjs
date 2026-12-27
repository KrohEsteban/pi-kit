import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function reservePort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        rejectPromise(new Error("Failed to allocate loopback port"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) rejectPromise(error);
        else resolvePromise(port);
      });
    });
  });
}

async function waitFor(check, description, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 75));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolvePromise();
    }, 7_000);
    child.once("close", () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

function assertPngDimensions(body, expectedSize, label) {
  assert.deepEqual(body.subarray(0, 8), PNG_SIGNATURE, `${label} must start with the PNG signature`);
  assert.equal(body.toString("ascii", 12, 16), "IHDR", `${label} must start with IHDR`);
  assert.equal(body.readUInt32BE(16), expectedSize, `${label} width`);
  assert.equal(body.readUInt32BE(20), expectedSize, `${label} height`);
  assert.equal(body.readUInt8(24), 8, `${label} bit depth`);
  assert.equal(body.readUInt8(25), 2, `${label} RGB color type`);
}

test("built Astro server serves the PWA shell unauthenticated and keeps app pages behind login", { timeout: 45_000 }, async (t) => {
  const port = await reservePort();
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-pwa-web-"));
  const logs = [];
  const child = spawn(process.execPath, [resolve("dist/web/server/entry.mjs")], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      HOME: directory,
      PI_KIT_HOME: join(directory, "home"),
      PI_KIT_ENGINE_URL: "http://127.0.0.1:1",
      PI_KIT_ENGINE_TOKEN: "e".repeat(64),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { logs.push(chunk.toString("utf8")); });
  child.stderr?.on("data", (chunk) => { logs.push(chunk.toString("utf8")); });
  t.after(async () => {
    await stopChild(child);
    rmSync(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/healthz`);
    return response.status === 200;
  }, `web health\n${logs.join("")}`);

  const manifestResponse = await fetch(`${baseUrl}/manifest.webmanifest`, { redirect: "manual" });
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get("content-type") ?? "", /^application\/manifest\+json(?:;\s*charset=utf-8)?$/i);
  assert.equal(manifestResponse.headers.get("set-cookie"), null);
  assert.equal(manifestResponse.headers.get("location"), null);
  const manifest = await manifestResponse.json();
  assert.equal(manifest.id, "/");
  assert.equal(manifest.name, "pi-kit");
  assert.equal(manifest.short_name, "pi-kit");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 0);
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.theme_color, "#141414");
  assert.equal(manifest.background_color, "#141414");
  assert.equal(Array.isArray(manifest.icons), true);
  const sizes = new Map([
    ["/icons/icon-192.png", 192],
    ["/icons/icon-512.png", 512],
    ["/icons/icon-maskable-512.png", 512],
  ]);
  for (const icon of manifest.icons) {
    assert.equal(icon.type, "image/png");
    assert.ok(icon.purpose === "any" || icon.purpose === "maskable");
    assert.ok(sizes.has(icon.src), `unexpected icon ${icon.src}`);
  }
  for (const [src, expectedSize] of sizes) {
    assert.ok(manifest.icons.some((icon) => icon.src === src), `manifest must include ${src}`);
  }

  const imageResponses = [];
  for (const [src, expectedSize] of sizes) {
    imageResponses.push([src, expectedSize]);
  }
  imageResponses.push(["/icons/apple-touch-icon.png", 180]);
  imageResponses.push(["/icons/favicon-16.png", 16]);
  imageResponses.push(["/icons/favicon-32.png", 32]);
  for (const [src, expectedSize] of imageResponses) {
    const response = await fetch(`${baseUrl}${src}`, { redirect: "manual" });
    assert.equal(response.status, 200, src);
    assert.match(response.headers.get("content-type") ?? "", /^image\/png(?:;\s*charset=utf-8)?$/i, src);
    assert.equal(response.headers.get("set-cookie"), null, `${src} must not set cookies`);
    assert.equal(response.headers.get("location"), null, `${src} must not redirect`);
    const body = Buffer.from(await response.arrayBuffer());
    assertPngDimensions(body, expectedSize, src);
  }

  for (const path of ["/", "/notifications", "/operations", "/tasks"]) {
    const response = await fetch(`${baseUrl}${path}`, { redirect: "manual" });
    assert.ok([302, 303, 307, 308].includes(response.status), `${path} must redirect`);
    assert.equal(response.headers.get("location"), "/login", path);
  }

  const loginResponse = await fetch(`${baseUrl}/login`, { redirect: "manual" });
  assert.equal(loginResponse.status, 200);
  assert.match(loginResponse.headers.get("content-type") ?? "", /^text\/html/i);
  const csp = loginResponse.headers.get("content-security-policy") ?? "";
  assert.match(csp, /manifest-src 'self'/);
  assert.match(csp, /img-src 'self'/);
  assert.match(csp, /frame-src 'self'/);
  assert.equal(loginResponse.headers.get("set-cookie"), null);
  const html = await loginResponse.text();
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">/);
  assert.match(html, /<meta name="theme-color" content="#141414">/);
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="\/icons\/favicon-32\.png">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="16x16" href="\/icons\/favicon-16\.png">/);
  assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png">/);
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes">/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="pi-kit">/);
  assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">/);
  assert.match(html, /<form method="post" action="\/api\/login"/);
  assert.match(html, /<form method="post" action="\/api\/locale" class="locale-form" data-locale-form>/);
  assert.match(html, /<input type="hidden" name="return_to" value="\/login">/);
  assert.match(html, /<select id="locale-login" name="locale" data-locale-select>/);

  const localeResponse = await fetch(`${baseUrl}/api/locale`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ locale: "en", return_to: "/login?error=1#token" }).toString(),
  });
  assert.equal(localeResponse.status, 303);
  assert.equal(localeResponse.headers.get("location"), "/login?error=1#token");
  assert.equal(localeResponse.headers.get("cache-control"), "no-store");
  assert.match(localeResponse.headers.get("set-cookie") ?? "", /pi_kit_locale=en; HttpOnly; SameSite=Strict/);

  const unsafeLocale = await fetch(`${baseUrl}/api/locale`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ locale: "es", return_to: "//evil.example" }).toString(),
  });
  assert.equal(unsafeLocale.status, 303);
  assert.equal(unsafeLocale.headers.get("location"), "/");
  assert.equal(unsafeLocale.headers.get("cache-control"), "no-store");
});
