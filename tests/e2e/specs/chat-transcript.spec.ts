import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";
import type { Stack } from "../support/stack.js";
import {
  STRUCTURED_TRANSCRIPT_FINAL_TEXT,
  structuredTranscriptScript,
} from "../support/scenarios.js";

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

function memoryHistoryRecords(home: string): Array<Record<string, unknown>> {
  const file = join(home, "memory", "history.jsonl");
  const raw = readFileSync(file, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function seedAssistantChat(app: Stack, title: string, assistantText: string): Promise<string> {
  const chat = await app.createChat(title);
  const directory = join(app.home, "sessions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const records = [
    {
      type: "session",
      version: 3,
      id: chat.id,
      timestamp: "2026-12-14T12:00:00.000Z",
      cwd: "/home/user",
    },
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-14T12:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Show the content" }] },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-14T12:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: assistantText }],
      },
    },
  ];
  writeFileSync(
    join(directory, `${chat.id}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
  return chat.id;
}

async function seedTableChat(app: Stack): Promise<string> {
  return seedAssistantChat(app, "Table chat", STRUCTURED_TRANSCRIPT_FINAL_TEXT);
}

async function expectTranscriptContent(page: Page, options: { live: boolean }): Promise<void> {
  await expect(page.locator("#messages .message-tool")).toHaveCount(0);
  const messageText = await page.locator("#messages").innerText();
  expect(messageText).not.toContain("[tool:");
  expect(messageText).not.toContain("HERRAMIENTA");
  await expect(page.locator(".thinking-panel")).toHaveCount(1);
  await expect(page.locator(".thinking-panel .thinking-text")).toHaveText("Analyzing the request");

  const cards = page.locator(".tool-card");
  await expect(cards).toHaveCount(2);
  const done = cards.nth(0);
  await expect(done).toHaveAttribute("data-status", "done");
  await expect(done.locator(".tool-header strong")).toHaveText("read");
  await expect(done.locator(".tool-status")).toContainText("Done");
  if (options.live) await expect(done.locator(".tool-status")).toContainText("1.2s");
  await expect(done.locator(".tool-args")).toHaveText("{\n  \"path\": \"README.md\"\n}");
  await expect(done.locator(".tool-output pre")).toHaveText("README content");

  const failed = cards.nth(1);
  await expect(failed).toHaveAttribute("data-status", "error");
  await expect(failed.locator(".tool-header strong")).toHaveText("bash");
  await expect(failed.locator(".tool-status")).toContainText("Failed");
  if (options.live) await expect(failed.locator(".tool-status")).toContainText("0.7s");
  await expect(failed.locator(".tool-args")).toHaveText("{\n  \"command\": \"false\"\n}");
  await expect(failed.locator(".tool-output pre")).toHaveText("permission denied");

  await expect(page.locator(".message-assistant")).toHaveCount(1);
  await expect(page.locator(".message-user")).toHaveCount(1);
  const table = page.locator(".message-assistant .message-text table");
  await expect(table).toHaveCount(1);
  await expect(table.locator("th")).toHaveCount(5);
  await expect(table.locator("th").nth(4)).toHaveText("Column E");
  await expect(table.locator("td").nth(2)).toHaveText("gamma_code");
  await expect(table.locator("td").nth(9)).toHaveText("five");
  await expect(page.locator(".table-wrap")).toHaveCount(1);
  await expect(page.locator(".message-assistant .message-text").last()).toContainText("Done after tools.");
}

test("desktop live transcript renders clean thinking, tool cards, Markdown table, and reload parity", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, app);
  const prompt = "Run the structured transcript";
  app.setChatScenario(structuredTranscriptScript(prompt));
  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#messages .message-assistant .message-text").last()).toContainText("Done after tools.");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator(".message-error")).toHaveText("Something went wrong. Try again.");
  await expectTranscriptContent(page, { live: true });

  let records: Array<Record<string, unknown>> = [];
  await expect.poll(() => {
    try {
      records = memoryHistoryRecords(app.home);
      return records.length;
    } catch {
      return 0;
    }
  }).toBe(2);
  expect(records.map((record) => record.role)).toEqual(["user", "assistant"]);
  expect(records[0]?.text).toBe(prompt);
  expect(records[1]?.text).toBe(STRUCTURED_TRANSCRIPT_FINAL_TEXT);
  expect(JSON.stringify(records)).not.toContain("[tool:");

  await page.reload();
  await expect(page.locator("#messages .message-assistant .message-text").last()).toContainText("Done after tools.");
  await expect(page.locator(".message-error")).toHaveCount(0);
  await expectTranscriptContent(page, { live: false });
  expect(memoryHistoryRecords(app.home).map((record) => record.role)).toEqual(["user", "assistant"]);
});

test("Markdown tables keep the document within 320/390/768/1280 viewports and scroll inside the wrapper on mobile", async ({ page, app }) => {
  const chatId = await seedTableChat(app);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, app);
  const row = page.locator(`#session-list .session-row[data-session-id="${chatId}"]`);
  await expect(row).toHaveCount(1);
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Table chat");
  await expect(page.locator(".table-wrap table")).toHaveCount(1);

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
    await expectNoHorizontalOverflow(page);
    const metrics = await page.locator(".table-wrap").evaluate((wrap) => {
      const table = wrap.querySelector("table");
      const th = wrap.querySelector("th");
      const td = wrap.querySelector("td");
      if (!table || !th || !td) throw new Error("missing table markup");
      const wrapStyle = getComputedStyle(wrap);
      const thStyle = getComputedStyle(th);
      const tdStyle = getComputedStyle(td);
      return {
        overflowX: wrapStyle.overflowX,
        scrollWidth: wrap.scrollWidth,
        clientWidth: wrap.clientWidth,
        headers: wrap.querySelectorAll("th").length,
        thMinWidth: parseFloat(thStyle.minWidth),
        tdMinWidth: parseFloat(tdStyle.minWidth),
        tdMaxWidth: parseFloat(tdStyle.maxWidth),
        paddingTop: parseFloat(tdStyle.paddingTop),
        paddingLeft: parseFloat(tdStyle.paddingLeft),
        borderStyle: tdStyle.borderTopStyle,
        textAlign: tdStyle.textAlign,
        verticalAlign: tdStyle.verticalAlign,
        overflowWrap: tdStyle.overflowWrap,
        wordBreak: tdStyle.wordBreak,
        hyphens: tdStyle.hyphens,
      };
    });
    expect(metrics.overflowX).toBe("auto");
    expect(metrics.headers).toBe(5);
    expect(metrics.thMinWidth).toBeGreaterThanOrEqual(127.5);
    expect(metrics.tdMinWidth).toBeGreaterThanOrEqual(127.5);
    expect(metrics.tdMaxWidth).toBeLessThanOrEqual(288.5);
    expect(metrics.paddingTop).toBeCloseTo(6.4, 1);
    expect(metrics.paddingLeft).toBeCloseTo(8.8, 1);
    expect(metrics.borderStyle).toBe("solid");
    expect(metrics.textAlign).toBe("left");
    expect(metrics.verticalAlign).toBe("top");
    expect(metrics.overflowWrap).toBe("break-word");
    expect(metrics.wordBreak).toBe("normal");
    expect(metrics.hyphens).toBe("none");
    if (width < 768) {
      expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth + 10);
    }
  }
});

test("Markdown code blocks copy raw code text with transient Copied feedback and no narrow overflow", async ({ page, context, app }) => {
  const rawCode = ["const answer = 42;", "console.log(\"the answer is\", answer);"].join("\n");
  const markdown = ["```typescript", rawCode, "```"].join("\n");
  const chatId = await seedAssistantChat(app, "Code chat", markdown);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(app.webUrl).origin });
  await signIn(page, app);
  const row = page.locator(`#session-list .session-row[data-session-id="${chatId}"]`);
  await expect(row).toHaveCount(1);
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Code chat");

  const block = page.locator(".message-assistant .code-block");
  await expect(block).toHaveCount(1);
  await expect(block.locator(".code-lang")).toHaveText("typescript");
  await expect(block.locator("pre")).toHaveText(rawCode);
  const copy = block.locator("button.code-copy");
  await expect(copy).toHaveAttribute("type", "button");
  await expect(copy).toHaveText("Copy");
  await expect(copy).toHaveAttribute("aria-label", "Copy");

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
    await expectNoHorizontalOverflow(page);
    const withinViewport = await copy.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
    });
    expect(withinViewport).toBe(true);
  }

  await copy.focus();
  await expect(copy).toBeFocused();
  await copy.click();
  await expect(copy).toHaveText("Copied");
  await expect(copy).toHaveAttribute("aria-label", "Copied");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(rawCode);
  await expect(copy).toHaveText("Copy");
  await expect(copy).toHaveAttribute("aria-label", "Copy");
});

test("desktop Enter sends while Shift+Enter inserts a newline", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, app);
  const prompt = "Desktop Enter send";
  app.setChatScenario(structuredTranscriptScript(prompt));
  const input = page.locator("#prompt-input");
  await input.fill(prompt);
  await input.press("Shift+Enter");
  await expect(input).toHaveValue(`${prompt}\n`);
  await expect(page).not.toHaveURL(/[?&]chat=/);
  expect(readFileSync(app.promptLog, "utf8")).toBe("");

  await page.keyboard.press("Backspace");
  await expect(input).toHaveValue(prompt);
  await input.press("Enter");
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#messages .message-assistant .message-text").last()).toContainText("Done after tools.");
  await expect(page.locator(".tool-card")).toHaveCount(2);
});

test("mobile Enter inserts a newline, grows the composer, does not submit, and the send button still sends", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, app);
  const prompt = "Mobile send turn";
  app.setChatScenario(structuredTranscriptScript(prompt));
  const input = page.locator("#prompt-input");
  await input.fill("draft line");
  const initialBox = await input.boundingBox();
  const initialHeight = initialBox?.height ?? 0;
  await input.press("Enter");
  await expect(input).toHaveValue("draft line\n");
  await expect(page).not.toHaveURL(/[?&]chat=/);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  expect(readFileSync(app.promptLog, "utf8")).toBe("");
  await expect.poll(async () => (await input.boundingBox())?.height ?? 0).toBeGreaterThan(initialHeight + 1);

  await input.fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#messages .message-assistant .message-text").last()).toContainText("Done after tools.");
  await expect(page.locator(".tool-card")).toHaveCount(2);
});

test("composer focus keeps border and background while removing the textarea outline and keeping button focus rings", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, app);
  const readStyles = () => page.evaluate(() => {
    const composer = document.querySelector<HTMLElement>(".composer");
    const textarea = document.querySelector<HTMLElement>("#prompt-input");
    const send = document.querySelector<HTMLElement>("#send-prompt");
    if (!composer || !textarea || !send) throw new Error("missing composer elements");
    const composerStyle = getComputedStyle(composer);
    const textareaStyle = getComputedStyle(textarea);
    const sendStyle = getComputedStyle(send);
    return {
      composerBorder: composerStyle.borderTopColor,
      composerBorderWidth: composerStyle.borderTopWidth,
      composerBackground: composerStyle.backgroundColor,
      textareaOutlineStyle: textareaStyle.outlineStyle,
      textareaOutlineWidth: textareaStyle.outlineWidth,
      textareaCaret: textareaStyle.caretColor,
      sendOutlineStyle: sendStyle.outlineStyle,
      sendOutlineWidth: sendStyle.outlineWidth,
    };
  });
  const before = await readStyles();

  await page.locator("#prompt-input").focus();
  const focusedTextarea = await readStyles();
  expect(focusedTextarea.composerBorder).toBe(before.composerBorder);
  expect(focusedTextarea.composerBorderWidth).toBe(before.composerBorderWidth);
  expect(focusedTextarea.composerBackground).toBe(before.composerBackground);
  expect(focusedTextarea.textareaCaret).toBe(before.textareaCaret);
  expect(focusedTextarea.textareaOutlineStyle === "none" || focusedTextarea.textareaOutlineWidth === "0px").toBe(true);

  await page.keyboard.press("Tab");
  await expect(page.locator("#file-input")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#command-palette-open")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#send-prompt")).toBeFocused();
  const focusedButton = await readStyles();
  expect(focusedButton.composerBorder).toBe(before.composerBorder);
  expect(focusedButton.composerBackground).toBe(before.composerBackground);
  expect(focusedButton.sendOutlineStyle).not.toBe("none");
  expect(parseFloat(focusedButton.sendOutlineWidth)).toBeGreaterThanOrEqual(1.5);
});

test("jump-latest renders in flow above the composer, scrolls to the tail, and restores prompt focus", async ({ page, app }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const chat = await app.createChat("Jump flow");
  app.writeHistory(chat.id, Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `seeded jump message ${index} ${"wrapping content ".repeat(16)}`,
  })));
  await signIn(page, app);
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toHaveCount(1);
  await row.locator(".session-item").click();
  await expect(page.locator("#messages .message").last()).toBeVisible();
  const containerMetrics = await page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return {
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      scrollTop: container.scrollTop,
    };
  });
  expect(containerMetrics.scrollHeight).toBeGreaterThan(containerMetrics.clientHeight + 100);
  expect(containerMetrics.scrollHeight - containerMetrics.clientHeight - containerMetrics.scrollTop)
    .toBeLessThanOrEqual(8);
  await expect(page.locator("#jump-latest")).toBeHidden();

  const detachedScrollTop = await page.evaluate(() => {
    const container = document.querySelector<HTMLElement>("#messages");
    if (!container) throw new Error("missing messages");
    const target = Math.max(0, container.scrollHeight - container.clientHeight - 220);
    container.scrollTop = target;
    container.dispatchEvent(new Event("scroll"));
    return container.scrollTop;
  });
  const prompt = "Jump latest live";
  app.setChatScenario(structuredTranscriptScript(prompt));
  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#jump-latest")).toBeVisible();
  const detached = await page.locator("#messages").evaluate((element) => (element as HTMLElement).scrollTop);
  expect(detached).toBeLessThanOrEqual(detachedScrollTop);
  expect(detached).not.toBe(containerMetrics.scrollHeight);

  const geometry = await page.evaluate(() => {
    const jump = document.querySelector<HTMLElement>("#jump-latest");
    const messages = document.querySelector<HTMLElement>("#messages");
    const history = document.querySelector<HTMLElement>(".history-region");
    const composer = document.querySelector<HTMLElement>(".composer");
    if (!jump || !messages || !history || !composer) throw new Error("missing jump layout elements");
    const jumpRect = jump.getBoundingClientRect();
    const messagesRect = messages.getBoundingClientRect();
    const historyRect = history.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    const style = getComputedStyle(jump);
    return {
      position: style.position,
      zIndex: style.zIndex,
      width: jumpRect.width,
      historyWidth: historyRect.width,
      jumpTop: jumpRect.top,
      jumpBottom: jumpRect.bottom,
      messagesBottom: messagesRect.bottom,
      historyBottom: historyRect.bottom,
      composerTop: composerRect.top,
    };
  });
  expect(geometry.position).not.toBe("absolute");
  expect(geometry.position).not.toBe("fixed");
  expect(geometry.zIndex).toBe("auto");
  expect(geometry.width).toBeLessThanOrEqual(geometry.historyWidth - 12);
  expect(geometry.jumpTop).toBeGreaterThanOrEqual(geometry.messagesBottom - 1);
  expect(geometry.jumpBottom).toBeLessThanOrEqual(geometry.historyBottom + 1);
  expect(geometry.jumpBottom).toBeLessThanOrEqual(geometry.composerTop + 1);

  await page.locator("#jump-latest").click();
  await expect(page.locator("#jump-latest")).toBeHidden();
  await expect(page.locator("#prompt-input")).toBeFocused();
  await expect.poll(async () => page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return container.scrollHeight - container.clientHeight - container.scrollTop;
  })).toBeLessThanOrEqual(8);
});
