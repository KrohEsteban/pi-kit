import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, signIn, test } from "../fixtures.js";

test("opens structured paginated history without spawning Pi and loads earlier messages", async ({ page, app }) => {
  const chat = await app.createChat("History chat");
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
  const pushMessage = (role: string, message: Record<string, unknown>): string => {
    const id = `e${index}`;
    index += 1;
    records.push({
      type: "message",
      id,
      parentId,
      timestamp: new Date(Date.UTC(2026, 11, 14, 12, 0, index)).toISOString(),
      message,
    });
    parentId = id;
    return id;
  };
  for (let item = 0; item < 28; item += 1) {
    pushMessage(item % 2 === 0 ? "user" : "assistant", {
      role: item % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `history message ${item}` }],
    });
  }
  const assistantId = pushMessage("assistant", {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "history reasoning" },
      { type: "text", text: "history answer" },
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
    ],
  });
  const resultId = `e${index}`;
  index += 1;
  records.push({
    type: "message",
    id: resultId,
    parentId: assistantId,
    timestamp: "2026-12-14T12:00:40.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "file body" }],
      isError: false,
    },
  });
  const compactionId = `e${index}`;
  index += 1;
  records.push({
    type: "compaction",
    id: compactionId,
    parentId: resultId,
    timestamp: "2026-12-14T12:00:41.000Z",
    summary: "older context summary",
    firstKeptEntryId: resultId,
    tokensBefore: 100,
  });
  const finalId = `e${index}`;
  records.push({
    type: "message",
    id: finalId,
    parentId: compactionId,
    timestamp: "2026-12-14T12:00:42.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "final history answer" }] },
  });
  writeFileSync(
    join(directory, `${chat.id}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );

  await signIn(page, app);
  expect(app.piPidCount()).toBe(0);
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toBeVisible();
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("History chat");

  await expect(page.locator("#messages .message-text").last()).toContainText("final history answer");
  const thinking = page.locator(".thinking-panel");
  await expect(thinking).toHaveCount(1);
  expect(await thinking.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await thinking.locator("summary").click();
  expect(await thinking.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
  await expect(thinking.locator(".thinking-text")).toHaveText("history reasoning");
  await thinking.locator(".activity-close").click();
  expect(await thinking.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(thinking.locator("summary")).toBeFocused();

  const toolCard = page.locator(".tool-card");
  await expect(toolCard).toHaveCount(1);
  expect(await toolCard.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(toolCard).toHaveAttribute("data-status", "done");
  await expect(toolCard.locator(".tool-status")).toHaveText("Done");
  await expect(toolCard.locator(".tool-header strong")).toHaveText("read");
  await expect(toolCard.locator(".tool-label")).toHaveText("Tool");
  await expect(toolCard.locator(".tool-args")).toHaveText("{\n  \"path\": \"README.md\"\n}");
  const toolMarker = () => toolCard.locator(".tool-header").evaluate((element) => {
    const style = getComputedStyle(element, "::before");
    return { content: style.content, transform: style.transform };
  });
  const closedMarker = await toolMarker();
  expect(closedMarker.content).not.toBe("none");
  expect(closedMarker.transform).not.toBe("none");
  await toolCard.locator("summary").first().click();
  await expect.poll(async () => (await toolMarker()).transform).not.toBe(closedMarker.transform);
  expect(await toolCard.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
  await expect(toolCard.locator(".tool-output .tool-section-label")).toHaveText("Output");
  await expect(toolCard.locator(".tool-output pre")).toHaveText("file body");
  await toolCard.locator(".activity-close").click();
  expect(await toolCard.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(toolCard.locator("summary")).toBeFocused();

  const compaction = page.locator(".history-compaction");
  await expect(compaction).toHaveCount(1);
  expect(await compaction.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(compaction.locator("summary")).toHaveText("Compaction");
  await expect(compaction.locator(".compaction-summary")).toHaveText("older context summary");

  const loadOlder = page.locator("#load-older");
  await expect(loadOlder).toBeVisible();
  await expect(loadOlder).toHaveText("Load earlier messages");
  // Opening history must not spawn Pi.
  expect(app.piPidCount()).toBe(0);

  await loadOlder.click();
  await expect(page.locator("#messages .message-text").first()).toContainText("history message 0");
  await expect(page.locator("#messages .message-text", { hasText: "history message 0" })).toBeVisible();
  await expect(loadOlder).toBeHidden();
  // Loading earlier pages must not spawn Pi.
  expect(app.piPidCount()).toBe(0);
});

test("renders seeded notices once chronologically across reload, switch, resync, and older pages without spawning Pi", async ({ page, app }) => {
  const chatA = await app.createChat("Notices chat");
  const chatB = await app.createChat("Other notices chat");
  const at = (second: number, millisecond = 0): string => (
    new Date(Date.UTC(2026, 11, 14, 12, 0, second, millisecond)).toISOString()
  );
  const messageSeeds = Array.from({ length: 36 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `notice timeline message ${index}`,
    timestamp: at(index + 1),
  }));
  await app.writeHistory(chatA.id, messageSeeds);
  await app.writeHistory(chatB.id, [
    { role: "user", text: "chat B message", timestamp: at(2) },
  ]);
  app.seedNotices(chatA.id, [
    {
      id: "notice-early",
      createdAt: at(6, 500),
      level: "info",
      title: "Early notice",
      body: "Before message 6",
      operationId: "op-early",
    },
    {
      id: "notice-late",
      createdAt: at(32, 500),
      level: "warning",
      title: "Late notice",
      body: "Between message 31 and 32",
      operationId: "op-late",
    },
  ]);
  app.seedNotices(chatB.id, [
    {
      id: "notice-b",
      createdAt: at(1),
      level: "info",
      title: "Chat B notice",
      body: "Only for B",
      operationId: "op-b",
    },
  ]);

  const noticeIds = async (): Promise<Array<string | null>> => page.locator("#messages .notice").evaluateAll((elements) => (
    elements.map((element) => element.getAttribute("data-notice-id"))
  ));
  const renderedTimeline = async (): Promise<string[]> => page.locator("#messages > *").evaluateAll((elements) => (
    elements.map((element) => {
      if (element.classList.contains("notice")) return `notice:${element.getAttribute("data-notice-id")}`;
      const text = element.querySelector(".message-text")?.textContent ?? "";
      const match = /notice timeline message (\d+)/.exec(text);
      if (match !== null) return `message:${match[1]}`;
      return `other:${element.className}`;
    })
  ));

  await signIn(page, app);
  expect(app.piPidCount()).toBe(0);
  const rowA = page.locator(`#session-list .session-row[data-session-id="${chatA.id}"]`);
  await expect(rowA).toBeVisible();
  await rowA.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Notices chat");
  await expect(page.locator("#messages .message-text").last()).toContainText("notice timeline message 35");
  await expect(page.locator("#messages .notice")).toHaveCount(1);
  expect(await noticeIds()).toEqual(["notice-late"]);
  const initialOrder = await renderedTimeline();
  expect(initialOrder.indexOf("notice:notice-late")).toBeGreaterThan(initialOrder.indexOf("message:31"));
  expect(initialOrder.indexOf("notice:notice-late")).toBeLessThan(initialOrder.indexOf("message:32"));
  expect(app.piPidCount()).toBe(0);

  await page.reload();
  await expect(page.locator("#chat-title")).toHaveText("Notices chat");
  await expect(page.locator("#messages .message-text").last()).toContainText("notice timeline message 35");
  await expect(page.locator("#messages .notice")).toHaveCount(1);
  expect(await noticeIds()).toEqual(["notice-late"]);
  const reloadedOrder = await renderedTimeline();
  expect(reloadedOrder.indexOf("notice:notice-late")).toBeGreaterThan(reloadedOrder.indexOf("message:31"));
  expect(reloadedOrder.indexOf("notice:notice-late")).toBeLessThan(reloadedOrder.indexOf("message:32"));
  expect(app.piPidCount()).toBe(0);

  const rowB = page.locator(`#session-list .session-row[data-session-id="${chatB.id}"]`);
  await rowB.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Other notices chat");
  await expect(page.locator("#messages .notice")).toHaveCount(1);
  expect(await noticeIds()).toEqual(["notice-b"]);
  await rowA.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Notices chat");
  await expect(page.locator("#messages .notice")).toHaveCount(1);
  expect(await noticeIds()).toEqual(["notice-late"]);

  await app.writeHistory(chatA.id, [
    ...messageSeeds,
    { role: "assistant", text: "resynced after reconnect", timestamp: at(37) },
  ]);
  await expect.poll(() => app.activeEventStreams()).toBeGreaterThan(0);
  expect(app.cutEvents()).toBeGreaterThan(0);
  await expect(page.locator("#connection-error")).toBeVisible();
  await expect(page.locator("#connection-error")).toBeHidden();
  await expect(page.locator("#messages .message-text").last()).toContainText("resynced after reconnect");
  await expect(page.locator("#messages .notice")).toHaveCount(1);
  expect(await noticeIds()).toEqual(["notice-late"]);
  const resyncedOrder = await renderedTimeline();
  expect(resyncedOrder.indexOf("notice:notice-late")).toBeGreaterThan(resyncedOrder.indexOf("message:31"));
  expect(resyncedOrder.indexOf("notice:notice-late")).toBeLessThan(resyncedOrder.indexOf("message:32"));
  expect(app.piPidCount()).toBe(0);

  const loadOlder = page.locator("#load-older");
  await expect(loadOlder).toBeVisible();
  await loadOlder.click();
  await expect(page.locator("#messages .message-text").first()).toContainText("notice timeline message 0");
  await expect(page.locator("#messages .notice")).toHaveCount(2);
  expect(await noticeIds()).toEqual(["notice-early", "notice-late"]);
  const olderOrder = await renderedTimeline();
  expect(olderOrder.indexOf("notice:notice-early")).toBeGreaterThan(olderOrder.indexOf("message:5"));
  expect(olderOrder.indexOf("notice:notice-early")).toBeLessThan(olderOrder.indexOf("message:6"));
  expect(olderOrder.indexOf("notice:notice-late")).toBeGreaterThan(olderOrder.indexOf("message:31"));
  expect(olderOrder.indexOf("notice:notice-late")).toBeLessThan(olderOrder.indexOf("message:32"));
  await expect(loadOlder).toBeHidden();
  expect(app.piPidCount()).toBe(0);
});

test("preserves the anchor message viewport offset when prepending older history pages", async ({ page, app }) => {
  const chat = await app.createChat("Scroll history chat");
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
  for (let item = 0; item < 75; item += 1) {
    const id = `scroll-${item}`;
    records.push({
      type: "message",
      id,
      parentId,
      timestamp: new Date(Date.UTC(2026, 11, 14, 12, 0, item)).toISOString(),
      message: {
        role: item % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `scroll message ${item}` }],
      },
    });
    parentId = id;
  }
  writeFileSync(
    join(directory, `${chat.id}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );

  await signIn(page, app);
  expect(app.piPidCount()).toBe(0);
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toBeVisible();
  await row.locator(".session-item").click();
  await expect(page.locator("#messages .message-text").last()).toContainText("scroll message 74");
  const loadOlder = page.locator("#load-older");
  await expect(loadOlder).toBeVisible();

  const anchorText = "scroll message 45";
  // Measure the same .message article in both snapshots; .message-text sits below the
  // message header and would shift the measured viewport offset by the header height.
  const anchor = page.locator("#messages .message", { hasText: anchorText });
  await expect(anchor).toHaveCount(1);
  const offsetBefore = await page.evaluate(async (text) => {
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    const container = document.querySelector<HTMLElement>("#messages");
    if (container === null) throw new Error("missing #messages");
    const target = [...container.querySelectorAll<HTMLElement>(".message")]
      .find((element) => element.textContent?.includes(text));
    if (target === undefined) throw new Error("missing anchor message");
    container.scrollTop = 10;
    const offset = target.getBoundingClientRect().top - container.getBoundingClientRect().top;
    // Scrolling near the top auto-loads the next older page without clicking the button.
    container.dispatchEvent(new Event("scroll"));
    return offset;
  }, anchorText);
  const viewportHeight = await page.locator("#messages").evaluate((element) => (element as HTMLElement).clientHeight);
  expect(offsetBefore).toBeGreaterThan(0);
  expect(offsetBefore).toBeLessThan(viewportHeight);

  const viewportOffset = () => anchor.evaluate((element) => {
    const container = element.closest<HTMLElement>("#messages");
    if (container === null) throw new Error("missing #messages");
    return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
  });

  await expect(page.locator("#messages .message-text").first()).toContainText("scroll message 15");
  const autoLoadedOffset = await viewportOffset();
  expect(Math.abs(autoLoadedOffset - offsetBefore), JSON.stringify({ offsetBefore, autoLoadedOffset })).toBeLessThanOrEqual(2);
  await expect(loadOlder).toBeVisible();
  const renderedAfterAuto = await page.locator("#messages .message").count();
  expect(renderedAfterAuto).toBe(60);
  expect(app.piPidCount()).toBe(0);

  // The manual fallback button still loads the final page and hides at exhaustion.
  await loadOlder.click();
  await expect(page.locator("#messages .message-text").first()).toContainText("scroll message 0");
  expect(Math.abs((await viewportOffset()) - offsetBefore)).toBeLessThanOrEqual(2);
  await expect(loadOlder).toBeHidden();
  await expect(page.locator("#messages .message")).toHaveCount(75);
  expect(app.piPidCount()).toBe(0);
});

test("failed earlier history loads surface an alert near the control, keep jump-latest hidden, and retry", async ({ page, app }) => {
  const chat = await app.createChat("Failed older page");
  await app.writeHistory(chat.id, Array.from({ length: 45 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `failed older message ${index}`,
  })));
  await signIn(page, app);
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toBeVisible();
  await row.locator(".session-item").click();
  await expect(page.locator("#chat-title")).toHaveText("Failed older page");
  await expect(page.locator("#messages .message-text").last()).toContainText("failed older message 44");

  const loadOlder = page.locator("#load-older");
  const historyError = page.locator("#history-error");
  await expect(loadOlder).toBeVisible();
  await expect(historyError).toBeHidden();

  let cursorRequests = 0;
  const routePattern = new RegExp(`/api/sessions/${chat.id}\\?limit=30&cursor=`);
  await page.route(routePattern, async (route) => {
    cursorRequests += 1;
    if (cursorRequests === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ notices: [] }),
      });
      return;
    }
    await route.continue();
  });

  await page.locator("#messages").evaluate((element) => {
    const container = element as HTMLElement;
    container.scrollTop = 0;
    container.dispatchEvent(new Event("scroll"));
  });
  await expect(historyError).toBeVisible();
  await expect(historyError).toHaveText("Could not load earlier messages. Try again.");
  await expect(historyError).toHaveAttribute("role", "alert");
  await expect(page.locator("#jump-latest")).toBeHidden();
  await expect(page.locator("#messages .message-error")).toHaveCount(0);
  await expect(page.locator("#messages .message-text").first()).toContainText("failed older message 15");
  await expect(loadOlder).toBeVisible();
  await expect(loadOlder).toBeEnabled();
  await expect(loadOlder).toHaveAttribute("aria-busy", "false");
  expect(await page.locator("#messages").evaluate((element) => (element as HTMLElement).scrollTop))
    .toBeLessThanOrEqual(1);

  await loadOlder.click();
  await expect(historyError).toBeHidden();
  await expect(page.locator("#messages .message-text").first()).toContainText("failed older message 0");
  await expect(loadOlder).toBeHidden();
  await expect(page.locator("#jump-latest")).toBeHidden();
  expect(app.piPidCount()).toBe(0);
  await page.unroute(routePattern);
});
