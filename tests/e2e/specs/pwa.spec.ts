import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";

const MANIFEST_ICONS = new Map<string, number>([
  ["/icons/icon-192.png", 192],
  ["/icons/icon-512.png", 512],
  ["/icons/icon-maskable-512.png", 512],
]);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function expectHeadMetadata(page: Page): Promise<void> {
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    "content",
    "width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
  );
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "dark");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#141414");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
  await expect(page.locator('link[rel="icon"][sizes="32x32"]')).toHaveAttribute("href", "/icons/favicon-32.png");
  await expect(page.locator('link[rel="icon"][sizes="32x32"]')).toHaveAttribute("type", "image/png");
  await expect(page.locator('link[rel="icon"][sizes="16x16"]')).toHaveAttribute("href", "/icons/favicon-16.png");
  await expect(page.locator('link[rel="icon"][sizes="16x16"]')).toHaveAttribute("type", "image/png");
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/icons/apple-touch-icon.png");
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("sizes", "180x180");
  await expect(page.locator('meta[name="mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute("content", "pi-kit");
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute(
    "content",
    "black-translucent",
  );
}

async function expectBrandImage(page: Page, selector: string): Promise<void> {
  const image = page.locator(selector);
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", "/icons/icon-192.png");
  await expect(image).toHaveAttribute("alt", "");
  await expect(image).toHaveAttribute("aria-hidden", "true");
  await expect.poll(async () => image.evaluate((element: HTMLImageElement) => (
    element.complete ? element.naturalWidth : 0
  ))).toBe(192);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

function seedExternalNotification(home: string): void {
  const database = new DatabaseSync(join(home, "state", "pi-kit.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 2000");
    const insert = database.prepare(
      "INSERT OR REPLACE INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run(
      "pwa-external-link",
      "2026-12-14T12:00:00.000Z",
      "info",
      "orchestrator",
      "PWA external link",
      "External reference should open safely",
      "https://example.com/report",
      null,
    );
  } finally {
    database.close();
  }
}

test("serves manifest, icons, and PWA metadata on login and authenticated pages without service workers", async ({ page, app }) => {
  const loginResponse = await page.goto(`${app.webUrl}/login`);
  expect(loginResponse).not.toBeNull();
  const csp = loginResponse?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("manifest-src 'self'");
  expect(csp).toContain("img-src 'self'");
  await expectHeadMetadata(page);
  await expectBrandImage(page, ".brand-mark");
  await expectNoHorizontalOverflow(page);

  const manifest = await page.evaluate(async () => {
    const response = await fetch("/manifest.webmanifest");
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body: await response.json() as Record<string, unknown>,
    };
  });
  expect(manifest.status).toBe(200);
  expect(manifest.contentType).toMatch(/^application\/manifest\+json(?:;|$)/);
  expect(manifest.body).toMatchObject({
    id: "/",
    name: "pi-kit",
    short_name: "pi-kit",
    start_url: "/",
    scope: "/",
    display: "standalone",
    theme_color: "#141414",
    background_color: "#141414",
  });
  expect(typeof manifest.body.description).toBe("string");
  expect(manifest.body.prefer_related_applications).toBeUndefined();
  expect(Object.keys(manifest.body).some((key) => /service.?worker/i.test(key))).toBe(false);
  const icons = manifest.body.icons as Array<{ src: string; sizes: string; type: string; purpose: string }>;
  expect(Array.isArray(icons)).toBe(true);
  for (const icon of icons) {
    expect(icon.type).toBe("image/png");
    expect(["any", "maskable"]).toContain(icon.purpose);
    expect(MANIFEST_ICONS.has(icon.src)).toBe(true);
  }
  for (const [src, expectedSize] of MANIFEST_ICONS) {
    expect(icons.some((icon) => icon.src === src)).toBe(true);
    const result = await page.evaluate(async (source) => {
      const response = await fetch(source, { redirect: "manual" });
      const buffer = new Uint8Array(await response.arrayBuffer());
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        signature: Array.from(buffer.slice(0, 8)),
        width: view.getUint32(16),
        height: view.getUint32(20),
        bitDepth: buffer[24],
        colorType: buffer[25],
      };
    }, src);
    expect(result.status).toBe(200);
    expect(result.contentType).toMatch(/^image\/png(?:;|$)/);
    expect(result.signature).toEqual(PNG_SIGNATURE);
    expect(result.width).toBe(expectedSize);
    expect(result.height).toBe(expectedSize);
    expect(result.bitDepth).toBe(8);
    expect(result.colorType).toBe(2);
  }
  const appleIcon = await page.evaluate(async () => {
    const response = await fetch("/icons/apple-touch-icon.png");
    const buffer = new Uint8Array(await response.arrayBuffer());
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      width: view.getUint32(16),
      height: view.getUint32(20),
    };
  });
  expect(appleIcon.status).toBe(200);
  expect(appleIcon.contentType).toMatch(/^image\/png(?:;|$)/);
  expect(appleIcon.width).toBe(180);
  expect(appleIcon.height).toBe(180);

  const loadedImages = await page.evaluate(async (sources) => Promise.all(
    sources.map((source) => new Promise<{ source: string; loaded: boolean; width: number; height: number }>((resolvePromise) => {
      const image = new Image();
      image.onload = () => {
        resolvePromise({ source, loaded: true, width: image.naturalWidth, height: image.naturalHeight });
      };
      image.onerror = () => {
        resolvePromise({ source, loaded: false, width: 0, height: 0 });
      };
      image.src = source;
    })),
  ), [...MANIFEST_ICONS.keys(), "/icons/apple-touch-icon.png"]);
  for (const image of loadedImages) {
    const expectedSize = image.source.includes("apple-touch-icon") ? 180 : MANIFEST_ICONS.get(image.source);
    expect(image.loaded, `${image.source} must decode in the page`).toBe(true);
    expect(image.width).toBe(expectedSize);
    expect(image.height).toBe(expectedSize);
  }

  const serviceWorkerCount = await page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return 0;
    try {
      return (await navigator.serviceWorker.getRegistrations()).length;
    } catch {
      return 0;
    }
  });
  expect(serviceWorkerCount).toBe(0);

  await signIn(page, app);
  await expectHeadMetadata(page);
  await expectBrandImage(page, ".brand-logo");
  await expectNoHorizontalOverflow(page);

  seedExternalNotification(app.home);
  await page.goto(`${app.webUrl}/notifications`);
  await expect(page.locator('[data-notification-id="pwa-external-link"]')).toHaveCount(1);
  const externalLink = page.locator('[data-notification-id="pwa-external-link"] a.notification-ref');
  await expect(externalLink).toHaveAttribute("href", "https://example.com/report");
  await expect(externalLink).toHaveAttribute("target", "_blank");
  expect(await externalLink.getAttribute("rel")).toContain("noopener");
  expect(await externalLink.getAttribute("rel")).toContain("noreferrer");
  await expectHeadMetadata(page);

  await page.goto(`${app.webUrl}/operations`);
  await expect(page.locator(".operations-shell")).toBeVisible();
  await expectHeadMetadata(page);
  await expectNoHorizontalOverflow(page);
});

test("mobile standalone-like session keeps login, deep links, drawer logout, and relogin working at 390x844", async ({ page, context, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const chat = await app.createChat("PWA Chat");

  await page.goto(`${app.webUrl}/login`);
  await expectHeadMetadata(page);
  await expectBrandImage(page, ".brand-mark");
  await expectNoHorizontalOverflow(page);
  await page.locator("#token").fill(app.webToken);
  await page.locator("form.login-form button[type=submit]").click();
  await expect(page).toHaveURL(`${app.webUrl}/`);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(page.locator(".chat-header")).toBeVisible();
  await expect(page.locator("#prompt-input")).toBeVisible();
  await expect(page.locator("#sidebar-toggle")).toBeVisible();

  const cookie = (await context.cookies()).find((entry) => entry.name === "pi_kit_auth");
  expect(cookie).toBeDefined();
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe("Strict");
  expect(cookie?.path).toBe("/");
  expect(cookie?.value).not.toBe(app.webToken);
  expect(cookie?.value ?? "").not.toContain(app.webToken);
  await expectNoHorizontalOverflow(page);

  const shellMargins = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>(".chat-header");
    const composer = document.querySelector<HTMLElement>(".composer");
    if (!header || !composer) throw new Error("missing chat shell elements");
    const headerRect = header.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    return {
      headerTop: headerRect.top,
      headerBottom: headerRect.bottom,
      composerLeft: composerRect.left,
      composerRight: composerRect.right,
      composerBottom: composerRect.bottom,
      width: window.innerWidth,
      height: window.innerHeight,
      bodyOverflow: getComputedStyle(document.body).overflow,
    };
  });
  expect(shellMargins.headerTop).toBeGreaterThanOrEqual(0);
  expect(shellMargins.headerBottom).toBeGreaterThan(shellMargins.headerTop);
  expect(shellMargins.composerLeft).toBeGreaterThanOrEqual(0);
  expect(shellMargins.composerRight).toBeLessThanOrEqual(shellMargins.width + 0.5);
  expect(shellMargins.composerBottom).toBeLessThanOrEqual(shellMargins.height + 0.5);
  expect(shellMargins.bodyOverflow).toBe("hidden");

  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chat.id}`));
  await expect(page.locator("#chat-title")).toHaveText("PWA Chat");
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chat.id}`));
  await expect(page.locator("#chat-title")).toHaveText("PWA Chat");
  await expect(page.locator(".chat-header")).toBeVisible();
  await expect(page.locator("#prompt-input")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.locator("#sidebar-toggle").click();
  await expect(page.locator("#sidebar")).toHaveAttribute("data-open", "true");
  await expect(page.locator("#sidebar")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${app.webUrl}/login`);
  await expect(page.locator("#token")).toBeVisible();
  await expectHeadMetadata(page);

  await page.goto(`${app.webUrl}/`);
  await expect(page).toHaveURL(`${app.webUrl}/login`);

  await page.locator("#token").fill(app.webToken);
  await page.locator("form.login-form button[type=submit]").click();
  await expect(page).toHaveURL(`${app.webUrl}/`);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(page.locator("#prompt-input")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("standalone mobile layout reserves a 48px bottom safe-area fallback", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, app);
  const insets = await page.evaluate(() => {
    const standaloneRules: CSSMediaRule[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (
          rule instanceof CSSMediaRule
          && /display-mode:\s*standalone/.test(rule.conditionText)
          && /(?:max-width:\s*767px|width\s*<=\s*767px)/.test(rule.conditionText)
        ) {
          standaloneRules.push(rule);
        }
      }
    }
    if (standaloneRules.length === 0) throw new Error("standalone media rule missing");
    for (const rule of standaloneRules) rule.media.mediaText = "all";
    const composerWrap = document.querySelector<HTMLElement>(".composer-wrap");
    const sidebar = document.querySelector<HTMLElement>("#sidebar");
    const header = document.querySelector<HTMLElement>(".chat-header");
    if (!composerWrap || !sidebar || !header) throw new Error("missing standalone elements");
    return {
      composerBottom: parseFloat(getComputedStyle(composerWrap).paddingBottom),
      sidebarBottom: parseFloat(getComputedStyle(sidebar).paddingBottom),
      headerBottom: parseFloat(getComputedStyle(header).paddingBottom),
    };
  });
  expect(insets.composerBottom).toBeGreaterThanOrEqual(47.5);
  expect(insets.sidebarBottom).toBeGreaterThanOrEqual(47.5);
  expect(insets.headerBottom).toBeLessThan(47);
});
