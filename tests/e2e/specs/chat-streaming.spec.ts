import { expect, signIn, test } from "../fixtures.js";
import {
  cancelRunScript,
  delegatedProgressScript,
  streamingToolScript,
} from "../support/scenarios.js";

test("creates a chat and streams text with a tool card", async ({ page, app }) => {
  await signIn(page, app);
  const prompt = "Summarize the README";
  app.setChatScenario(streamingToolScript(prompt));

  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();

  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  await expect(page.locator("#chat-status-text")).toHaveText("Working…");
  await expect(page.locator("#cancel-run")).toBeVisible();
  await expect(page.locator("#send-prompt")).toBeHidden();
  await expect(page.locator("#messages .message-user .message-text")).toContainText(prompt);
  const thinking = page.locator(".thinking-panel");
  await expect(thinking).toHaveCount(1);
  expect(await thinking.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(thinking.locator(".thinking-text")).toHaveText("Analyzing the request");

  const card = page.locator(".tool-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".tool-header strong")).toHaveText("read");
  await expect(card).toHaveAttribute("data-status", "running");
  await expect(card.locator(".tool-status")).toHaveText("Running");
  await expect(card.locator(".tool-label")).toHaveText("Tool");
  expect(await card.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await card.locator("summary").first().click();
  expect(await card.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
  await expect(card.locator(".tool-section-label").first()).toHaveText("Arguments");
  await expect(card.locator(".tool-output .tool-section-label")).toHaveText("Output");
  await expect(card.locator(".tool-output pre")).toHaveText("reading progress");

  app.release("tool-end");
  await expect(card).toHaveAttribute("data-status", "done");
  await expect(card.locator(".tool-status")).toHaveText("Done · 1.2s");
  await expect(card.locator(".tool-output pre")).toHaveText("tool result: README");
  expect(await card.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);

  await expect(page.locator(".message.streaming .message-text")).toContainText("Hello from");
  app.release("text-final");
  await expect(page.locator(".message-assistant:not(.streaming) .message-text").last())
    .toContainText("Hello from streamed Pi");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#chat-status-text")).toHaveText("Ready");
  await expect(page.locator("#send-prompt")).toBeVisible();
  await expect(page.locator("#cancel-run")).toBeHidden();
});

test("cancels an active run", async ({ page, app }) => {
  await signIn(page, app);
  const prompt = "Run a long task";
  app.setChatScenario(cancelRunScript(prompt));

  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  const card = page.locator(".tool-card");
  await expect(card).toHaveAttribute("data-status", "running");
  await expect(card.locator(".tool-header strong")).toHaveText("bash");
  await card.locator("summary").first().click();
  await expect(card.locator(".tool-output pre")).toHaveText("running long task");
  await expect(page.locator("#cancel-run")).toBeVisible();

  await page.locator("#cancel-run").click();
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#chat-status-text")).toHaveText("Ready");
  await expect(page.locator("#cancel-run")).toBeHidden();
  await expect(page.locator("#send-prompt")).toBeVisible();

  await expect.poll(() => app.readAborts()).toHaveLength(1);
  expect(app.readAborts()[0]).toMatchObject({
    type: "abort",
    aborted: true,
    emittedSettlement: true,
  });
  await expect(page.locator("#messages .message-assistant")).toHaveCount(0);
});

test("shows delegated tool progress and cancels it", async ({ page, app }) => {
  await signIn(page, app);
  const prompt = "Delegate a planning task";
  app.setChatScenario(delegatedProgressScript(prompt));

  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  const card = page.locator(".tool-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".tool-header strong")).toHaveText("developer");
  await expect(card).toHaveAttribute("data-status", "running");
  await expect(card.locator(".tool-status")).toHaveText("Running");
  await card.locator("summary").first().click();
  await expect(card.locator(".tool-output pre")).toHaveText("developer (plan) started");
  await expect(page.locator("#cancel-run")).toBeVisible();

  await page.locator("#cancel-run").click();
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#chat-status-text")).toHaveText("Ready");
  await expect(page.locator("#cancel-run")).toBeHidden();
  await expect(page.locator("#send-prompt")).toBeVisible();

  await expect.poll(() => app.readAborts()).toHaveLength(1);
  expect(app.readAborts()[0]).toMatchObject({
    type: "abort",
    aborted: true,
    emittedSettlement: true,
  });
});


test("follows the tail at the bottom and shows jump-latest when content arrives while scrolled up", async ({ page, app }) => {
  const chat = await app.createChat("Follow and jump");
  await app.writeHistory(chat.id, Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `seed message ${index} ${"wrapping history text ".repeat(18)}`,
  })));
  await signIn(page, app);
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Follow and jump");
  await expect(page.locator("#messages .message").last()).toBeVisible();
  const metrics = await page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return {
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      scrollTop: container.scrollTop,
    };
  });
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 100);
  expect(metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop).toBeLessThanOrEqual(8);
  await expect(page.locator("#jump-latest")).toBeHidden();

  const prompt = "Follow the stream";
  app.setChatScenario(streamingToolScript(prompt));
  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page.locator(".tool-card")).toHaveAttribute("data-status", "running");
  const bottomMetrics = await page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return {
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      scrollTop: container.scrollTop,
    };
  });
  expect(bottomMetrics.scrollHeight - bottomMetrics.clientHeight - bottomMetrics.scrollTop).toBeLessThanOrEqual(8);
  await expect(page.locator("#jump-latest")).toBeHidden();

  const detachedScrollTop = await page.evaluate(() => {
    const container = document.querySelector<HTMLElement>("#messages");
    if (container === null) throw new Error("missing #messages");
    const target = Math.max(0, container.scrollHeight - container.clientHeight - 220);
    container.scrollTop = target;
    container.dispatchEvent(new Event("scroll"));
    return container.scrollTop;
  });
  app.release("tool-end");
  await expect(page.locator("#messages .message.streaming .message-text")).toContainText("Hello from");
  await expect(page.locator("#jump-latest")).toBeVisible();
  expect(await page.locator("#messages").evaluate((element) => (element as HTMLElement).scrollTop))
    .toBe(detachedScrollTop);

  await page.locator("#jump-latest").click();
  await expect(page.locator("#jump-latest")).toBeHidden();
  await expect(page.locator("#prompt-input")).toBeFocused();
  const resumedMetrics = await page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return {
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      scrollTop: container.scrollTop,
    };
  });
  expect(resumedMetrics.scrollHeight - resumedMetrics.clientHeight - resumedMetrics.scrollTop).toBeLessThanOrEqual(8);

  app.release("text-final");
  await expect(page.locator(".message-assistant:not(.streaming) .message-text").last())
    .toContainText("Hello from streamed Pi");
  const finalMetrics = await page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return {
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      scrollTop: container.scrollTop,
    };
  });
  expect(finalMetrics.scrollHeight - finalMetrics.clientHeight - finalMetrics.scrollTop).toBeLessThanOrEqual(8);
  await expect(page.locator("#jump-latest")).toBeHidden();
});
