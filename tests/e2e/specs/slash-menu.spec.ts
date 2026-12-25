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

function readPromptLog(app: Stack): Array<{ message?: string; images?: number }> {
  const raw = readFileSync(app.promptLog, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { message?: string; images?: number });
}

test("command palette opens via slash/button/Ctrl+K, groups commands and actions, filters/ranks, navigates, inserts, and executes prompts", async ({ page, app }) => {
  await signIn(page, app);
  const input = page.locator("#prompt-input");
  const overlay = page.locator("#command-palette-overlay");
  const dialog = page.locator("#command-palette");
  const search = page.locator("#command-palette-input");
  const results = page.locator("#command-palette-results");
  const items = results.locator(".slash-item");
  let sessionPosts = 0;
  let commandRequests = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname === "/api/sessions") sessionPosts += 1;
    if (request.method() === "GET" && url.pathname.endsWith("/commands")) commandRequests += 1;
  });

  await input.focus();
  await input.fill("/");
  await expect.poll(async () => ({
    posts: sessionPosts,
    commandRequests,
    chat: new URL(page.url()).searchParams.get("chat"),
    overlayHidden: await overlay.isHidden(),
    inputValue: await input.inputValue(),
    query: await search.inputValue(),
    expanded: await search.getAttribute("aria-expanded"),
    activeDescendant: await search.getAttribute("aria-activedescendant"),
    rows: await page.locator("#session-list .session-row").count(),
  })).toEqual({
    posts: 0,
    commandRequests: 0,
    chat: null,
    overlayHidden: false,
    inputValue: "",
    query: "/",
    expanded: "true",
    activeDescendant: "command-palette-option-0",
    rows: 0,
  });
  await expect(dialog).toHaveAttribute("role", "dialog");
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(search).toHaveAttribute("role", "combobox");
  await expect(search).toHaveAttribute("aria-controls", "command-palette-results");
  await expect(search).toHaveAttribute("aria-autocomplete", "list");
  await expect(results).toHaveAttribute("role", "listbox");
  const landingLabels = await results.locator(".slash-name").allTextContents();
  for (const label of ["/idioma", "/limpiar", "/nuevo", "New chat", "Change language", "Open notifications"]) {
    expect(landingLabels).toContain(label);
  }
  await expect(results.locator(".palette-group-label")).toHaveText(["Sessions", "Commands", "Actions"]);
  await expect(search).toHaveAttribute("aria-label", "Search sessions, commands or actions");
  await expect(dialog).toHaveAttribute("aria-label", "Command palette: commands, sessions, and actions");
  await expect(results).toHaveAttribute("aria-label", "Command palette: commands, sessions, and actions");
  await expect(page.locator("#command-palette-open")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#prompt-input")).toHaveValue("");
  await expect(page.locator("#command-palette-foot")).toContainText("Ctrl/⌘K");
  await expect(page.locator("#command-palette-close")).toHaveAttribute("aria-label", "Close");
  await page.keyboard.press("Escape");
  await expect(overlay).toBeHidden();
  await expect(search).toHaveAttribute("aria-expanded", "false");
  await expect(search).not.toHaveAttribute("aria-activedescendant", /.+/);
  await expect(page.locator("#command-palette-open")).toHaveAttribute("aria-expanded", "false");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  await expect(page).not.toHaveURL(/[?&]chat=/);
  await expect(page.locator("#session-list .session-row")).toHaveCount(0);
  expect(sessionPosts).toBe(0);

  await page.locator("#new-chat").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#session-list .session-row")).toHaveCount(1);

  await input.fill("/");
  await expect(overlay).toBeVisible();
  await expect(results.locator(".slash-item")).toHaveCount(27);
  await expect.poll(() => commandRequests).toBe(1);
  await expect(search).toBeFocused();
  await expect(input).toHaveValue("");
  await expect(search).toHaveValue("/");
  await expect(search).toHaveAttribute("aria-controls", "command-palette-results");
  await expect(search).toHaveAttribute("aria-autocomplete", "list");
  await expect(search).toHaveAttribute("aria-expanded", "true");
  const initialActiveId = await search.getAttribute("aria-activedescendant");
  expect(initialActiveId).not.toBeNull();
  const ariaState = await results.evaluate((element, activeId) => {
    const options = Array.from(element.querySelectorAll<HTMLElement>(".slash-item"));
    const ids = options.map((option) => option.id);
    const active = options.find((option) => option.id === activeId) ?? null;
    return {
      ids,
      unique: new Set(ids).size === ids.length,
      prefixed: ids.every((id) => id.startsWith("command-palette-option-")),
      selectedCount: options.filter((option) => option.getAttribute("aria-selected") === "true").length,
      activeSelected: active?.getAttribute("aria-selected") === "true",
    };
  }, initialActiveId);
  expect(ariaState.unique).toBe(true);
  expect(ariaState.prefixed).toBe(true);
  expect(ariaState.selectedCount).toBe(1);
  expect(ariaState.activeSelected).toBe(true);

  const sourceCounts = await results.locator(".slash-source").evaluateAll((elements) => (
    elements.reduce<Record<string, number>>((counts, element) => {
      const source = element.textContent?.trim() ?? "";
      counts[source] = (counts[source] ?? 0) + 1;
      return counts;
    }, {})
  ));
  expect(sourceCounts).toEqual({ extension: 1, prompt: 1, skill: 12, "pi-kit": 10, web: 3 });
  const labels = await results.locator(".slash-name").allTextContents();
  for (const label of [
    "/pi-kit",
    "/pi-kit-status",
    ...SKILL_NAMES.map((name) => `/skill:${name}`),
    "/pi-kit status",
    "/pi-kit doctor",
    "/pi-kit memory status",
    "/pi-kit compact",
    "/pi-kit dream",
    "/pi-kit backup",
    "/pi-kit start",
    "/pi-kit stop",
    "/pi-kit restart",
    "/pi-kit update",
    "/nuevo",
    "/idioma",
    "/limpiar",
  ]) {
    expect(labels).toContain(label);
  }
  expect(labels).not.toContain("/pi-kit rotate-secrets");
  expect(labels).not.toContain("/pi-kit service install");
  await expect(results).toContainText("[--recover-lock]");
  await expect(results).toContainText("[path]");
  await expect(results).toContainText("[--tunnel]");

  const metrics = await results.evaluate((element) => {
    const resultsElement = element as HTMLElement;
    const style = getComputedStyle(resultsElement);
    const rect = resultsElement.getBoundingClientRect();
    return {
      scrollHeight: resultsElement.scrollHeight,
      clientHeight: resultsElement.clientHeight,
      overflowY: style.overflowY,
      overflowX: style.overflowX,
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      horizontalOverflow: resultsElement.scrollWidth - resultsElement.clientWidth,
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

  await expect(search).toBeFocused();
  for (let step = 0; step < 26; step += 1) await page.keyboard.press("ArrowDown");
  await expect(items.last()).toHaveAttribute("aria-selected", "true");
  await expect(results.locator('.slash-item[aria-selected="true"]')).toHaveCount(1);
  expect(await search.getAttribute("aria-activedescendant")).toBe(await items.last().getAttribute("id"));
  const selectedMetrics = await results.evaluate((element) => {
    const resultsElement = element as HTMLElement;
    const selected = resultsElement.querySelector<HTMLElement>('.slash-item[aria-selected="true"]');
    if (selected === null) throw new Error("missing selected palette option");
    const resultsRect = resultsElement.getBoundingClientRect();
    const selectedRect = selected.getBoundingClientRect();
    return {
      scrollTop: resultsElement.scrollTop,
      resultsTop: resultsRect.top,
      resultsBottom: resultsRect.bottom,
      selectedTop: selectedRect.top,
      selectedBottom: selectedRect.bottom,
    };
  });
  expect(selectedMetrics.scrollTop).toBeGreaterThan(0);
  expect(selectedMetrics.selectedTop).toBeGreaterThanOrEqual(selectedMetrics.resultsTop - 0.5);
  expect(selectedMetrics.selectedBottom).toBeLessThanOrEqual(selectedMetrics.resultsBottom + 0.5);
  expect(readPromptLog(app)).toHaveLength(0);

  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toHaveAttribute("aria-selected", "true");
  expect(await search.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));
  await page.keyboard.press("Escape");
  await expect(overlay).toBeHidden();
  await expect(search).toHaveAttribute("aria-expanded", "false");
  expect(await search.getAttribute("aria-activedescendant")).toBeNull();
  await expect(input).toBeFocused();
  expect(readPromptLog(app)).toHaveLength(0);

  await input.fill("/");
  await expect(overlay).toBeVisible();
  await search.fill("/skill:");
  await expect(items).toHaveCount(12);
  expect(await results.locator(".slash-source").allTextContents()).toEqual(Array(12).fill("skill"));
  expect(await search.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));
  await search.fill("/nomatch");
  await expect(items).toHaveCount(1);
  await expect(items.first().locator(".slash-name")).toHaveText("Send message to current chat");
  await expect(search).toHaveAttribute("aria-activedescendant", /^command-palette-option-/);
  await search.fill("/skill:testing");
  await expect(items).toHaveCount(1);
  await expect(items.first().locator(".slash-name")).toHaveText("/skill:testing");
  await expect(items.first().locator(".slash-source")).toHaveText("skill");
  await expect(items.first()).toHaveAttribute("aria-selected", "true");
  await expect(search).toHaveAttribute("aria-expanded", "true");
  expect(await search.getAttribute("aria-activedescendant")).toBe(await items.first().getAttribute("id"));
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("/skill:testing ");
  await expect(overlay).toBeHidden();
  await expect(search).toHaveAttribute("aria-expanded", "false");
  expect(await search.getAttribute("aria-activedescendant")).toBeNull();
  await expect(input).toBeFocused();
  expect(readPromptLog(app)).toHaveLength(0);

  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");
  await expect.poll(() => readPromptLog(app).length).toBe(1);
  expect(readPromptLog(app)[0]).toMatchObject({ message: "/skill:testing", images: 0 });
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");

  await input.fill("/");
  await expect(overlay).toBeVisible();
  await search.fill("/pi-kit");
  await results.locator(".slash-name", { hasText: /^\/pi-kit$/ }).click();
  await expect(input).toHaveValue("/pi-kit ");
  await expect(overlay).toBeHidden();
  await expect(search).toHaveAttribute("aria-expanded", "false");
  expect(await search.getAttribute("aria-activedescendant")).toBeNull();
  await expect(input).toBeFocused();
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .notice").last()).toContainText("pi-kit doctor: ok");
  await expect.poll(() => readPromptLog(app).length).toBe(2);
  expect(readPromptLog(app)[1]).toMatchObject({ message: "/pi-kit", images: 0 });

  await page.locator("#command-palette-open").click();
  await expect(overlay).toBeVisible();
  await expect(search).toHaveValue("/");
  await search.fill("/pi-kit status");
  await expect(items).toHaveCount(1);
  await expect(items.first().locator(".slash-name")).toHaveText("/pi-kit status");
  await items.first().click();
  await expect(overlay).toBeHidden();
  await expect.poll(() => readPromptLog(app).length).toBe(3);
  expect(readPromptLog(app)[2]).toMatchObject({ message: "/pi-kit status", images: 0 });
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");

  await input.focus();
  await page.keyboard.press("Control+K");
  await expect(overlay).toBeVisible();
  await expect(search).toHaveValue("");
  await expect(results.locator(".palette-group-label")).toHaveText(["Sessions", "Commands", "Actions"]);
  await page.keyboard.press("Escape");
  await expect(overlay).toBeHidden();

  await page.locator("#command-palette-open").click();
  await expect(search).toHaveValue("/");
  await page.locator("#command-palette-close").click();
  await expect(overlay).toBeHidden();
  await expect(page.locator("#command-palette-open")).toBeFocused();
  await page.locator("#command-palette-open").click();
  await overlay.click({ position: { x: 4, y: 4 } });
  await expect(overlay).toBeHidden();
  await expect(page.locator("#command-palette-open")).toBeFocused();
});

test.describe("command palette on touch mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("renders as a full-screen sheet with 44px targets, tap selection, and keyboard consumption", async ({ page, app }) => {
    await signIn(page, app);
    const input = page.locator("#prompt-input");
    const overlay = page.locator("#command-palette-overlay");
    const dialog = page.locator("#command-palette");
    const search = page.locator("#command-palette-input");
    const results = page.locator("#command-palette-results");
    const items = results.locator(".slash-item");
    let sessionPosts = 0;
    let commandRequests = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() === "POST" && url.pathname === "/api/sessions") sessionPosts += 1;
      if (request.method() === "GET" && url.pathname.endsWith("/commands")) commandRequests += 1;
    });

    await input.focus();
    await input.fill("/");
    await expect(overlay).toBeVisible();
    await expect.poll(() => sessionPosts).toBe(0);
    expect(commandRequests).toBe(0);
    const landingLabels = await results.locator(".slash-name").allTextContents();
    for (const label of ["/idioma", "/limpiar", "/nuevo", "New chat", "Change language", "Open notifications"]) {
      expect(landingLabels).toContain(label);
    }
    await expect(results.locator(".palette-group-label")).toHaveText(["Sessions", "Commands", "Actions"]);
    const landingSheet = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
        borderRadius: style.borderRadius,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        documentOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
          - document.documentElement.clientWidth,
      };
    });
    expect(landingSheet.top).toBeLessThanOrEqual(1);
    expect(landingSheet.left).toBeLessThanOrEqual(1);
    expect(Math.abs(landingSheet.width - landingSheet.viewportWidth)).toBeLessThanOrEqual(1);
    expect(Math.abs(landingSheet.height - landingSheet.viewportHeight)).toBeLessThanOrEqual(1);
    expect(landingSheet.borderRadius).toBe("0px");
    expect(landingSheet.documentOverflow).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(overlay).toBeHidden();
    await expect(input).toBeFocused();

    await page.locator("#sidebar-toggle").tap();
    await page.locator("#new-chat").tap();
    await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);

    await input.fill("/");
    await expect(overlay).toBeVisible();
    await expect(items).toHaveCount(27);
    await expect.poll(() => commandRequests).toBe(1);
    const layout = await results.evaluate((element) => {
      const resultsElement = element as HTMLElement;
      const style = getComputedStyle(resultsElement);
      const rect = resultsElement.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        scrollHeight: resultsElement.scrollHeight,
        clientHeight: resultsElement.clientHeight,
        overflowY: style.overflowY,
        horizontalOverflow: resultsElement.scrollWidth - resultsElement.clientWidth,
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
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    expect(layout.overflowY).toBe("auto");
    expect(layout.horizontalOverflow).toBeLessThanOrEqual(1);
    expect(layout.documentOverflow).toBeLessThanOrEqual(1);

    const optionHeights = await items.evaluateAll((elements) => (
      elements.map((element) => element.getBoundingClientRect().height)
    ));
    expect(optionHeights).toHaveLength(27);
    for (const height of optionHeights) expect(height).toBeGreaterThanOrEqual(43.5);

    await search.fill("/skill:testing");
    await expect(items).toHaveCount(1);
    await expect(items.first().locator(".slash-name")).toHaveText("/skill:testing");
    await items.first().tap();
    await expect(input).toHaveValue("/skill:testing ");
    await expect(overlay).toBeHidden();
    await expect(search).toHaveAttribute("aria-expanded", "false");
    expect(await search.getAttribute("aria-activedescendant")).toBeNull();
    await expect(input).toBeFocused();
    expect(readPromptLog(app)).toHaveLength(0);

    await page.locator("#send-prompt").tap();
    await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");
    await expect.poll(() => readPromptLog(app).length).toBe(1);
    expect(readPromptLog(app)[0]).toMatchObject({ message: "/skill:testing", images: 0 });
    await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");

    await page.locator("#command-palette-open").tap();
    await expect(overlay).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toHaveAttribute("aria-selected", "true");
    expect(await search.getAttribute("aria-activedescendant")).toBe(await items.nth(1).getAttribute("id"));
    await page.keyboard.press("Enter");
    await expect(input).toHaveValue("/pi-kit-status ");
    await expect(overlay).toBeHidden();
    await expect(search).toHaveAttribute("aria-expanded", "false");
    expect(await search.getAttribute("aria-activedescendant")).toBeNull();
    await expect(input).toBeFocused();
    expect(readPromptLog(app)).toHaveLength(1);
  });
});
