import { expect, signIn, test } from "../fixtures.js";

const STORAGE_KEY = "pi_kit_composer_drafts_v1";

async function storedDrafts(page: import("@playwright/test").Page): Promise<Record<string, { text: string; height: string }> | null> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as Record<string, { text: string; height: string }>;
    } catch {
      return null;
    }
  }, STORAGE_KEY);
}

test("composer drafts persist per chat across navigation, reload, and history", async ({ page, app }) => {
  const chatA = await app.createChat("Draft A");
  const chatB = await app.createChat("Draft B");
  await signIn(page, app);
  const rowA = page.locator(`#session-list .session-row[data-session-id="${chatA.id}"]`);
  const rowB = page.locator(`#session-list .session-row[data-session-id="${chatB.id}"]`);
  const input = page.locator("#prompt-input");

  await rowA.locator(".session-item").click();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chatA.id}`));
  await expect(page.locator("#chat-title")).toHaveText("Draft A");
  const singleLineHeight = await input.evaluate((element) => element.getBoundingClientRect().height);
  await input.fill("draft A\nsecond line");
  const multilineHeight = await input.evaluate((element) => element.getBoundingClientRect().height);
  expect(multilineHeight).toBeGreaterThan(singleLineHeight);
  await expect.poll(async () => (await storedDrafts(page))?.[chatA.id]?.text).toBe("draft A\nsecond line");

  await page.locator(".notification-nav").click();
  await expect(page).toHaveURL(`${app.webUrl}/notifications`);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chatA.id}`));
  await expect(input).toHaveValue("draft A\nsecond line");

  await page.goForward();
  await expect(page).toHaveURL(`${app.webUrl}/notifications`);
  await page.goBack();
  await expect(input).toHaveValue("draft A\nsecond line");

  await page.locator(".operations-nav").click();
  await expect(page).toHaveURL(`${app.webUrl}/operations`);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chatA.id}`));
  await expect(input).toHaveValue("draft A\nsecond line");

  await page.reload();
  await expect(page.locator("#chat-title")).toHaveText("Draft A");
  await expect(input).toHaveValue("draft A\nsecond line");
  await expect.poll(async () => input.evaluate((element) => element.getBoundingClientRect().height))
    .toBeGreaterThan(singleLineHeight);

  await rowB.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Draft B");
  await expect(input).toHaveValue("");
  await input.fill("draft B");
  await expect.poll(async () => (await storedDrafts(page))?.[chatB.id]?.text).toBe("draft B");

  await page.reload();
  await expect(page.locator("#chat-title")).toHaveText("Draft B");
  await expect(input).toHaveValue("draft B");

  await rowA.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Draft A");
  await expect(input).toHaveValue("draft A\nsecond line");
});

test.describe("landing draft handoff", () => {
  test.use({ expectedConsoleErrors: [/Failed to load resource: .*\/api\/sessions\/[^/]+\/prompt/] });

  test("landing draft persists across navigation and stays attached to the created chat after reload", async ({ page, app }) => {
    await signIn(page, app);
    const input = page.locator("#prompt-input");
    await input.fill("landing draft");
    await expect.poll(async () => (await storedDrafts(page))?.__landing__?.text).toBe("landing draft");

    await page.reload();
    await expect(input).toHaveValue("landing draft");

    await page.locator(".notification-nav").click();
    await expect(page).toHaveURL(`${app.webUrl}/notifications`);
    await page.goBack();
    await expect(page).toHaveURL(`${app.webUrl}/`);
    await expect(input).toHaveValue("landing draft");

    await page.route("**/api/sessions/*/prompt", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ code: "invalid_prompt", message: "Rejected prompt" }),
      });
    });
    await page.locator("#send-prompt").click();
    await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
    await expect(page.locator("#composer-error")).toBeVisible();
    await expect(input).toHaveValue("landing draft");
    const chatId = new URL(page.url()).searchParams.get("chat");
    expect(chatId).toBeTruthy();
    if (chatId === null) throw new Error("Chat id missing from URL");
    await expect.poll(async () => {
      const drafts = await storedDrafts(page);
      return drafts !== null
        && drafts[chatId]?.text === "landing draft"
        && !Object.hasOwn(drafts, "__landing__");
    }).toBe(true);

    await page.reload();
    await expect(input).toHaveValue("landing draft");
  });
});

test("successful send, delete, and logout clear persisted composer drafts", async ({ page, app }) => {
  const chatA = await app.createChat("Clear A");
  const chatB = await app.createChat("Clear B");
  await signIn(page, app);
  const rowA = page.locator(`#session-list .session-row[data-session-id="${chatA.id}"]`);
  const rowB = page.locator(`#session-list .session-row[data-session-id="${chatB.id}"]`);
  const input = page.locator("#prompt-input");

  await rowA.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Clear A");
  await input.fill("send clears");
  await expect.poll(async () => (await storedDrafts(page))?.[chatA.id]?.text).toBe("send clears");
  await page.locator("#send-prompt").click();
  await expect(input).toHaveValue("");
  await expect(page.locator("#messages .message-user")).toHaveCount(1);
  await expect(page.locator("#messages .message-assistant .message-text").last()).toContainText("Fake response");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  expect((await storedDrafts(page))?.[chatA.id]).toBeUndefined();

  await input.fill("delete clears");
  await expect.poll(async () => (await storedDrafts(page))?.[chatA.id]?.text).toBe("delete clears");
  await rowA.locator(".session-delete").click();
  await expect(rowA.locator(".inline-confirm")).toBeVisible();
  await rowA.locator(".inline-confirm-confirm").click();
  await expect(rowA).toHaveCount(0);
  expect((await storedDrafts(page))?.[chatA.id]).toBeUndefined();

  await rowB.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Clear B");
  await expect(input).toHaveValue("");
  await input.fill("logout secret");
  await expect.poll(async () => (await storedDrafts(page))?.[chatB.id]?.text).toBe("logout secret");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${app.webUrl}/login`);
  await expect.poll(async () => storedDrafts(page)).toBeNull();

  await signIn(page, app);
  await rowB.locator(".session-item").click();
  await expect(input).toHaveValue("");
});
