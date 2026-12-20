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
  await expect(page.locator(".thinking-panel")).toHaveCount(1);
  expect(await page.locator(".thinking-panel").evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(page.locator(".thinking-panel .thinking-text")).toHaveText("history reasoning");
  const toolCard = page.locator(".tool-card");
  await expect(toolCard).toHaveAttribute("data-status", "done");
  await expect(toolCard.locator(".tool-status")).toHaveText("Done");
  await expect(toolCard.locator(".tool-output pre")).toHaveText("file body");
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

  const anchorText = "scroll message 60";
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
    const offset = target.getBoundingClientRect().top - container.getBoundingClientRect().top;
    const targetTop = container.scrollTop + offset - container.clientHeight / 2;
    container.scrollTo({ top: targetTop, behavior: "instant" });
    return target.getBoundingClientRect().top - container.getBoundingClientRect().top;
  }, anchorText);
  const viewportHeight = await page.locator("#messages").evaluate((element) => (element as HTMLElement).clientHeight);
  expect(offsetBefore).toBeGreaterThan(0);
  expect(offsetBefore).toBeLessThan(viewportHeight);

  const viewportOffset = () => anchor.evaluate((element) => {
    const container = element.closest<HTMLElement>("#messages");
    if (container === null) throw new Error("missing #messages");
    return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
  });

  const layoutMetrics = (text: string) => page.locator("#messages").evaluate((element, anchorText) => {
    const container = element as HTMLElement;
    const children = [...container.children] as HTMLElement[];
    const index = children.findIndex((child) => child.textContent?.includes(anchorText));
    const heights = children.map((child) => child.getBoundingClientRect().height);
    return {
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      count: children.length,
      index,
      aboveHeight: heights.slice(0, index).reduce((sum, value) => sum + value, 0),
      totalHeight: heights.reduce((sum, value) => sum + value, 0),
      first: children[0]?.textContent?.slice(-20),
      anchor: children[index]?.textContent?.slice(-20),
    };
  }, text);
  const beforeMetrics = await layoutMetrics(anchorText);
  await loadOlder.click();
  await expect(page.locator("#messages .message-text").first()).toContainText("scroll message 15");
  const afterOffset = await viewportOffset();
  const afterMetrics = await layoutMetrics(anchorText);
  expect(Math.abs(afterOffset - offsetBefore), JSON.stringify({ offsetBefore, afterOffset, beforeMetrics, afterMetrics })).toBeLessThanOrEqual(2);
  await expect(loadOlder).toBeVisible();
  expect(app.piPidCount()).toBe(0);

  await loadOlder.click();
  await expect(page.locator("#messages .message-text").first()).toContainText("scroll message 0");
  expect(Math.abs((await viewportOffset()) - offsetBefore)).toBeLessThanOrEqual(2);
  await expect(loadOlder).toBeHidden();
  expect(app.piPidCount()).toBe(0);
});
