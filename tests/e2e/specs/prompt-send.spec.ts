import { readFileSync } from "node:fs";
import { expect, signIn, test } from "../fixtures.js";
import { cancelRunScript } from "../support/scenarios.js";

function readPromptLog(app: { promptLog: string }): Array<{ message?: string }> {
  const raw = readFileSync(app.promptLog, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { message?: string });
}

test("optimistically renders and clears before the prompt response resolves, then reconciles in place", async ({ page, app }) => {
  const chat = await app.createChat("Optimistic send");
  await signIn(page, app);
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Optimistic send");

  let releaseRoute = (): void => {};
  const routeGate = new Promise<void>((resolvePromise) => { releaseRoute = resolvePromise; });
  let markRequested = (): void => {};
  const requested = new Promise<void>((resolvePromise) => { markRequested = resolvePromise; });
  let promptRequests = 0;
  const pattern = new RegExp(`/api/sessions/${chat.id}/prompt$`);
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    promptRequests += 1;
    markRequested();
    await routeGate;
    await route.continue();
  });

  await page.locator("#prompt-input").fill("Optimistic E2E");
  await page.locator("#send-prompt").click();
  await requested;

  await expect(page.locator("#prompt-input")).toHaveValue("");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  await expect(page.locator("#send-prompt")).toBeHidden();
  await expect(page.locator("#cancel-run")).toBeVisible();
  const user = page.locator("#messages .message-user");
  await expect(user).toHaveCount(1);
  await expect(user.locator(".message-text")).toHaveText("Optimistic E2E");
  await expect(user).toHaveAttribute("data-pending", "true");
  await expect(user).toHaveAttribute("aria-busy", "true");
  await expect(page.locator("#composer-error")).toBeHidden();

  releaseRoute();
  await expect(page.locator("#messages .message-user")).toHaveCount(1);
  await expect(page.locator("#messages .message-user")).not.toHaveAttribute("data-pending", "true");
  await expect(page.locator("#messages .message-user .message-text")).toHaveText("Optimistic E2E");
  await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#send-prompt")).toBeVisible();
  expect(promptRequests).toBe(1);
  await page.unroute(pattern);
});

test("rolls back a deterministic prompt failure, restores the draft, and surfaces a localized alert", async ({ page, app, expectedConsoleErrors }) => {
  const chat = await app.createChat("Failure rollback");
  expectedConsoleErrors.push(
    /Failed to load resource: the server responded with a status of 400 \(Bad Request\).*\/prompt/,
  );
  await signIn(page, app);
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Failure rollback");

  let promptRequests = 0;
  const pattern = new RegExp(`/api/sessions/${chat.id}/prompt$`);
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    promptRequests += 1;
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ code: "invalid_prompt", message: "bad prompt" }),
    });
  });

  await page.locator("#prompt-input").fill("Will fail");
  await page.locator("#send-prompt").click();

  const error = page.locator("#composer-error");
  await expect(error).toBeVisible();
  await expect(error).toHaveAttribute("role", "alert");
  await expect(error).toHaveText("Could not send this message. Check the text and attachments and try again.");
  await expect(page.locator("#prompt-input")).toHaveValue("Will fail");
  await expect(page.locator("#prompt-input")).toBeFocused();
  await expect(page.locator("#messages .message-user")).toHaveCount(0);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#send-prompt")).toBeVisible();
  expect(promptRequests).toBe(1);
  await page.unroute(pattern);
});

test("handled commands remove the optimistic user bubble while keeping notices and ready state", async ({ page, app }) => {
  await signIn(page, app);
  await page.locator("#prompt-input").fill("/pi-kit doctor");
  await page.locator("#send-prompt").click();

  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect(page.locator("#prompt-input")).toHaveValue("");
  await expect(page.locator("#messages .message-user")).toHaveCount(0);
  await expect(page.locator("#messages .notice").last()).toContainText("pi-kit doctor: ok");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#send-prompt")).toBeVisible();
});

test.describe("mobile optimistic prompt sending", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("guards rapid double submits and cancels through server state", async ({ page, app }) => {
    const chat = await app.createChat("Mobile cancel");
    await signIn(page, app);
    await page.goto(`${app.webUrl}/?chat=${chat.id}`);
    await expect(page.locator("#chat-title")).toHaveText("Mobile cancel");
    const prompt = "Mobile send";
    app.setChatScenario(cancelRunScript(prompt));

    await page.locator("#prompt-input").fill(prompt);
    await page.locator("#prompt-form").evaluate((form) => {
      const target = form as HTMLFormElement;
      target.requestSubmit();
      target.requestSubmit();
    });
    await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
    await expect(page.locator("#cancel-run")).toBeVisible();
    await expect(page.locator("#send-prompt")).toBeHidden();
    await expect(page.locator("#messages .message-user")).toHaveCount(1);
    await expect(page.locator("#messages .message-user .message-text")).toHaveText(prompt);
    await expect.poll(() => readPromptLog(app)).toHaveLength(1);

    await page.locator("#cancel-run").click();
    await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
    await expect(page.locator("#cancel-run")).toBeHidden();
    await expect(page.locator("#send-prompt")).toBeVisible();
    await expect.poll(() => app.readAborts()).toHaveLength(1);
    expect(readPromptLog(app)).toHaveLength(1);
  });
});
