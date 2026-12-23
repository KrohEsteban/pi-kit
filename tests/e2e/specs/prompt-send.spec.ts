import { readFileSync } from "node:fs";
import { expect, signIn, test } from "../fixtures.js";
import type { Stack } from "../support/stack.js";
import { userMessage } from "../support/scenarios.js";

function readPromptLog(app: Stack): Array<{ message?: string; images?: number }> {
  const raw = readFileSync(app.promptLog, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { message?: string; images?: number });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

interface RejectionCase {
  text: string;
  response: { abort?: boolean; status?: number; contentType?: string; body?: string };
  expected: string;
}

test("existing chat submit renders an optimistic pending bubble, dedupes double submit, and reconciles user SSE in place", async ({ page, app }) => {
  const chat = await app.createChat("Prompt target");
  const prompt = "Optimistic existing prompt";
  app.setChatScenario([
    { holdPromptResponse: "prompt-response" },
    { emit: { type: "agent_start" } },
    userMessage(prompt),
    { emit: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Reply ready" } } },
    {
      emit: {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Reply ready" }] },
      },
    },
    { emit: { type: "agent_settled", aborted: false } },
  ]);
  await signIn(page, app);
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Prompt target");

  const promptRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith("/prompt")) promptRequests.push(pathname);
  });

  const input = page.locator("#prompt-input");
  await input.fill(prompt);
  await page.locator("#prompt-form").evaluate((form) => {
    const element = form as HTMLFormElement;
    element.requestSubmit();
    element.requestSubmit();
  });

  const pending = page.locator("#messages .message-pending");
  await expect(pending).toHaveCount(1);
  await expect(pending).toHaveAttribute("aria-busy", "true");
  await expect(pending.locator(".message-text")).toContainText(prompt);
  await expect(pending.locator(".message-pending-label")).toHaveText("Sending…");
  await expect(input).toHaveValue("");
  await expect(page.locator("#send-prompt")).toBeHidden();
  await expect(page.locator("#cancel-run")).toBeVisible();
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  await expect.poll(() => readPromptLog(app).length).toBe(1);
  expect(promptRequests).toEqual([`/api/sessions/${chat.id}/prompt`]);

  app.release("prompt-response");
  await expect(page.locator("#messages .message-user")).toHaveCount(1);
  await expect(page.locator("#messages .message-pending")).toHaveCount(0);
  await expect(page.locator("#messages .message-pending-label")).toHaveCount(0);
  const userBubble = page.locator("#messages .message-user");
  await expect(userBubble.locator(".message-text")).toHaveText(prompt);
  await expect(userBubble).not.toHaveAttribute("aria-busy", "true");
  expect((await userBubble.getAttribute("data-message-id")) ?? "").not.toMatch(/^pending-/);
  await expect(page.locator("#messages .message-assistant .message-text").last()).toContainText("Reply ready");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#send-prompt")).toBeVisible();
  await expect(page.locator("#cancel-run")).toBeHidden();
  await expect(page.locator("#composer-error")).toBeHidden();
  expect(readPromptLog(app)).toHaveLength(1);
});

test("handled prompt disposition removes the pending bubble and releases the chat lock", async ({ page, app }) => {
  const chat = await app.createChat("Handled command");
  app.setChatScenario([
    { holdPromptResponse: "handled-response" },
    { promptDisposition: "handled" },
  ]);
  await signIn(page, app);
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Handled command");

  const input = page.locator("#prompt-input");
  await input.fill("handled text command");
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-pending")).toHaveCount(1);
  app.release("handled-response");
  await expect(page.locator("#messages .message-pending")).toHaveCount(0);
  await expect(page.locator("#messages .message-user")).toHaveCount(0);
  await expect(page.locator("#messages .message-assistant")).toHaveCount(0);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#send-prompt")).toBeVisible();
  await expect(page.locator("#composer-error")).toBeHidden();
  await expect.poll(() => readPromptLog(app).length).toBe(1);

  const second = "second prompt after handled";
  app.setChatScenario([
    { emit: { type: "agent_start" } },
    userMessage(second),
    {
      emit: {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "second handled reply" }] },
      },
    },
    { emit: { type: "agent_settled", aborted: false } },
  ]);
  await input.fill(second);
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-assistant .message-text").last())
    .toContainText("second handled reply");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect.poll(() => readPromptLog(app).length).toBe(2);
});

test.describe("deterministic prompt rejection rollback", () => {
  test.use({ expectedConsoleErrors: [/Failed to load resource: .*\/api\/sessions\/[^/]+\/prompt/] });

  test("deterministic prompt rejections roll back, restore drafts and attachments, and show localized alerts without retrying", async ({ page, app }) => {
    const chat = await app.createChat("Rejected prompt");
    await signIn(page, app);
    await page.goto(`${app.webUrl}/?chat=${chat.id}`);
    await expect(page.locator("#chat-title")).toHaveText("Rejected prompt");

  let release = deferred();
  let currentResponse: RejectionCase["response"] = {};
  let promptRequests = 0;
  await page.route(`**/api/sessions/${chat.id}/prompt`, async (route) => {
    promptRequests += 1;
    const response = currentResponse;
    await release.promise;
    if (response.abort === true) {
      await route.abort("failed");
      return;
    }
    await route.fulfill({
      status: response.status ?? 400,
      contentType: response.contentType ?? "application/json",
      body: response.body ?? "{}",
    });
  });

  const cases: RejectionCase[] = [
    {
      text: "invalid prompt",
      response: { status: 400, body: JSON.stringify({ code: "invalid_prompt", message: "bad" }) },
      expected: "The message could not be sent. Check it and try again.",
    },
    {
      text: "empty prompt",
      response: { status: 400, body: JSON.stringify({ code: "empty_prompt", message: "empty" }) },
      expected: "Write a message or attach a file.",
    },
    {
      text: "missing chat",
      response: { status: 404, body: JSON.stringify({ code: "chat_not_found", message: "missing" }) },
      expected: "The conversation no longer exists.",
    },
    {
      text: "too long prompt",
      response: { status: 413, body: JSON.stringify({ code: "prompt_too_long", message: "long" }) },
      expected: "The message is too long. Shorten it and try again.",
    },
    {
      text: "attachment prompt",
      response: { status: 413, body: JSON.stringify({ code: "attachments_too_large", message: "too big" }) },
      expected: "The attachments were rejected. Check their number and size and try again.",
    },
    {
      text: "plain 400",
      response: { status: 400, contentType: "text/html", body: "<html>bad request</html>" },
      expected: "The message could not be sent. Check it and try again.",
    },
    {
      text: "plain 404",
      response: { status: 404, contentType: "text/plain", body: "missing" },
      expected: "The conversation no longer exists.",
    },
    {
      text: "plain 413",
      response: { status: 413, contentType: "text/plain", body: "too large" },
      expected: "The attachments were rejected. Check their number and size and try again.",
    },
    {
      text: "network failure",
      response: { abort: true },
      expected: "Could not send the message because the connection failed. Try again.",
    },
  ];

  const input = page.locator("#prompt-input");
  const error = page.locator("#composer-error");
  let expectedRequests = 0;
  for (const item of cases) {
    release = deferred();
    currentResponse = item.response;
    expectedRequests += 1;
    await input.fill(item.text);
    await page.locator("#send-prompt").click();
    await expect(page.locator("#messages .message-pending")).toHaveCount(1);
    await expect(input).toHaveValue("");
    await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
    await expect.poll(() => promptRequests).toBe(expectedRequests);
    release.resolve();
    await expect(page.locator("#messages .message-pending")).toHaveCount(0);
    await expect(input).toHaveValue(item.text);
    await expect(error).toBeVisible();
    await expect(error).toHaveAttribute("role", "alert");
    await expect(error).toHaveText(item.expected);
    await expect(input).toBeFocused();
    await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
    await expect(page.locator("#send-prompt")).toBeVisible();
    expect(promptRequests).toBe(expectedRequests);
  }

  release = deferred();
  currentResponse = {
    status: 413,
    body: JSON.stringify({ code: "attachments_too_large", message: "too big" }),
  };
  expectedRequests += 1;
  await input.fill("keep attachment");
  await page.locator("#file-input").setInputFiles({
    name: "restore.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("restore me"),
  });
  const chips = page.locator("#attachments .attachment-chip");
  await expect(chips).toHaveCount(1);
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-pending")).toHaveCount(1);
  await expect(chips).toHaveCount(0);
  await expect(page.locator("#attachments")).toBeHidden();
  release.resolve();
  await expect(page.locator("#messages .message-pending")).toHaveCount(0);
  await expect(input).toHaveValue("keep attachment");
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText("restore.txt");
  await expect(error).toHaveText("The attachments were rejected. Check their number and size and try again.");
  expect(promptRequests).toBe(expectedRequests);

  release = deferred();
  currentResponse = {
    status: 400,
    body: JSON.stringify({ code: "invalid_prompt", message: "bad" }),
  };
  expectedRequests += 1;
  await input.fill("original draft");
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-pending")).toHaveCount(1);
  await input.fill("edited draft");
  release.resolve();
  await expect(page.locator("#messages .message-pending")).toHaveCount(0);
  await expect(input).toHaveValue("edited draft");
  await expect(error).toHaveText("The message could not be sent. Check it and try again.");
  await expect(input).toBeFocused();
  expect(promptRequests).toBe(expectedRequests);
  expect(readPromptLog(app)).toHaveLength(0);
  });
});

test("cancel is single-flight and keeps the chat busy until the engine reports idle", async ({ page, app }) => {
  const chat = await app.createChat("Cancel target");
  const prompt = "Cancel existing prompt";
  app.setChatScenario([
    { emit: { type: "agent_start" } },
    userMessage(prompt),
    { waitForAbort: true },
  ]);
  await signIn(page, app);
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Cancel target");

  let cancelCalls = 0;
  const cancelRelease = deferred();
  await page.route(`**/api/sessions/${chat.id}/cancel`, async (route) => {
    cancelCalls += 1;
    await cancelRelease.promise;
    await route.continue();
  });

  const input = page.locator("#prompt-input");
  await input.fill(prompt);
  await page.locator("#send-prompt").click();
  await expect(page.locator("#messages .message-user .message-text")).toContainText(prompt);
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");
  await expect(page.locator("#cancel-run")).toBeVisible();

  const cancelButton = page.locator("#cancel-run");
  await cancelButton.evaluate((button) => {
    const element = button as HTMLButtonElement;
    element.click();
    element.click();
  });
  await expect.poll(() => cancelCalls).toBe(1);
  await expect(cancelButton).toBeDisabled();
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "true");

  cancelRelease.resolve();
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");
  await expect(page.locator("#send-prompt")).toBeVisible();
  await expect(cancelButton).toBeHidden();
  await expect(cancelButton).toBeEnabled();
  await expect.poll(() => app.readAborts().length).toBe(1);
  expect(app.readAborts()[0]).toMatchObject({ type: "abort", aborted: true, emittedSettlement: true });
  await expect(page.locator("#messages .message-assistant")).toHaveCount(0);
  await expect(page.locator("#messages .message-user .message-text")).toContainText(prompt);
  await expect(page.locator("#composer-error")).toBeHidden();
  expect(readPromptLog(app)).toHaveLength(1);
  expect(cancelCalls).toBe(1);
});
