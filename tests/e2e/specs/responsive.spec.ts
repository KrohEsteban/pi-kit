import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";
import type { Stack } from "../support/stack.js";

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

async function expectVisibleFocus(page: Page, selectors: string[]): Promise<void> {
  await expect.poll(async () => page.evaluate((allowed) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return null;
    const rect = active.getBoundingClientRect();
    const style = getComputedStyle(active);
    if (rect.width <= 0 || rect.height <= 0 || style.display === "none" || style.visibility === "hidden") {
      return null;
    }
    return allowed.find((selector) => active.matches(selector)) ?? null;
  }, selectors)).not.toBeNull();
}

async function seedResponsiveHistory(app: Stack): Promise<{ id: string; title: string }> {
  const chat = await app.createChat("Responsive history");
  const directory = join(app.home, "sessions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const records: Array<Record<string, unknown>> = [
    {
      type: "session",
      version: 3,
      id: chat.id,
      timestamp: "2026-12-14T12:00:00.000Z",
      cwd: "/home/user",
    },
  ];
  let parentId: string | null = null;
  let index = 0;
  const pushMessage = (role: string, content: Array<Record<string, unknown>>, messageRole = role): string => {
    const id = `entry-${index}`;
    index += 1;
    records.push({
      type: "message",
      id,
      parentId,
      timestamp: new Date(Date.UTC(2026, 11, 14, 12, 0, index)).toISOString(),
      message: { role: messageRole, content },
    });
    parentId = id;
    return id;
  };
  for (let item = 0; item < 14; item += 1) {
    pushMessage(
      item % 2 === 0 ? "user" : "assistant",
      [{ type: "text", text: `Responsive history ${item} ${"wrapping text ".repeat(12)}` }],
    );
  }
  const assistantId = pushMessage("assistant", [
    { type: "thinking", thinking: `Reasoning ${"reason".repeat(100)}` },
    {
      type: "text",
      text: [
        "Structured responsive answer",
        "",
        "```js",
        `const payload = "${"code".repeat(100)}";`,
        "```",
        "",
        "| Column A | Column B |",
        "| --- | --- |",
        `| ${"cell".repeat(25)} | ${"value".repeat(25)} |`,
      ].join("\n"),
    },
    { type: "toolCall", id: "call-responsive", name: "bash", arguments: { command: `echo ${"x".repeat(300)}` } },
  ]);
  const resultId = `entry-${index}`;
  index += 1;
  records.push({
    type: "message",
    id: resultId,
    parentId: assistantId,
    timestamp: "2026-12-14T12:00:40.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call-responsive",
      toolName: "bash",
      content: [{ type: "text", text: `tool output ${"output".repeat(100)}` }],
      isError: false,
    },
  });
  const compactionId = `entry-${index}`;
  index += 1;
  records.push({
    type: "compaction",
    id: compactionId,
    parentId: resultId,
    timestamp: "2026-12-14T12:00:41.000Z",
    summary: `Compaction summary ${"summary".repeat(100)}`,
    firstKeptEntryId: resultId,
    tokensBefore: 100,
  });
  parentId = compactionId;
  pushMessage("assistant", [{ type: "text", text: "Final responsive structured message" }]);
  writeFileSync(
    join(directory, `${chat.id}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
  return chat;
}

function seedResponsiveNotifications(home: string): void {
  const database = new DatabaseSync(join(home, "state", "pi-kit.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 2000");
    const insert = database.prepare(
      "INSERT OR REPLACE INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const longToken = "long".repeat(80);
    const levels = ["info", "warning", "error", "info"];
    for (const [index, level] of levels.entries()) {
      insert.run(
        `responsive-notification-${index}`,
        new Date(Date.UTC(2026, 11, 14, 12, 0, index)).toISOString(),
        level,
        "orchestrator",
        `Notification ${index} ${longToken}`,
        `Notification body ${index} ${longToken}`,
        index % 2 === 0 ? "/operations" : null,
        index === 0 ? "2026-12-14T12:05:00.000Z" : null,
      );
    }
  } finally {
    database.close();
  }
}

test("mobile drawer handles focus trap, Escape, backdrop, selection, new chat, touch targets, and resize at 390x844", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const seeds = await app.seedChats(["Mobile Alpha", "Mobile Beta"]);
  const first = seeds[0];
  if (first === undefined) throw new Error("Seed chat missing");
  await signIn(page, app);

  const toggle = page.locator("#sidebar-toggle");
  const sidebar = page.locator("#sidebar");
  const backdrop = page.locator("#sidebar-backdrop");
  const chatPanel = page.locator("#chat-panel");

  await page.setViewportSize({ width: 320, height: 640 });
  await expect(toggle).toBeVisible();
  await expect(sidebar).toBeHidden();
  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await expect(sidebar).toBeVisible();
  const narrowDrawer = await page.evaluate(() => {
    const sidebarElement = document.querySelector<HTMLElement>("#sidebar");
    const header = document.querySelector<HTMLElement>(".sidebar-header");
    const brandSub = document.querySelector<HTMLElement>(".brand-sub");
    const actions = document.querySelector<HTMLElement>(".sidebar-header-actions");
    if (!sidebarElement || !header || !brandSub || !actions) {
      throw new Error("missing narrow drawer elements");
    }
    const sidebarRect = sidebarElement.getBoundingClientRect();
    const subRect = brandSub.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    return {
      width: sidebarRect.width,
      brandSubWidth: subRect.width,
      brandSubRight: subRect.right,
      actionsLeft: actionsRect.left,
      headerOverflow: header.scrollWidth - header.clientWidth,
      overflowX: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
        - document.documentElement.clientWidth,
    };
  });
  expect(narrowDrawer.width).toBeLessThanOrEqual(280.5);
  expect(narrowDrawer.brandSubWidth).toBeGreaterThan(0);
  expect(narrowDrawer.brandSubRight).toBeLessThanOrEqual(narrowDrawer.actionsLeft + 0.5);
  expect(narrowDrawer.headerOverflow).toBeLessThanOrEqual(1);
  expect(narrowDrawer.overflowX).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(toggle).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });

  await expect(toggle).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(sidebar).toHaveAttribute("inert", "");
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await expect(backdrop).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-controls", "sidebar");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAttribute("aria-label", "Open chat menu");
  expect(await chatPanel.evaluate((element) => (element as HTMLElement).inert)).toBe(false);

  await toggle.click();
  await expect(sidebar).toBeVisible();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await expect(sidebar).not.toHaveAttribute("inert", "");
  await expect(sidebar).not.toHaveAttribute("aria-hidden", "true");
  await expect(backdrop).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAttribute("aria-label", "Close chat menu");
  await expect(page.locator("#sidebar-close")).toBeFocused();
  expect(await chatPanel.evaluate((element) => (element as HTMLElement).inert)).toBe(true);
  const drawerBox = await sidebar.boundingBox();
  expect(drawerBox?.width ?? 0).toBeGreaterThan(300);
  expect(drawerBox?.width ?? 999).toBeLessThanOrEqual(350.5);

  const focusSequence = await page.evaluate(() => {
    const container = document.querySelector<HTMLElement>("#sidebar");
    if (container === null) throw new Error("missing sidebar");
    const focusables = [...container.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href]")]
      .filter((element) => !element.hasAttribute("disabled")
        && !element.hidden
        && element.getAttribute("aria-hidden") !== "true"
        && element.getClientRects().length > 0
        && getComputedStyle(element).visibility !== "hidden");
    focusables.at(-1)?.focus();
    return focusables.length;
  });
  expect(focusSequence).toBeGreaterThan(2);
  await page.keyboard.press("Tab");
  await expect(page.locator("#new-chat")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const trapped = await page.evaluate(() => {
    const container = document.querySelector<HTMLElement>("#sidebar");
    const active = document.activeElement as HTMLElement | null;
    if (container === null || active === null) return { inside: false, index: -1, count: 0 };
    const focusables = [...container.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href]")]
      .filter((element) => !element.hasAttribute("disabled")
        && !element.hidden
        && element.getAttribute("aria-hidden") !== "true"
        && element.getClientRects().length > 0
        && getComputedStyle(element).visibility !== "hidden");
    return {
      inside: container.contains(active),
      index: focusables.indexOf(active),
      count: focusables.length,
    };
  });
  expect(trapped.inside).toBe(true);
  expect(trapped.index).toBe(trapped.count - 1);

  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(sidebar).toHaveAttribute("inert", "");
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await expect(backdrop).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAttribute("aria-label", "Open chat menu");
  await expect(toggle).toBeFocused();
  expect(await chatPanel.evaluate((element) => (element as HTMLElement).inert)).toBe(false);

  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await page.mouse.click(380, 420);
  await expect(sidebar).toBeHidden();
  await expect(toggle).toBeFocused();

  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await expect(sidebar).toBeVisible();
  const sessionActionBox = await page.locator("#session-list .session-action").first().boundingBox();
  expect(sessionActionBox?.width ?? 0).toBeGreaterThanOrEqual(43.5);
  expect(sessionActionBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  const sessionItemBox = await page.locator("#session-list .session-item").first().boundingBox();
  expect(sessionItemBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  await page.locator(`#session-list .session-row[data-session-id="${first.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Mobile Alpha");
  await expect(sidebar).toBeHidden();
  await expect(sidebar).toHaveAttribute("inert", "");
  await expect(toggle).toBeFocused();

  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await expect(sidebar).toBeVisible();
  await page.locator("#new-chat").click();
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(sidebar).toBeHidden();
  await expect(page.locator("#prompt-input")).toBeFocused();

  await page.locator("#file-input").setInputFiles({
    name: "mobile-note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("responsive attachment"),
  });
  const chipBox = await page.locator("#attachments .attachment-chip").first().boundingBox();
  expect(chipBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  const removeBox = await page.locator("#attachments .attachment-remove").first().boundingBox();
  expect(removeBox?.width ?? 0).toBeGreaterThanOrEqual(43.5);
  expect(removeBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  await page.locator("#attachments .attachment-remove").first().click();
  await expect(page.locator("#attachments .attachment-chip")).toHaveCount(0);

  const toggleBox = await toggle.boundingBox();
  expect(toggleBox?.width ?? 0).toBeGreaterThanOrEqual(43.5);
  expect(toggleBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);

  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(toggle).toBeHidden();
  await expect(sidebar).toBeVisible();
  await expect(backdrop).toBeHidden();
  const desktopState = await sidebar.evaluate((element) => ({
    dataOpen: (element as HTMLElement).dataset.open ?? null,
    inert: (element as HTMLElement).inert,
    ariaHidden: element.hasAttribute("aria-hidden"),
    position: getComputedStyle(element).position,
    width: element.getBoundingClientRect().width,
  }));
  expect(desktopState).toEqual({
    dataOpen: null,
    inert: false,
    ariaHidden: false,
    position: "static",
    width: 286,
  });
  expect(await chatPanel.evaluate((element) => (element as HTMLElement).inert)).toBe(false);
  const desktopPanelBox = await chatPanel.boundingBox();
  expect(desktopPanelBox?.x ?? 0).toBeGreaterThanOrEqual(285);
  await expectNoHorizontalOverflow(page);
  await expectVisibleFocus(page, ["#prompt-input", ".session-item"]);

  const desktopSidebarTarget = page.locator("#session-list .session-item").first();
  await desktopSidebarTarget.focus();
  await expect(desktopSidebarTarget).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(toggle).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(sidebar).toHaveAttribute("inert", "");
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await expect(backdrop).toBeHidden();
  await expect(toggle).toBeFocused();
  await expectVisibleFocus(page, ["#sidebar-toggle"]);
  expect(await chatPanel.evaluate((element) => (element as HTMLElement).inert)).toBe(false);
});

test("mobile 390x844 uses one internal messages scroll, safe-area composer inset, and wraps structured history without card scroll", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const chat = await seedResponsiveHistory(app);
  await signIn(page, app);
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toHaveCount(1);
  await page.locator("#sidebar-toggle").click();
  await expect(page.locator("#sidebar")).toHaveAttribute("data-open", "true");
  await expect(page.locator("#sidebar")).toBeVisible();
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Responsive history");
  await expect(page.locator("#sidebar")).toBeHidden();
  await expect(page.locator(".thinking-panel")).toHaveCount(1);
  await expect(page.locator(".history-compaction")).toHaveCount(1);
  await expect(page.locator(".tool-card")).toHaveCount(1);
  await page.locator(".thinking-panel summary").click();
  await page.locator(".history-compaction summary").click();
  await page.locator(".tool-card > summary").click();
  for (const selector of [".thinking-panel summary", ".history-compaction summary", ".tool-card > summary"]) {
    const summaryBox = await page.locator(selector).boundingBox();
    expect(summaryBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  }
  const toolCloseBox = await page.locator(".tool-card .activity-close").boundingBox();
  expect(toolCloseBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  expect(toolCloseBox?.width ?? 0).toBeGreaterThanOrEqual(43.5);

  const metrics = await page.evaluate(() => {
    const chatPanel = document.querySelector<HTMLElement>("#chat-panel");
    const header = document.querySelector<HTMLElement>(".chat-header");
    const connectionError = document.querySelector<HTMLElement>("#connection-error");
    const historyError = document.querySelector<HTMLElement>("#history-error");
    const messages = document.querySelector<HTMLElement>("#messages");
    const history = document.querySelector<HTMLElement>(".history-region");
    const composerWrap = document.querySelector<HTMLElement>(".composer-wrap");
    const composer = document.querySelector<HTMLElement>(".composer");
    const attach = document.querySelector<HTMLElement>(".attach-button");
    const palette = document.querySelector<HTMLElement>("#command-palette-open");
    const send = document.querySelector<HTMLElement>("#send-prompt");
    const cancel = document.querySelector<HTMLElement>("#cancel-run");
    const textarea = document.querySelector<HTMLElement>("#prompt-input");
    if (!chatPanel || !header || !connectionError || !historyError
      || !messages || !history || !composerWrap || !composer
      || !attach || !palette || !send || !cancel || !textarea) {
      throw new Error("missing chat layout elements");
    }
    const rect = (element: HTMLElement) => element.getBoundingClientRect();
    const gutterProbe = document.createElement("div");
    gutterProbe.style.width = "var(--chat-gutter)";
    document.body.append(gutterProbe);
    const gutter = rect(gutterProbe).width;
    gutterProbe.remove();
    const headerStyle = getComputedStyle(header);
    const messagesStyle = getComputedStyle(messages);
    const connectionStyle = getComputedStyle(connectionError);
    const historyErrorStyle = getComputedStyle(historyError);
    const composerWrapStyle = getComputedStyle(composerWrap);
    const chatPanelRect = rect(chatPanel);
    const composerWrapRect = rect(composerWrap);
    const composerContentLeft = composerWrapRect.left + parseFloat(composerWrapStyle.paddingLeft);
    const composerContentRight = composerWrapRect.right - parseFloat(composerWrapStyle.paddingRight);
    const gutters = {
      gutter,
      headerLeft: parseFloat(headerStyle.paddingLeft),
      headerRight: parseFloat(headerStyle.paddingRight),
      messagesLeft: parseFloat(messagesStyle.paddingLeft),
      messagesRight: parseFloat(messagesStyle.paddingRight),
      composerLeft: composerContentLeft - chatPanelRect.left,
      composerRight: chatPanelRect.right - composerContentRight,
      connectionLeft: parseFloat(connectionStyle.marginLeft),
      connectionRight: parseFloat(connectionStyle.marginRight),
      historyErrorLeft: parseFloat(historyErrorStyle.marginLeft),
      historyErrorRight: parseFloat(historyErrorStyle.marginRight),
    };
    const cancelWasHidden = cancel.hidden;
    cancel.hidden = false;
    const composerRect = rect(composer);
    const composerStyle = getComputedStyle(composer);
    const textareaRect = rect(textarea);
    const controlMetrics = (element: HTMLElement) => {
      const controlRect = rect(element);
      return {
        width: controlRect.width,
        height: controlRect.height,
        top: controlRect.top,
        bottom: controlRect.bottom,
        left: controlRect.left,
        right: controlRect.right,
      };
    };
    const controls = {
      attach: controlMetrics(attach),
      palette: controlMetrics(palette),
      cancel: controlMetrics(cancel),
      send: controlMetrics(send),
    };
    cancel.hidden = cancelWasHidden;
    const cards = [...document.querySelectorAll<HTMLElement>(".thinking-text, .compaction-summary, .tool-args, .tool-output pre")];
    return {
      gutters,
      overflowX: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
      documentScroll: document.scrollingElement?.scrollHeight ?? 0,
      innerHeight: window.innerHeight,
      bodyOverflow: getComputedStyle(document.body).overflow,
      messagesScrollable: messages.scrollHeight > messages.clientHeight + 10,
      messagesOverflowY: getComputedStyle(messages).overflowY,
      messagesOverflowX: messages.scrollWidth - messages.clientWidth,
      historyGap: Math.abs(rect(history).bottom - rect(composerWrap).top),
      messagesGap: Math.abs(rect(messages).bottom - rect(history).bottom),
      composerBottomGap: window.innerHeight - composerRect.bottom,
      composerContent: {
        left: composerRect.left + parseFloat(composerStyle.borderLeftWidth) + parseFloat(composerStyle.paddingLeft),
        right: composerRect.right - parseFloat(composerStyle.borderRightWidth) - parseFloat(composerStyle.paddingRight),
      },
      textarea: {
        width: textareaRect.width,
        top: textareaRect.top,
        bottom: textareaRect.bottom,
        left: textareaRect.left,
        right: textareaRect.right,
      },
      attach: controls.attach,
      palette: controls.palette,
      cancel: controls.cancel,
      send: controls.send,
      cards: cards.map((element) => ({
        className: element.className,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        overflowY: getComputedStyle(element).overflowY,
      })),
    };
  });

  expect(metrics.overflowX).toBeLessThanOrEqual(1);
  expect(metrics.gutters.gutter).toBeGreaterThan(0);
  for (const value of [
    metrics.gutters.headerLeft,
    metrics.gutters.headerRight,
    metrics.gutters.messagesLeft,
    metrics.gutters.messagesRight,
    metrics.gutters.composerLeft,
    metrics.gutters.composerRight,
    metrics.gutters.connectionLeft,
    metrics.gutters.connectionRight,
    metrics.gutters.historyErrorLeft,
    metrics.gutters.historyErrorRight,
  ]) {
    expect(Math.abs(value - metrics.gutters.gutter)).toBeLessThanOrEqual(1);
  }
  expect(metrics.documentScroll).toBeLessThanOrEqual(metrics.innerHeight + 1);
  expect(metrics.bodyOverflow).toBe("hidden");
  expect(metrics.messagesScrollable).toBe(true);
  expect(metrics.messagesOverflowY).toBe("auto");
  expect(metrics.messagesOverflowX).toBeLessThanOrEqual(1);
  expect(metrics.historyGap).toBeLessThanOrEqual(1);
  expect(metrics.messagesGap).toBeLessThanOrEqual(1);
  expect(metrics.composerBottomGap).toBeGreaterThanOrEqual(11);
  expect(metrics.composerBottomGap).toBeLessThanOrEqual(13);
  for (const control of [metrics.attach, metrics.palette, metrics.cancel, metrics.send]) {
    expect(control.width).toBeGreaterThanOrEqual(43.5);
    expect(control.width).toBeLessThanOrEqual(44.5);
    expect(control.height).toBeGreaterThanOrEqual(43.5);
    expect(control.height).toBeLessThanOrEqual(44.5);
  }
  for (const control of [metrics.palette, metrics.cancel, metrics.send]) {
    expect(Math.abs(control.top - metrics.attach.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(control.bottom - metrics.attach.bottom)).toBeLessThanOrEqual(1);
  }
  expect(metrics.textarea.bottom).toBeLessThanOrEqual(metrics.attach.top);
  expect(Math.abs(metrics.textarea.left - metrics.composerContent.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.textarea.right - metrics.composerContent.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.textarea.width - (metrics.composerContent.right - metrics.composerContent.left))).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.attach.left - metrics.composerContent.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.send.right - metrics.composerContent.right)).toBeLessThanOrEqual(1);
  expect(metrics.attach.left).toBeLessThan(metrics.palette.left);
  expect(metrics.palette.right).toBeLessThan(metrics.cancel.left);
  expect(metrics.cancel.left).toBeLessThan(metrics.send.left);
  expect(metrics.cards).toHaveLength(4);
  for (const card of metrics.cards) {
    expect(card.overflowY).not.toBe("auto");
    expect(card.overflowY).not.toBe("scroll");
    expect(card.scrollHeight).toBeLessThanOrEqual(card.clientHeight + 1);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
  }
});

test("landscape horizontal safe-area insets widen shared gutters and keep chat columns aligned", async ({ page, app }) => {
  await signIn(page, app);
  for (const viewport of [{ width: 844, height: 390 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const metrics = await page.evaluate(() => {
      document.documentElement.style.setProperty("--safe-left", "44px");
      document.documentElement.style.setProperty("--safe-right", "6px");
      const rect = (element: HTMLElement) => element.getBoundingClientRect();
      const probe = document.createElement("div");
      const measure = (value: string) => {
        probe.style.width = value;
        document.body.append(probe);
        const width = rect(probe).width;
        probe.remove();
        return width;
      };
      const chatPanel = document.querySelector<HTMLElement>("#chat-panel");
      const messages = document.querySelector<HTMLElement>("#messages");
      const composer = document.querySelector<HTMLElement>(".composer");
      if (!chatPanel || !messages || !composer) throw new Error("missing settled chat columns");
      const paddingSelectors = [
        ".chat-header",
        ".chat-panel-tabs",
        ".messages",
        ".artifacts-panel-header",
        ".artifacts-list",
        ".artifact-preview",
        ".tasks-list-panel",
        ".task-detail-panel",
      ];
      const marginSelectors = [".history-error", ".connection-error", ".artifacts-status", ".artifacts-error"];
      const paddings = paddingSelectors.map((selector) => {
        const element = document.querySelector<HTMLElement>(selector);
        if (!element) throw new Error(`missing ${selector}`);
        const style = getComputedStyle(element);
        return {
          selector,
          left: parseFloat(style.paddingLeft),
          right: parseFloat(style.paddingRight),
        };
      });
      const margins = marginSelectors.map((selector) => {
        const element = document.querySelector<HTMLElement>(selector);
        if (!element) throw new Error(`missing ${selector}`);
        const style = getComputedStyle(element);
        return {
          selector,
          left: parseFloat(style.marginLeft),
          right: parseFloat(style.marginRight),
        };
      });
      const messagesRect = rect(messages);
      const messagesStyle = getComputedStyle(messages);
      const composerRect = rect(composer);
      return {
        gutter: measure("var(--chat-gutter)"),
        gutterLeft: measure("var(--chat-gutter-left)"),
        gutterRight: measure("var(--chat-gutter-right)"),
        paddings,
        margins,
        content: {
          messagesLeft: messagesRect.left + parseFloat(messagesStyle.paddingLeft),
          messagesRight: messagesRect.right - parseFloat(messagesStyle.paddingRight),
          composerLeft: composerRect.left,
          composerRight: composerRect.right,
        },
        overflowX: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
      };
    });
    expect(metrics.gutter).toBeGreaterThan(0);
    expect(metrics.gutterLeft).toBeGreaterThanOrEqual(43.5);
    expect(metrics.gutterLeft).toBeLessThanOrEqual(44.5);
    expect(Math.abs(metrics.gutterRight - metrics.gutter)).toBeLessThanOrEqual(1);
    for (const entry of metrics.paddings) {
      expect(Math.abs(entry.left - metrics.gutterLeft), `${entry.selector} left`).toBeLessThanOrEqual(1);
      expect(Math.abs(entry.right - metrics.gutterRight), `${entry.selector} right`).toBeLessThanOrEqual(1);
    }
    for (const entry of metrics.margins) {
      expect(Math.abs(entry.left - metrics.gutterLeft), `${entry.selector} left`).toBeLessThanOrEqual(1);
      expect(Math.abs(entry.right - metrics.gutterRight), `${entry.selector} right`).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(metrics.content.composerLeft - metrics.content.messagesLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(metrics.content.composerRight - metrics.content.messagesRight)).toBeLessThanOrEqual(1);
    expect(metrics.overflowX).toBeLessThanOrEqual(1);
  }
});

test("desktop 1280x720 keeps sidebar in flow, single messages scroll, shared gutter composer inset, and square controls in a two-row composer", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const chat = await seedResponsiveHistory(app);
  await signIn(page, app);
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toBeVisible();
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Responsive history");
  await expect(page.locator(".thinking-panel")).toHaveCount(1);
  await page.locator(".thinking-panel summary").click();
  await page.locator(".history-compaction summary").click();
  await page.locator(".tool-card > summary").click();

  const metrics = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>("#sidebar");
    const chatPanel = document.querySelector<HTMLElement>("#chat-panel");
    const header = document.querySelector<HTMLElement>(".chat-header");
    const messages = document.querySelector<HTMLElement>("#messages");
    const history = document.querySelector<HTMLElement>(".history-region");
    const composerWrap = document.querySelector<HTMLElement>(".composer-wrap");
    const composer = document.querySelector<HTMLElement>(".composer");
    const attach = document.querySelector<HTMLElement>(".attach-button");
    const palette = document.querySelector<HTMLElement>("#command-palette-open");
    const send = document.querySelector<HTMLElement>("#send-prompt");
    const cancel = document.querySelector<HTMLElement>("#cancel-run");
    const textarea = document.querySelector<HTMLElement>("#prompt-input");
    const toggle = document.querySelector<HTMLElement>("#sidebar-toggle");
    const backdrop = document.querySelector<HTMLElement>("#sidebar-backdrop");
    const notificationNav = document.querySelector<HTMLElement>(".notification-nav");
    const operationsNav = document.querySelector<HTMLElement>(".operations-nav");
    const badge = document.querySelector<HTMLElement>("#notification-badge");
    if (!sidebar || !chatPanel || !header || !messages || !history || !composerWrap || !composer
      || !attach || !palette || !send || !cancel || !textarea || !toggle || !backdrop
      || !notificationNav || !operationsNav || !badge) {
      throw new Error("missing desktop chat elements");
    }
    badge.hidden = false;
    badge.textContent = "3";
    const rect = (element: HTMLElement) => element.getBoundingClientRect();
    const cancelWasHidden = cancel.hidden;
    cancel.hidden = false;
    const composerRect = rect(composer);
    const composerStyle = getComputedStyle(composer);
    const textareaRect = rect(textarea);
    const controlMetrics = (element: HTMLElement) => {
      const controlRect = rect(element);
      return {
        width: controlRect.width,
        height: controlRect.height,
        top: controlRect.top,
        bottom: controlRect.bottom,
        left: controlRect.left,
        right: controlRect.right,
      };
    };
    const controls = {
      attach: controlMetrics(attach),
      palette: controlMetrics(palette),
      cancel: controlMetrics(cancel),
      send: controlMetrics(send),
    };
    cancel.hidden = cancelWasHidden;
    const cards = [...document.querySelectorAll<HTMLElement>(".thinking-text, .compaction-summary, .tool-args, .tool-output pre")];
    const messagesStyle = getComputedStyle(messages);
    const headerStyle = getComputedStyle(header);
    const gutterProbe = document.createElement("div");
    gutterProbe.style.width = "var(--chat-gutter)";
    document.body.append(gutterProbe);
    const gutter = rect(gutterProbe).width;
    gutterProbe.remove();
    const gutters = {
      gutter,
      headerLeft: parseFloat(headerStyle.paddingLeft),
      headerRight: parseFloat(headerStyle.paddingRight),
      messagesLeft: parseFloat(messagesStyle.paddingLeft),
      messagesRight: parseFloat(messagesStyle.paddingRight),
    };
    const messagesRect = rect(messages);
    const contentLeft = messagesRect.left + parseFloat(messagesStyle.paddingLeft);
    const contentRight = messagesRect.right - parseFloat(messagesStyle.paddingRight);
    const activityCards = [".thinking-panel", ".history-compaction", ".tool-card"].map((selector) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`missing ${selector}`);
      const cardRect = rect(element);
      return {
        selector,
        leftGap: cardRect.left - contentLeft,
        rightGap: contentRight - cardRect.right,
        width: cardRect.width,
      };
    });
    return {
      gutters,
      overflowX: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
      documentScroll: document.scrollingElement?.scrollHeight ?? 0,
      innerHeight: window.innerHeight,
      activityCards,
      sidebar: {
        inert: sidebar.inert,
        ariaHidden: sidebar.hasAttribute("aria-hidden"),
        position: getComputedStyle(sidebar).position,
        width: rect(sidebar).width,
        right: rect(sidebar).right,
      },
      chatPanelLeft: rect(chatPanel).left,
      chatPanelInert: chatPanel.inert,
      toggleDisplay: getComputedStyle(toggle).display,
      backdropHidden: backdrop.hidden,
      messagesScrollable: messages.scrollHeight > messages.clientHeight + 10,
      messagesOverflowY: getComputedStyle(messages).overflowY,
      historyGap: Math.abs(rect(history).bottom - rect(composerWrap).top),
      messagesGap: Math.abs(rect(messages).bottom - rect(history).bottom),
      composerBottomGap: window.innerHeight - composerRect.bottom,
      composerContent: {
        left: composerRect.left + parseFloat(composerStyle.borderLeftWidth) + parseFloat(composerStyle.paddingLeft),
        right: composerRect.right - parseFloat(composerStyle.borderRightWidth) - parseFloat(composerStyle.paddingRight),
      },
      textarea: {
        width: textareaRect.width,
        top: textareaRect.top,
        bottom: textareaRect.bottom,
        left: textareaRect.left,
        right: textareaRect.right,
      },
      attach: controls.attach,
      palette: controls.palette,
      cancel: controls.cancel,
      send: controls.send,
      nav: {
        notificationDisplay: getComputedStyle(notificationNav).display,
        operationsDisplay: getComputedStyle(operationsNav).display,
        badgeRightGap: rect(notificationNav).right - rect(badge).right,
      },
      cards: cards.map((element) => ({
        className: element.className,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        overflowY: getComputedStyle(element).overflowY,
      })),
    };
  });

  expect(metrics.overflowX).toBeLessThanOrEqual(1);
  expect(metrics.gutters.gutter).toBeGreaterThan(0);
  for (const value of [
    metrics.gutters.headerLeft,
    metrics.gutters.headerRight,
    metrics.gutters.messagesLeft,
    metrics.gutters.messagesRight,
  ]) {
    expect(Math.abs(value - metrics.gutters.gutter)).toBeLessThanOrEqual(1);
  }
  expect(metrics.documentScroll).toBeLessThanOrEqual(metrics.innerHeight + 1);
  for (const card of metrics.activityCards) {
    expect(Math.abs(card.leftGap - card.rightGap), `${card.selector} must center within 1px`).toBeLessThanOrEqual(1);
    expect(card.width).toBeLessThanOrEqual(821);
  }
  expect(metrics.nav.notificationDisplay).toBe("flex");
  expect(metrics.nav.operationsDisplay).toBe("flex");
  expect(metrics.nav.badgeRightGap).toBeGreaterThanOrEqual(6);
  expect(metrics.nav.badgeRightGap).toBeLessThanOrEqual(10);
  expect(metrics.sidebar).toEqual({
    inert: false,
    ariaHidden: false,
    position: "static",
    width: 286,
    right: 286,
  });
  expect(metrics.chatPanelLeft).toBeCloseTo(286, 1);
  expect(metrics.chatPanelInert).toBe(false);
  expect(metrics.toggleDisplay).toBe("none");
  expect(metrics.backdropHidden).toBe(true);
  expect(metrics.messagesScrollable).toBe(true);
  expect(metrics.messagesOverflowY).toBe("auto");
  expect(metrics.historyGap).toBeLessThanOrEqual(1);
  expect(metrics.messagesGap).toBeLessThanOrEqual(1);
  expect(metrics.composerBottomGap).toBeGreaterThanOrEqual(15);
  expect(metrics.composerBottomGap).toBeLessThanOrEqual(17);
  for (const control of [metrics.attach, metrics.palette, metrics.cancel, metrics.send]) {
    expect(control.width).toBeGreaterThanOrEqual(35.5);
    expect(control.width).toBeLessThanOrEqual(36.5);
    expect(control.height).toBeGreaterThanOrEqual(35.5);
    expect(control.height).toBeLessThanOrEqual(36.5);
  }
  for (const control of [metrics.palette, metrics.cancel, metrics.send]) {
    expect(Math.abs(control.top - metrics.attach.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(control.bottom - metrics.attach.bottom)).toBeLessThanOrEqual(1);
  }
  expect(metrics.textarea.bottom).toBeLessThanOrEqual(metrics.attach.top);
  expect(Math.abs(metrics.textarea.left - metrics.composerContent.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.textarea.right - metrics.composerContent.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.textarea.width - (metrics.composerContent.right - metrics.composerContent.left))).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.attach.left - metrics.composerContent.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.send.right - metrics.composerContent.right)).toBeLessThanOrEqual(1);
  expect(metrics.attach.left).toBeLessThan(metrics.palette.left);
  expect(metrics.palette.right).toBeLessThan(metrics.cancel.left);
  expect(metrics.cancel.left).toBeLessThan(metrics.send.left);
  expect(metrics.cards).toHaveLength(4);
  for (const card of metrics.cards) {
    expect(card.overflowY).not.toBe("auto");
    expect(card.overflowY).not.toBe("scroll");
    expect(card.scrollHeight).toBeLessThanOrEqual(card.clientHeight + 1);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
  }
});

test("tablet 768x1024 uses the sidebar in flow and closes an open mobile drawer cleanly", async ({ page, app }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  const seeds = await app.seedChats(["Tablet Alpha"]);
  const first = seeds[0];
  if (first === undefined) throw new Error("Seed chat missing");
  await signIn(page, app);

  const sidebar = page.locator("#sidebar");
  const toggle = page.locator("#sidebar-toggle");
  const backdrop = page.locator("#sidebar-backdrop");
  const chatPanel = page.locator("#chat-panel");

  await expect(toggle).toBeHidden();
  await expect(backdrop).toBeHidden();
  await expect(sidebar).toBeVisible();
  const row = page.locator(`#session-list .session-row[data-session-id="${first.id}"]`);
  await expect(row).toBeVisible();
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Tablet Alpha");
  await expectNoHorizontalOverflow(page);

  const tabletMetrics = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>("#sidebar");
    const chatPanel = document.querySelector<HTMLElement>("#chat-panel");
    const messages = document.querySelector<HTMLElement>("#messages");
    const composerWrap = document.querySelector<HTMLElement>(".composer-wrap");
    const toggle = document.querySelector<HTMLElement>("#sidebar-toggle");
    if (!sidebar || !chatPanel || !messages || !composerWrap || !toggle) {
      throw new Error("missing tablet chat elements");
    }
    const rect = (element: HTMLElement) => element.getBoundingClientRect();
    return {
      sidebar: {
        inert: sidebar.inert,
        ariaHidden: sidebar.hasAttribute("aria-hidden"),
        position: getComputedStyle(sidebar).position,
        left: rect(sidebar).left,
        right: rect(sidebar).right,
        width: rect(sidebar).width,
      },
      chatPanelLeft: rect(chatPanel).left,
      chatPanelInert: chatPanel.inert,
      toggleDisplay: getComputedStyle(toggle).display,
      composerLeft: rect(composerWrap).left,
      composerRight: rect(composerWrap).right,
      messagesOverflowX: messages.scrollWidth - messages.clientWidth,
      viewport: window.innerWidth,
    };
  });
  expect(tabletMetrics.sidebar).toEqual({
    inert: false,
    ariaHidden: false,
    position: "static",
    left: 0,
    right: 286,
    width: 286,
  });
  expect(tabletMetrics.chatPanelLeft).toBeCloseTo(286, 1);
  expect(tabletMetrics.chatPanelInert).toBe(false);
  expect(tabletMetrics.toggleDisplay).toBe("none");
  expect(tabletMetrics.composerLeft).toBeGreaterThanOrEqual(tabletMetrics.chatPanelLeft);
  expect(tabletMetrics.composerRight).toBeLessThanOrEqual(tabletMetrics.viewport + 0.5);
  expect(tabletMetrics.messagesOverflowX).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 767, height: 1024 });
  await expect(toggle).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(sidebar).toHaveAttribute("inert", "");
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await expect(sidebar).toBeVisible();
  await expect(page.locator("#sidebar-close")).toBeFocused();

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(toggle).toBeHidden();
  await expect(backdrop).toBeHidden();
  await expect(sidebar).toBeVisible();
  const boundaryState = await sidebar.evaluate((element) => ({
    dataOpen: (element as HTMLElement).dataset.open ?? null,
    inert: (element as HTMLElement).inert,
    ariaHidden: element.hasAttribute("aria-hidden"),
    position: getComputedStyle(element).position,
    width: element.getBoundingClientRect().width,
  }));
  expect(boundaryState).toEqual({
    dataOpen: null,
    inert: false,
    ariaHidden: false,
    position: "static",
    width: 286,
  });
  expect(await chatPanel.evaluate((element) => (element as HTMLElement).inert)).toBe(false);
  await expectNoHorizontalOverflow(page);
  await expectVisibleFocus(page, ["#prompt-input", ".session-item"]);
});

test("long unbroken attachment filenames stay within the mobile composer without horizontal overflow", async ({ page, app }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await signIn(page, app);
  const fileName = "long-attachment-".repeat(10) + "x".repeat(160) + ".txt";
  await page.locator("#file-input").setInputFiles({
    name: fileName,
    mimeType: "text/plain",
    buffer: Buffer.from("long attachment"),
  });
  const chip = page.locator("#attachments .attachment-chip").first();
  await expect(chip).toBeVisible();
  await expect(chip).toContainText(fileName);
  await expectNoHorizontalOverflow(page);

  const metrics = await page.evaluate(() => {
    const attachments = document.querySelector<HTMLElement>("#attachments");
    const chip = document.querySelector<HTMLElement>("#attachments .attachment-chip");
    const name = document.querySelector<HTMLElement>("#attachments .attachment-name");
    const composerWrap = document.querySelector<HTMLElement>(".composer-wrap");
    const remove = document.querySelector<HTMLElement>("#attachments .attachment-remove");
    if (!attachments || !chip || !name || !composerWrap || !remove) {
      throw new Error("missing long attachment elements");
    }
    const rect = (element: HTMLElement) => element.getBoundingClientRect();
    const chipRect = rect(chip);
    const wrapRect = rect(composerWrap);
    return {
      chipLeft: chipRect.left,
      chipRight: chipRect.right,
      chipWidth: chipRect.width,
      wrapLeft: wrapRect.left,
      wrapRight: wrapRect.right,
      wrapWidth: wrapRect.width,
      nameClientWidth: name.clientWidth,
      nameScrollWidth: name.scrollWidth,
      nameTextOverflow: getComputedStyle(name).textOverflow,
      removeRight: rect(remove).right,
      removeWidth: rect(remove).width,
      viewport: window.innerWidth,
    };
  });
  expect(metrics.wrapRight).toBeLessThanOrEqual(metrics.viewport + 0.5);
  expect(metrics.chipLeft).toBeGreaterThanOrEqual(metrics.wrapLeft - 0.5);
  expect(metrics.chipRight).toBeLessThanOrEqual(metrics.wrapRight + 0.5);
  expect(metrics.chipWidth).toBeLessThanOrEqual(metrics.wrapWidth + 0.5);
  expect(metrics.removeRight).toBeLessThanOrEqual(metrics.chipRight + 0.5);
  expect(metrics.removeWidth).toBeGreaterThanOrEqual(43.5);
  expect(metrics.nameScrollWidth).toBeGreaterThan(metrics.nameClientWidth);
  expect(metrics.nameTextOverflow).toBe("ellipsis");

  await chip.locator(".attachment-remove").click();
  await expect(page.locator("#attachments .attachment-chip")).toHaveCount(0);
});

test("multiple attachment chips wrap within the mobile composer with 44px targets", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, app);
  await page.locator("#file-input").setInputFiles([
    { name: "mobile-one.txt", mimeType: "text/plain", buffer: Buffer.from("one") },
    { name: "mobile-two.txt", mimeType: "text/plain", buffer: Buffer.from("two") },
    { name: "mobile-three.txt", mimeType: "text/plain", buffer: Buffer.from("three") },
    { name: "mobile-four.txt", mimeType: "text/plain", buffer: Buffer.from("four") },
  ]);
  const chips = page.locator("#attachments .attachment-chip");
  await expect(chips).toHaveCount(4);
  await expectNoHorizontalOverflow(page);

  const metrics = await page.evaluate(() => {
    const attachments = document.querySelector<HTMLElement>("#attachments");
    const composerWrap = document.querySelector<HTMLElement>(".composer-wrap");
    if (!attachments || !composerWrap) throw new Error("missing attachment layout");
    const chipNodes = Array.from(attachments.querySelectorAll<HTMLElement>(".attachment-chip"));
    const wrap = composerWrap.getBoundingClientRect();
    return {
      flexWrap: getComputedStyle(attachments).flexWrap,
      wrapLeft: wrap.left,
      wrapRight: wrap.right,
      rows: new Set(chipNodes.map((chip) => Math.round(chip.getBoundingClientRect().top))).size,
      chips: chipNodes.map((chip) => {
        const chipRect = chip.getBoundingClientRect();
        const removeRect = chip.querySelector<HTMLElement>(".attachment-remove")?.getBoundingClientRect();
        if (!removeRect) throw new Error("missing remove control");
        return {
          left: chipRect.left,
          right: chipRect.right,
          height: chipRect.height,
          removeWidth: removeRect.width,
          removeHeight: removeRect.height,
          removeRight: removeRect.right,
        };
      }),
    };
  });
  expect(metrics.flexWrap).toBe("wrap");
  expect(metrics.rows).toBeGreaterThan(1);
  for (const chip of metrics.chips) {
    expect(chip.left).toBeGreaterThanOrEqual(metrics.wrapLeft - 0.5);
    expect(chip.right).toBeLessThanOrEqual(metrics.wrapRight + 0.5);
    expect(chip.height).toBeGreaterThanOrEqual(43.5);
    expect(chip.removeWidth).toBeGreaterThanOrEqual(43.5);
    expect(chip.removeHeight).toBeGreaterThanOrEqual(43.5);
    expect(chip.removeRight).toBeLessThanOrEqual(chip.right + 0.5);
  }

  await chips.nth(0).locator(".attachment-remove").click();
  await expect(chips).toHaveCount(3);
  await expectNoHorizontalOverflow(page);
});

test("login locale controls share height and stay within 320px and 390px viewports", async ({ page, app }) => {
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 640 });
    await page.goto(`${app.webUrl}/login`);
    await expect(page.locator("#locale-login")).toBeVisible();
    await expect(page.locator("#token")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const metrics = await page.evaluate(() => {
      const select = document.querySelector<HTMLElement>("#locale-login");
      const button = document.querySelector<HTMLElement>(".locale-controls button");
      const card = document.querySelector<HTMLElement>(".login-card");
      if (!select || !button || !card) throw new Error("missing login controls");
      const selectRect = select.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      return {
        select: { width: selectRect.width, height: selectRect.height, right: selectRect.right },
        button: { width: buttonRect.width, height: buttonRect.height, right: buttonRect.right },
        cardLeft: cardRect.left,
        cardRight: cardRect.right,
        viewport: window.innerWidth,
      };
    });
    expect(Math.abs(metrics.select.height - metrics.button.height)).toBeLessThanOrEqual(1);
    expect(metrics.select.height).toBeGreaterThanOrEqual(43.5);
    expect(metrics.button.height).toBeGreaterThanOrEqual(43.5);
    expect(metrics.select.right).toBeLessThanOrEqual(metrics.viewport + 0.5);
    expect(metrics.button.right).toBeLessThanOrEqual(metrics.viewport + 0.5);
    expect(metrics.cardLeft).toBeGreaterThanOrEqual(0);
    expect(metrics.cardRight).toBeLessThanOrEqual(metrics.viewport + 0.5);
  }
});

test("notifications and operations avoid horizontal document overflow and keep controls responsive across viewports", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, app);
  seedResponsiveNotifications(app.home);
  await page.route("**/api/operations/doctor*", async (route) => {
    const checks = Array.from({ length: 6 }, (_, index) => ({
      name: `check-${index}-${"name".repeat(30)}`,
      required: index < 2,
      ok: index % 2 === 0,
      detail: `Doctor detail ${index} ${"detail".repeat(80)}`,
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        checks,
        ok: true,
        checkedAt: "2026-12-14T12:00:00.000Z",
        cached: false,
      }),
    });
  });

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });

    await page.goto(`${app.webUrl}/notifications`);
    await expect(page.locator(".notification-card")).toHaveCount(4);
    await expectNoHorizontalOverflow(page);
    const notificationMetrics = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(".notifications-panel");
      const refresh = document.querySelector<HTMLElement>("#refresh-notifications");
      const select = document.querySelector<HTMLElement>("#level-filter");
      const firstCard = document.querySelector<HTMLElement>(".notification-card");
      const refLink = document.querySelector<HTMLElement>("a.notification-ref");
      if (!panel || !refresh || !select || !firstCard || !refLink) {
        throw new Error("missing notification layout elements");
      }
      const panelRect = panel.getBoundingClientRect();
      const cardRect = firstCard.getBoundingClientRect();
      return {
        panelLeft: panelRect.left,
        panelRight: panelRect.right,
        panelWidth: panelRect.width,
        cardLeft: cardRect.left,
        cardRight: cardRect.right,
        refreshWidth: refresh.getBoundingClientRect().width,
        selectWidth: select.getBoundingClientRect().width,
        refLinkHeight: refLink.getBoundingClientRect().height,
        viewport: window.innerWidth,
      };
    });
    expect(notificationMetrics.panelLeft).toBeGreaterThanOrEqual(0);
    expect(notificationMetrics.panelRight).toBeLessThanOrEqual(notificationMetrics.viewport + 0.5);
    expect(notificationMetrics.cardLeft).toBeGreaterThanOrEqual(notificationMetrics.panelLeft - 0.5);
    expect(notificationMetrics.cardRight).toBeLessThanOrEqual(notificationMetrics.panelRight + 0.5);
    if (width < 768) {
      expect(notificationMetrics.refreshWidth).toBeGreaterThanOrEqual(notificationMetrics.panelWidth - 2);
      expect(notificationMetrics.selectWidth).toBeGreaterThanOrEqual(notificationMetrics.panelWidth - 40);
      expect(notificationMetrics.refLinkHeight).toBeGreaterThanOrEqual(43.5);
    }

    await page.goto(`${app.webUrl}/operations`);
    await expect(page.locator("#doctor-checks tr")).toHaveCount(6);
    await expectNoHorizontalOverflow(page);
    const operationsMetrics = await page.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>(".operations-table-wrap");
      const table = document.querySelector<HTMLElement>(".operations-table");
      const section = document.querySelector<HTMLElement>(".operations-section");
      const dream = document.querySelector<HTMLElement>("#dream-run");
      if (!wrap || !table || !section || !dream) throw new Error("missing operations layout elements");
      const actions = document.querySelector<HTMLElement>(".operations-actions");
      const backupField = document.querySelector<HTMLElement>(".operations-field");
      const backupInput = document.querySelector<HTMLElement>("#backup-destination");
      const backupSubmit = document.querySelector<HTMLElement>("#backup-submit");
      if (!actions || !backupField || !backupInput || !backupSubmit) {
        throw new Error("missing operations actions wrapper");
      }
      const sectionRect = section.getBoundingClientRect();
      const backupFieldRect = backupField.getBoundingClientRect();
      const backupSubmitRect = backupSubmit.getBoundingClientRect();
      const sectionStyle = getComputedStyle(section);
      const sectionContentWidth = sectionRect.width
        - parseFloat(sectionStyle.borderLeftWidth)
        - parseFloat(sectionStyle.borderRightWidth)
        - parseFloat(sectionStyle.paddingLeft)
        - parseFloat(sectionStyle.paddingRight);
      return {
        wrapOverflowX: getComputedStyle(wrap).overflowX,
        wrapScrollWidth: wrap.scrollWidth,
        wrapClientWidth: wrap.clientWidth,
        tableMinWidth: parseFloat(getComputedStyle(table).minWidth),
        sectionLeft: sectionRect.left,
        sectionRight: sectionRect.right,
        sectionWidth: sectionRect.width,
        sectionContentWidth,
        actionsWidth: actions.getBoundingClientRect().width,
        dreamWidth: dream.getBoundingClientRect().width,
        backupFieldHeight: backupFieldRect.height,
        backupGap: backupSubmitRect.top - backupFieldRect.bottom,
        backupInputHeight: backupInput.getBoundingClientRect().height,
        viewport: window.innerWidth,
      };
    });
    expect(operationsMetrics.wrapOverflowX).toBe("auto");
    expect(operationsMetrics.sectionLeft).toBeGreaterThanOrEqual(0);
    expect(operationsMetrics.sectionRight).toBeLessThanOrEqual(operationsMetrics.viewport + 0.5);
    expect(operationsMetrics.tableMinWidth).toBeGreaterThanOrEqual(500);
    if (width < 768) {
      expect(operationsMetrics.wrapScrollWidth).toBeGreaterThan(operationsMetrics.wrapClientWidth + 10);
      expect(operationsMetrics.actionsWidth).toBeGreaterThanOrEqual(operationsMetrics.sectionContentWidth - 2);
      expect(operationsMetrics.dreamWidth).toBeGreaterThanOrEqual(operationsMetrics.sectionContentWidth - 2);
      expect(operationsMetrics.dreamWidth).toBeGreaterThanOrEqual(operationsMetrics.actionsWidth - 2);
      expect(operationsMetrics.backupFieldHeight).toBeLessThanOrEqual(160);
      expect(operationsMetrics.backupGap).toBeGreaterThanOrEqual(9);
      expect(operationsMetrics.backupGap).toBeLessThanOrEqual(12);
      expect(operationsMetrics.backupInputHeight).toBeGreaterThanOrEqual(43.5);
    } else {
      expect(operationsMetrics.wrapScrollWidth).toBeLessThanOrEqual(operationsMetrics.wrapClientWidth + 1);
    }
  }
});
