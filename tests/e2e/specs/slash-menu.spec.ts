import { readFileSync } from "node:fs";
import { expect, signIn, test } from "../fixtures.js";
import type { Stack } from "../support/stack.js";

const SKILL_NAMES = [
  "architecture",
  "build-project",
  "ci-cd",
  "code-review",
  "conventions",
  "create-pr",
  "docker",
  "pi-kit-maintenance",
  "project-layout",
  "quality-gates",
  "security",
  "testing",
];

const EXPECTED_NAMES = [
  "/pi-kit",
  "/pi-kit-status",
  ...SKILL_NAMES.map((name) => `/skill:${name}`),
];

function readPromptLog(app: Stack): Array<{ message?: string; images?: number }> {
  const raw = readFileSync(app.promptLog, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { message?: string; images?: number });
}

test("slash palette renders all discovered commands with bounded scroll, keyboard selection, filtering, and normal prompt execution", async ({ page, app }) => {
  await signIn(page, app);
  const input = page.locator("#prompt-input");
  const menu = page.locator("#slash-menu");
  const items = menu.locator(".slash-item");
  let sessionPosts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/sessions") sessionPosts += 1;
  });

  await input.fill("/");
  await expect.poll(async () => ({
    chat: new URL(page.url()).searchParams.get("chat"),
    menuHidden: await menu.isHidden(),
    expanded: await input.getAttribute("aria-expanded"),
    activeDescendant: await input.getAttribute("aria-activedescendant"),
    rows: await page.locator("#session-list .session-row").count(),
    sessionPosts,
  })).toEqual({
    chat: null,
    menuHidden: true,
    expanded: "false",
    activeDescendant: null,
    rows: 0,
    sessionPosts: 0,
  });
  await input.fill("");
  await input.fill("/");
  await input.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page).not.toHaveURL(/[?&]chat=/);
  await expect(page.locator("#session-list .session-row")).toHaveCount(0);
  expect(sessionPosts).toBe(0);

  await input.fill("");
  await page.locator("#new-chat").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#session-list .session-row")).toHaveCount(1);
  await input.fill("/");
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("id", "slash-menu");
  await expect(menu).toHaveAttribute("role", "listbox");
  await expect(menu).toHaveAttribute("aria-label", "Commands");
  await expect(items).toHaveCount(14);
  await expect(input).toHaveAttribute("aria-controls", "slash-menu");
  await expect(input).toHaveAttribute("aria-haspopup", "listbox");
  await expect(input).toHaveAttribute("aria-autocomplete", "list");
  await expect(input).toHaveAttribute("aria-expanded", "true");

  const initialActiveId = await input.getAttribute("aria-activedescendant");
  expect(initialActiveId).not.toBeNull();
  const ariaState = await menu.evaluate((element, activeId) => {
    const options = Array.from(element.querySelectorAll<HTMLElement>(".slash-item"));
    const ids = options.map((option) => option.id);
    const active = options.find((option) => option.id === activeId) ?? null;
    return {
      ids,
      unique: new Set(ids).size === ids.length,
      prefixed: ids.every((id) => id.startsWith(`${element.id}-option-`)),
      selectedCount: options.filter((option) => option.getAttribute("aria-selected") === "true").length,
      activeSelected: active?.getAttribute("aria-selected") === "true",
    };
  }, initialActiveId);
  expect(ariaState.unique).toBe(true);
  expect(ariaState.prefixed).toBe(true);
  expect(ariaState.selectedCount).toBe(1);
  expect(ariaState.activeSelected).toBe(true);

  const sourceCounts = await menu.locator(".slash-source").evaluateAll((elements) => (
    elements.reduce<Record<string, number>>((counts, element) => {
      const source = element.textContent?.trim() ?? "";
      counts[source] = (counts[source] ?? 0) + 1;
      return counts;
    }, {})
  ));
  expect(sourceCounts).toEqual({ extension: 1, prompt: 1, skill: 12 });
  expect(await menu.locator(".slash-name").allTextContents()).toEqual(EXPECTED_NAMES);

  const metrics = await menu.evaluate((element) => {
    const menuElement = element as HTMLElement;
    const style = getComputedStyle(menuElement);
    const rect = menuElement.getBoundingClientRect();
    return {
      scrollHeight: menuElement.scrollHeight,
      clientHeight: menuElement.clientHeight,
      overflowY: style.overflowY,
      overflowX: style.overflowX,
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      horizontalOverflow: menuElement.scrollWidth - menuElement.clientWidth,
      documentOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
        - document.documentElement.clientWidth,
    };
  });
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  expect(["auto", "scroll"]).toContain(metrics.overflowY);
  expect(metrics.overflowX).toBe("hidden");
  expect(metrics.top).toBeGreaterThanOrEqual(0);
  expect(metrics.left).toBeGreaterThanOrEqual(0);
  expect(metrics.bottom).toBeLessThanOrEqual(metrics.viewportHeight);
  expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth);
  expect(metrics.horizontalOverflow).toBeLessThanOrEqual(1);
  expect(metrics.documentOverflow).toBeLessThanOrEqual(1);

  await expect(input).toBeFocused();
  for (let step = 0; step < 13; step += 1) await page.keyboard.press("ArrowDown");
  await expect(items.last()).toHaveAttribute("aria-selected", "true");
  await expect(menu.locator('.slash-item[aria-selected="true"]')).toHaveCount(1);
  expect(await input.getAttribute("aria-activedescendant")).toBe(await items.last().getAttribute("id"));
  const selectedMetrics = await menu.evaluate((element) => {
    const menuElement = element as HTMLElement;
    const selected = menuElement.querySelector<HTMLElement>('.slash-item[aria-selected="true"]');
    if (selected === null) throw new Error("missing selected slash option");
    const menuRect = menuElement.getBoundingClientRect();
    const selectedRect = selected.getBoundingClientRect();
    return {
      scrollTop: menuElement.scrollTop,
      menuTop: menuRect.top,
      menuBottom: menuRect.bottom,
      selectedTop: selectedRect.top,
      selectedBottom: selectedRect.bottom,
    };
  });
  expect(selectedMetrics.scrollTop).toBeGreaterThan(0);
  expect(selectedMetrics.selectedTop).toBeGreaterThanOrEqual(selectedMetrics.menuTop - 0.5);
  expect(selectedMetrics.selectedBottom).toBeLessThanOrEqual(selectedMetrics.menuBottom + 0.5);
  expect(readPromptLog(app)).toHaveLength(0);

  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toHaveAttribute("aria-selected", "true");
  expect(await input.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(input).toHaveAttribute("aria-expanded", "false");
  expect(await input.getAttribute("aria-activedescendant")).toBeNull();
  await expect(input).toBeFocused();
  expect(readPromptLog(app)).toHaveLength(0);

  await input.fill("");
  await input.fill("/");
  await expect(menu).toBeVisible();
  await expect(input).toHaveAttribute("aria-expanded", "true");
  await input.fill("/skill:");
  await expect(items).toHaveCount(12);
  expect(await menu.locator(".slash-source").allTextContents()).toEqual(Array(12).fill("skill"));
  expect(await input.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));
  await input.fill("/nomatch");
  await expect(menu).toBeHidden();
  await expect(input).toHaveAttribute("aria-expanded", "false");
  expect(await input.getAttribute("aria-activedescendant")).toBeNull();
  await input.fill("/skill:testing");
  await expect(items).toHaveCount(1);
  await expect(items.first().locator(".slash-name")).toHaveText("/skill:testing");
  await expect(items.first().locator(".slash-source")).toHaveText("skill");
  await expect(items.first()).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-expanded", "true");
  expect(await input.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("/skill:testing ");
  await expect(menu).toBeHidden();
  await expect(input).toHaveAttribute("aria-expanded", "false");
  expect(await input.getAttribute("aria-activedescendant")).toBeNull();
  await expect(input).toBeFocused();
  expect(readPromptLog(app)).toHaveLength(0);

  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");
  await expect.poll(() => readPromptLog(app).length).toBe(1);
  expect(readPromptLog(app)[0]).toMatchObject({ message: "/skill:testing", images: 0 });
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");

  await input.fill("/pi-kit");
  await expect(menu).toBeVisible();
  await expect(items).toHaveCount(3);
  await expect(items.first().locator(".slash-name")).toHaveText("/pi-kit");
  await expect(items.first().locator(".slash-source")).toHaveText("extension");
  await items.first().click();
  await expect(input).toHaveValue("/pi-kit ");
  await expect(menu).toBeHidden();
  await expect(input).toHaveAttribute("aria-expanded", "false");
  expect(await input.getAttribute("aria-activedescendant")).toBeNull();
  await expect(input).toBeFocused();
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .notice").last()).toContainText("pi-kit doctor: ok");
  await expect.poll(() => readPromptLog(app).length).toBe(2);
  expect(readPromptLog(app)[1]).toMatchObject({ message: "/pi-kit", images: 0 });
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
});

test.describe("slash palette on touch mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("renders bounded scrollable options with 44px targets, tap selection, and keyboard consumption", async ({ page, app }) => {
    await signIn(page, app);
    const input = page.locator("#prompt-input");
    const menu = page.locator("#slash-menu");
    const items = menu.locator(".slash-item");
    let sessionPosts = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/sessions") sessionPosts += 1;
    });

    await input.fill("/");
    await expect.poll(async () => ({
      chat: new URL(page.url()).searchParams.get("chat"),
      menuHidden: await menu.isHidden(),
      expanded: await input.getAttribute("aria-expanded"),
      activeDescendant: await input.getAttribute("aria-activedescendant"),
      rows: await page.locator("#session-list .session-row").count(),
      sessionPosts,
    })).toEqual({
      chat: null,
      menuHidden: true,
      expanded: "false",
      activeDescendant: null,
      rows: 0,
      sessionPosts: 0,
    });

    await input.fill("");
    await page.locator("#sidebar-toggle").tap();
    await page.locator("#new-chat").tap();
    await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
    await input.fill("/");
    await expect(menu).toBeVisible();
    await expect(items).toHaveCount(14);
    await expect(input).toHaveAttribute("aria-expanded", "true");
    expect(await input.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));

    const layout = await menu.evaluate((element) => {
      const menuElement = element as HTMLElement;
      const style = getComputedStyle(menuElement);
      const rect = menuElement.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        height: rect.height,
        maxHeight: style.maxHeight,
        scrollHeight: menuElement.scrollHeight,
        clientHeight: menuElement.clientHeight,
        horizontalOverflow: menuElement.scrollWidth - menuElement.clientWidth,
        documentOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
          - document.documentElement.clientWidth,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    });
    expect(layout.top).toBeGreaterThanOrEqual(0);
    expect(layout.left).toBeGreaterThanOrEqual(0);
    expect(layout.bottom).toBeLessThanOrEqual(layout.viewportHeight);
    expect(layout.right).toBeLessThanOrEqual(layout.viewportWidth);
    expect(layout.height).toBeGreaterThan(0);
    expect(layout.height).toBeLessThanOrEqual(321);
    expect(layout.maxHeight).toMatch(/320px|min\(/);
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    expect(layout.horizontalOverflow).toBeLessThanOrEqual(1);
    expect(layout.documentOverflow).toBeLessThanOrEqual(1);

    const optionHeights = await items.evaluateAll((elements) => (
      elements.map((element) => element.getBoundingClientRect().height)
    ));
    expect(optionHeights).toHaveLength(14);
    for (const height of optionHeights) expect(height).toBeGreaterThanOrEqual(43.5);

    await menu.evaluate((element) => {
      const menuElement = element as HTMLElement;
      menuElement.scrollTop = menuElement.scrollHeight;
      menuElement.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => menu.evaluate((element) => (element as HTMLElement).scrollTop)).toBeGreaterThan(0);
    const lastVisible = await menu.evaluate((element) => {
      const menuElement = element as HTMLElement;
      const last = menuElement.querySelector<HTMLElement>(".slash-item:last-child");
      if (last === null) throw new Error("missing last slash option");
      const menuRect = menuElement.getBoundingClientRect();
      const lastRect = last.getBoundingClientRect();
      return {
        top: lastRect.top,
        bottom: lastRect.bottom,
        menuTop: menuRect.top,
        menuBottom: menuRect.bottom,
      };
    });
    expect(lastVisible.top).toBeGreaterThanOrEqual(lastVisible.menuTop - 0.5);
    expect(lastVisible.bottom).toBeLessThanOrEqual(lastVisible.menuBottom + 0.5);

    await items.last().tap();
    await expect(input).toHaveValue("/skill:testing ");
    await expect(menu).toBeHidden();
    await expect(input).toHaveAttribute("aria-expanded", "false");
    expect(await input.getAttribute("aria-activedescendant")).toBeNull();
    await expect(input).toBeFocused();
    expect(readPromptLog(app)).toHaveLength(0);

    await page.locator("#send-prompt").tap();
    await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");
    await expect.poll(() => readPromptLog(app).length).toBe(1);
    expect(readPromptLog(app)[0]).toMatchObject({ message: "/skill:testing", images: 0 });
    await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");

    await input.fill("/");
    await expect(menu).toBeVisible();
    await expect(items).toHaveCount(14);
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toHaveAttribute("aria-selected", "true");
    expect(await input.getAttribute("aria-activedescendant")).toBe(await items.nth(1).getAttribute("id"));
    await page.keyboard.press("Enter");
    await expect(input).toHaveValue("/pi-kit-status ");
    await expect(menu).toBeHidden();
    await expect(input).toHaveAttribute("aria-expanded", "false");
    expect(await input.getAttribute("aria-activedescendant")).toBeNull();
    await expect(input).toBeFocused();
    expect(readPromptLog(app)).toHaveLength(1);
  });
});
