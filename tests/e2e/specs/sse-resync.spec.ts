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
  await page.evaluate(() => {
    const banner = document.querySelector<HTMLElement>("#connection-error");
    if (banner === null) throw new Error("connection banner missing");
    const state = window as unknown as {
      __connectionBannerShown?: boolean;
      __PI_KIT_CONNECTION_GRACE_MS__?: number;
    };
    state.__PI_KIT_CONNECTION_GRACE_MS__ = 60_000;
    state.__connectionBannerShown = false;
    const observer = new MutationObserver(() => {
      if (!banner.hidden) state.__connectionBannerShown = true;
    });
    observer.observe(banner, { attributes: true, attributeFilter: ["hidden"] });
  });
  expect(app.cutEvents()).toBeGreaterThan(0);
  await expect(page.locator("#messages .message-assistant .message-text"))
    .toContainText("resynced final answer");
  await expect(page.locator("#connection-error")).toBeHidden();
  expect(await page.evaluate(() => (window as unknown as { __connectionBannerShown?: boolean }).__connectionBannerShown))
    .toBe(false);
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

test("persistent SSE outage shows the connection banner only after the grace period and hides it after resync", async ({ page, app }) => {
  await signIn(page, app);
  const prompt = "Hold a live partial run during outage";
  app.setChatScenario(resyncScript(prompt));

  await page.locator("#prompt-input").fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator(".message.streaming .message-text"))
    .toContainText("partial before reconnect");
  const chatId = new URL(page.url()).searchParams.get("chat");
  if (chatId === null) throw new Error("Chat id missing from URL");
  app.appendHistory(chatId, "assistant", "resynced after long outage");

  await expect.poll(() => app.activeEventStreams()).toBeGreaterThan(0);
  await page.evaluate(() => {
    (window as unknown as { __PI_KIT_CONNECTION_GRACE_MS__?: number }).__PI_KIT_CONNECTION_GRACE_MS__ = 1_000;
  });
  app.setEventsHeld(true);
  expect(app.cutEvents()).toBeGreaterThan(0);
  await expect(page.locator("#connection-error")).toBeHidden();
  await expect(page.locator("#connection-error")).toBeVisible({ timeout: 8_000 });
  await expect(page.locator("#connection-error")).toContainText(/Connection to the Pi engine was lost/);

  app.setEventsHeld(false);
  await page.evaluate(() => { window.dispatchEvent(new Event("online")); });
  await expect(page.locator("#connection-error")).toBeHidden({ timeout: 15_000 });
  await expect(page.locator("#messages .message-assistant .message-text"))
    .toContainText("resynced after long outage");
});
