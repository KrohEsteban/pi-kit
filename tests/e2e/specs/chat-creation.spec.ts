import { readFileSync } from "node:fs";
import { expect, signIn, test } from "../fixtures.js";
import type { Stack } from "../support/stack.js";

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

const SESSIONS_PATH = /\/api\/sessions$/;

test("double clicking New chat creates and selects one chat", async ({ page, app }) => {
  await signIn(page, app);
  const gate = deferred();
  let posts = 0;
  await page.route(SESSIONS_PATH, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts += 1;
    await gate.promise;
    await route.continue();
  });
  const snapshotRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/sessions\/[^/]+$/.test(pathname)) snapshotRequests.push(pathname);
  });
  const createdResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST"
      && url.pathname === "/api/sessions"
      && response.status() === 201;
  });

  await page.locator("#new-chat").click();
  await expect.poll(() => posts).toBe(1);
  await page.locator("#new-chat").click();
  gate.resolve();
  const response = await createdResponse;
  const payload = await response.json() as { session: { id: string } };
  const createdId = payload.session.id;

  await expect(page).toHaveURL(new RegExp(`[?&]chat=${createdId}`));
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(page.locator("#session-list .session-row")).toHaveCount(1);
  await expect(page.locator("#prompt-input")).toBeFocused();
  expect(posts).toBe(1);
  expect(snapshotRequests).toEqual([`/api/sessions/${createdId}`]);
  await page.unroute(SESSIONS_PATH);
});

test("double submit on the landing creates one chat and sends one prompt", async ({ page, app }) => {
  await signIn(page, app);
  const gate = deferred();
  let posts = 0;
  await page.route(SESSIONS_PATH, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts += 1;
    await gate.promise;
    await route.continue();
  });
  const snapshotRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/sessions\/[^/]+$/.test(pathname)) snapshotRequests.push(pathname);
  });

  const input = page.locator("#prompt-input");
  await input.fill("double submit prompt");
  await page.locator("#prompt-form").evaluate((form) => {
    const element = form as HTMLFormElement;
    element.requestSubmit();
    element.requestSubmit();
  });
  await expect.poll(() => posts).toBe(1);
  gate.resolve();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  const chatId = new URL(page.url()).searchParams.get("chat");
  expect(chatId).toBeTruthy();

  await expect.poll(() => readPromptLog(app).length).toBe(1);
  expect(readPromptLog(app)[0]).toMatchObject({ message: "double submit prompt", images: 0 });
  await expect(page.locator("#session-list .session-row")).toHaveCount(1);
  await expect(page.locator("#composer-error")).toBeHidden();
  await expect(input).toHaveValue("");
  expect(posts).toBe(1);
  expect(snapshotRequests).toEqual([`/api/sessions/${chatId}`]);
  await page.unroute(SESSIONS_PATH);
});

test("slash input on the landing opens a local palette and waits for submit while commands load after chat creation", async ({ page, app }) => {
  await signIn(page, app);
  const gate = deferred();
  let posts = 0;
  const promptPaths: string[] = [];
  let commandRequests = 0;
  await page.route(SESSIONS_PATH, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts += 1;
    await gate.promise;
    await route.continue();
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname.endsWith("/prompt")) promptPaths.push(url.pathname);
    if (request.method() === "GET" && url.pathname.endsWith("/commands")) commandRequests += 1;
  });

  const input = page.locator("#prompt-input");
  const overlay = page.locator("#command-palette-overlay");
  const search = page.locator("#command-palette-input");
  const results = page.locator("#command-palette-results");
  await input.fill("/");
  await expect.poll(async () => ({
    posts,
    commandRequests,
    chat: new URL(page.url()).searchParams.get("chat"),
    overlayHidden: await overlay.isHidden(),
    inputValue: await input.inputValue(),
    query: await search.inputValue(),
    expanded: await search.getAttribute("aria-expanded"),
    rows: await page.locator("#session-list .session-row").count(),
  })).toEqual({
    posts: 0,
    commandRequests: 0,
    chat: null,
    overlayHidden: false,
    inputValue: "",
    query: "/",
    expanded: "true",
    rows: 0,
  });
  const landingLabels = await results.locator(".slash-name").allTextContents();
  for (const label of ["/idioma", "/limpiar", "/nuevo", "New chat", "Change language", "Open notifications"]) {
    expect(landingLabels).toContain(label);
  }
  await expect(results.locator(".palette-group-label")).toHaveText(["Sessions", "Commands", "Actions"]);
  await page.keyboard.press("Escape");
  await expect(overlay).toBeHidden();
  await expect(input).toBeFocused();

  await input.fill("slash race prompt");
  await page.locator("#send-prompt").click();
  await expect.poll(() => posts).toBe(1);
  gate.resolve();

  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  const chatId = new URL(page.url()).searchParams.get("chat");
  if (chatId === null) throw new Error("Chat id missing from URL");
  await expect.poll(() => readPromptLog(app).length).toBe(1);
  expect(readPromptLog(app)[0]).toMatchObject({ message: "slash race prompt", images: 0 });
  await expect(page.locator("#session-list .session-row")).toHaveCount(1);
  expect(posts).toBe(1);
  expect(promptPaths).toEqual([`/api/sessions/${chatId}/prompt`]);
  expect(commandRequests).toBe(0);

  await input.fill("/");
  await expect(overlay).toBeVisible();
  await expect(search).toHaveValue("/");
  await expect(search).toHaveAttribute("aria-expanded", "true");
  await expect(results.locator(".slash-item")).toHaveCount(26);
  expect(commandRequests).toBe(1);
  await page.unroute(SESSIONS_PATH);
});

test("failed creation refreshes the session list once, preserves the draft and attachment, and retries", async ({ page, app }) => {
  await signIn(page, app);
  let posts = 0;
  let listGets = 0;
  await page.route(SESSIONS_PATH, async (route) => {
    if (route.request().method() !== "POST") {
      listGets += 1;
      await route.continue();
      return;
    }
    posts += 1;
    if (posts === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ unexpected: true }),
      });
      return;
    }
    await route.continue();
  });

  const input = page.locator("#prompt-input");
  const chips = page.locator("#attachments .attachment-chip");
  const error = page.locator("#composer-error");
  await page.locator("#file-input").setInputFiles({
    name: "draft.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("keep me"),
  });
  await expect(chips).toHaveCount(1);
  await input.fill("draft survives");
  await page.locator("#send-prompt").click();

  await expect(error).toBeVisible();
  await expect(error).toHaveText("Something went wrong. Try again.");
  await expect(error).toHaveAttribute("role", "alert");
  await expect(input).toHaveValue("draft survives");
  await expect(chips).toHaveCount(1);
  await expect.poll(() => listGets).toBe(1);
  expect(posts).toBe(1);
  expect(new URL(page.url()).searchParams.get("chat")).toBeNull();
  expect(readPromptLog(app)).toHaveLength(0);

  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  await expect.poll(() => readPromptLog(app).length).toBe(1);
  const prompt = readPromptLog(app)[0];
  expect(prompt?.message ?? "").toContain("draft survives");
  expect(prompt?.message ?? "").toContain("draft.txt");
  await expect(error).toBeHidden();
  await expect(input).toHaveValue("");
  await expect(chips).toHaveCount(0);
  await expect(page.locator("#session-list .session-row")).toHaveCount(1);
  expect(posts).toBe(2);
  await page.unroute(SESSIONS_PATH);
});

test("an explicit chat selection during creation wins without losing the draft", async ({ page, app }) => {
  const chatA = await app.createChat("Chat A");
  app.writeHistory(chatA.id, [
    { role: "user", text: "Seed user message" },
    { role: "assistant", text: "Seed assistant reply" },
  ]);
  await signIn(page, app);
  const rowA = page.locator(`#session-list .session-row[data-session-id="${chatA.id}"]`);
  await expect(rowA).toBeVisible();

  const gate = deferred();
  let posts = 0;
  await page.route(SESSIONS_PATH, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    posts += 1;
    await gate.promise;
    await route.continue();
  });
  const snapshotRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/sessions\/[^/]+$/.test(pathname)) snapshotRequests.push(pathname);
  });
  const createdResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "POST"
      && url.pathname === "/api/sessions"
      && response.status() === 201;
  });

  const input = page.locator("#prompt-input");
  await input.fill("draft stays");
  await page.locator("#send-prompt").click();
  await expect.poll(() => posts).toBe(1);
  await rowA.locator(".session-item").click();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chatA.id}`));
  await expect(page.locator("#chat-title")).toHaveText("Chat A");
  await expect(page.locator("#messages .message-text", { hasText: "Seed assistant reply" })).toBeVisible();

  gate.resolve();
  const response = await createdResponse;
  const payload = await response.json() as { session: { id: string } };
  const createdId = payload.session.id;
  const rowNew = page.locator(`#session-list .session-row[data-session-id="${createdId}"]`);
  await expect(rowNew).toBeVisible();

  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chatA.id}`));
  await expect(page.locator("#chat-title")).toHaveText("Chat A");
  await expect(page.locator("#messages .message-text", { hasText: "Seed assistant reply" })).toBeVisible();
  await expect(rowA).toHaveAttribute("data-active", "true");
  await expect(rowNew).toHaveAttribute("data-active", "false");
  await expect(input).toHaveValue("");
  expect(readPromptLog(app)).toHaveLength(0);
  expect(snapshotRequests).toContain(`/api/sessions/${chatA.id}`);
  expect(snapshotRequests).not.toContain(`/api/sessions/${createdId}`);

  await page.goBack();
  await expect(page).toHaveURL(`${app.webUrl}/`);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(input).toHaveValue("draft stays");
  await page.unroute(SESSIONS_PATH);
});

test("drafts and attachments stay isolated per chat across switch and delete", async ({ page, app }) => {
  const chatA = await app.createChat("Chat A");
  const chatB = await app.createChat("Chat B");
  await signIn(page, app);
  const rowA = page.locator(`#session-list .session-row[data-session-id="${chatA.id}"]`);
  const rowB = page.locator(`#session-list .session-row[data-session-id="${chatB.id}"]`);
  await expect(rowA).toBeVisible();
  const input = page.locator("#prompt-input");
  const chips = page.locator("#attachments .attachment-chip");

  await rowA.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Chat A");
  await input.fill("draft A");
  await page.locator("#file-input").setInputFiles({
    name: "a.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("a"),
  });
  await expect(chips).toHaveCount(1);

  await rowB.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Chat B");
  await expect(input).toHaveValue("");
  await expect(chips).toHaveCount(0);
  await input.fill("draft B");

  await rowA.locator(".session-item").click();
  await expect(input).toHaveValue("draft A");
  await expect(chips).toHaveCount(1);

  await rowB.locator(".session-item").click();
  await expect(input).toHaveValue("draft B");

  await rowA.locator(".session-delete").click();
  await expect(rowA.locator(".inline-confirm")).toBeVisible();
  await rowA.locator(".inline-confirm-confirm").click();
  await expect(rowA).toHaveCount(0);
  await expect(input).toHaveValue("draft B");
  await expect(chips).toHaveCount(0);
});
