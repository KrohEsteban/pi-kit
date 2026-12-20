import { expect, signIn, test } from "../fixtures.js";
import { resyncScript } from "../support/scenarios.js";

test("clean SSE reconnect resyncs chat snapshot and session list", async ({ page, app }) => {
  await signIn(page, app);
  const prompt = "Hold a live partial run";
  app.setChatScenario(resyncScript(prompt));

  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  await expect(page.locator(".message.streaming .message-text"))
    .toContainText("partial before reconnect");
  await expect(page.locator(".tool-card")).toHaveAttribute("data-status", "running");

  const chatId = new URL(page.url()).searchParams.get("chat");
  if (chatId === null) throw new Error("Chat id missing from URL");
  app.appendHistory(chatId, "user", "Earlier question");
  app.appendHistory(chatId, "assistant", "resynced final answer");
  await app.createChat("Fresh session");

  await expect.poll(() => app.activeEventStreams()).toBeGreaterThan(0);
  expect(app.cutEvents()).toBeGreaterThan(0);

  await expect(page.locator("#connection-error")).toBeVisible();
  await expect(page.locator("#connection-error")).toBeHidden();
  await expect(page.locator("#messages .message-assistant .message-text"))
    .toContainText("resynced final answer");
  await expect(page.locator("#messages .message-user .message-text", { hasText: "Earlier question" }))
    .toHaveText("Earlier question");
  await expect(page.locator(".message.streaming")).toHaveCount(0);
  await expect(page.locator(".tool-card")).toHaveCount(0);
  await expect(page.locator("#jump-latest")).toBeHidden();
  await expect.poll(async () => page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    return container.scrollHeight - container.clientHeight - container.scrollTop;
  })).toBeLessThanOrEqual(8);
  await expect(page.locator("#session-list .session-item", { hasText: "Fresh session" }))
    .toBeVisible();
});
