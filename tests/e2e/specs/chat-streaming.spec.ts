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
  await expect(page.locator(".thinking-panel .thinking-text")).toHaveText("Analyzing the request");

  const card = page.locator(".tool-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".tool-header strong")).toHaveText("read");
  await expect(card).toHaveAttribute("data-status", "running");
  await expect(card.locator(".tool-status")).toHaveText("Running");
  await expect(card.locator(".tool-output pre")).toHaveText("reading progress");

  app.release("tool-end");
  await expect(card).toHaveAttribute("data-status", "done");
  await expect(card.locator(".tool-status")).toHaveText("Done · 1.2s");
  await expect(card.locator(".tool-output pre")).toHaveText("tool result: README");

  await expect(page.locator(".message.streaming .message-text")).toContainText("Hello from");
  app.release("text-final");
  await expect(page.locator(".message-assistant:not(.streaming) .message-text"))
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
