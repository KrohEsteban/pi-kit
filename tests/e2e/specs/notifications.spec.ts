import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";
import type { Stack } from "../support/stack.js";

type NotificationLevel = "info" | "warning" | "error";

interface SeedNotification {
  id: string;
  createdAt: string;
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref: string | null;
  readAt: string | null;
}

const SEED_COUNT = 75;
const SEED_BASE_MS = Date.UTC(2026, 11, 14, 12, 0, 0);

function buildSeedNotifications(count = SEED_COUNT): SeedNotification[] {
  const rows: SeedNotification[] = [];
  for (let index = 0; index < count; index += 1) {
    const createdAt = new Date(SEED_BASE_MS - index * 1000).toISOString();
    let level: NotificationLevel = index % 3 === 0 ? "info" : index % 3 === 1 ? "warning" : "error";
    let source = [
      "dream",
      "backup",
      "update",
      "job",
      "orchestrator",
      "chat",
      "memory",
      "retention",
      "engine",
      "cron",
      "mystery",
    ][index % 11] ?? "chat";
    let title = `Seed notification ${index}`;
    let ref: string | null = index % 2 === 0 ? "/operations" : null;
    let readAt: string | null = index >= 6 && index % 5 === 0
      ? new Date(SEED_BASE_MS + 60_000).toISOString()
      : null;
    if (index === 0) {
      level = "info";
      source = "dream";
      title = "Dream completed";
      ref = "/operations";
    } else if (index === 1) {
      level = "info";
      source = "backup";
      title = "Backup completed";
      ref = "/operations";
    } else if (index === 2) {
      level = "info";
      source = "update";
      title = "Host update succeeded";
      ref = "/operations";
    } else if (index === 3) {
      level = "info";
      source = "job";
      title = "Job succeeded: Nightly report";
      ref = "/?chat=chat-1";
    } else if (index === 4) {
      level = "warning";
      source = "update";
      title = "Host update interrupted";
      ref = "/operations";
    } else if (index === 5) {
      level = "error";
      source = "dream";
      title = "Dream run failed";
      ref = "/operations";
    }
    rows.push({
      id: `seed-notification-${index}`,
      createdAt,
      level,
      source,
      title,
      body: `Seed body ${index} for notification centre coverage.`,
      ref,
      readAt,
    });
  }
  return rows;
}

function insertNotifications(home: string, rows: SeedNotification[]): void {
  const database = new DatabaseSync(join(home, "state", "pi-kit.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    const insert = database.prepare(
      "INSERT OR REPLACE INTO notifications (id, created_at, level, source, title, body, ref, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(
        row.id,
        row.createdAt,
        row.level,
        row.source,
        row.title,
        row.body,
        row.ref,
        row.readAt,
      );
    }
  } finally {
    database.close();
  }
}

function insertOneNotification(home: string, row: SeedNotification): void {
  insertNotifications(home, [row]);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

async function expectCardIdsUnique(page: Page, expectedCount: number): Promise<void> {
  await expect(page.locator(".notification-card")).toHaveCount(expectedCount);
  const uniqueCount = await page.locator(".notification-card").evaluateAll((cards) => new Set(
    cards.map((card) => (card as HTMLElement).dataset.notificationId ?? ""),
  ).size);
  expect(uniqueCount).toBe(expectedCount);
}

test("notification centre pages through 75 records, shows producer entries, and hides load-more at the end", async ({ page, app }) => {
  await signIn(page, app);
  const rows = buildSeedNotifications();
  insertNotifications(app.home, rows);
  const unreadTotal = rows.filter((row) => row.readAt === null).length;

  await page.goto(`${app.webUrl}/notifications`);
  await expect(page.locator("#notifications-unread-count")).toHaveText(`${unreadTotal} unread`);
  await expectCardIdsUnique(page, 50);
  await expect(page.locator(".notification-card").first()).toHaveAttribute(
    "data-notification-id",
    "seed-notification-0",
  );
  for (const title of [
    "Dream completed",
    "Backup completed",
    "Host update succeeded",
    "Job succeeded: Nightly report",
  ]) {
    await expect(page.locator(".notification-title", { hasText: title })).toHaveCount(1);
  }
  await expect(page.locator('[data-notification-id="seed-notification-5"] .notification-source')).toHaveText("dream");
  await expect(page.locator('[data-notification-id="seed-notification-5"] .notification-level')).toHaveText("Error");
  await expect(page.locator('[data-notification-id="seed-notification-5"]')).toHaveAttribute("data-source", "dream");
  await expect(page.locator('[data-notification-id="seed-notification-5"]')).toHaveAttribute("data-level", "error");
  await expect(page.locator('[data-notification-id="seed-notification-3"]')).toHaveAttribute("data-source", "job");
  await expect(page.locator('[data-notification-id="seed-notification-3"]')).toHaveAttribute("data-level", "info");
  const cardStateStyle = await page.locator(".notification-card .notification-state").first().evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      borderStyle: style.borderTopStyle,
      paddingTop: style.paddingTop,
      backgroundColor: style.backgroundColor,
    };
  });
  expect(cardStateStyle.borderStyle).toBe("none");
  expect(cardStateStyle.paddingTop).toBe("0px");
  expect(cardStateStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");

  const sourceIdentity = await page.evaluate(() => {
    const read = (source: string) => {
      const card = document.querySelector<HTMLElement>(`.notification-card[data-source="${source}"]`);
      if (!card) throw new Error(`missing notification source ${source}`);
      const badge = card.querySelector<HTMLElement>(".notification-source");
      const levelBadge = card.querySelector<HTMLElement>(".notification-level");
      if (!badge || !levelBadge) throw new Error(`missing badges for ${source}`);
      const style = getComputedStyle(card);
      return {
        badgeColor: getComputedStyle(badge).color,
        borderLeft: style.borderLeftColor,
        borderTop: style.borderTopColor,
        text: badge.textContent,
        ariaLabel: badge.getAttribute("aria-label"),
        levelText: levelBadge.textContent,
      };
    };
    return {
      job: read("job"),
      cron: read("cron"),
      dream: read("dream"),
      update: read("update"),
      memory: read("memory"),
      backup: read("backup"),
      retention: read("retention"),
      orchestrator: read("orchestrator"),
      engine: read("engine"),
      unknown: read("chat"),
    };
  });
  const distinctSources = [
    "job",
    "dream",
    "update",
    "memory",
    "backup",
    "retention",
    "orchestrator",
  ] as const;
  expect(new Set(distinctSources.map((source) => sourceIdentity[source].badgeColor)).size).toBe(
    distinctSources.length,
  );
  expect(sourceIdentity.cron.badgeColor).toBe(sourceIdentity.job.badgeColor);
  expect(sourceIdentity.unknown.badgeColor).toBe(sourceIdentity.engine.badgeColor);
  expect(sourceIdentity.job.badgeColor).not.toBe(sourceIdentity.unknown.badgeColor);
  expect(sourceIdentity.job.borderTop).not.toBe(sourceIdentity.unknown.borderTop);
  expect(sourceIdentity.job.text).toBe("job");
  expect(sourceIdentity.job.ariaLabel).toBe("Source: job");
  expect(sourceIdentity.job.levelText).toBe("Info");

  const jobError = await page.locator('.notification-card[data-source="job"][data-level="error"]').first().evaluate((node) => {
    const card = node as HTMLElement;
    const badge = card.querySelector<HTMLElement>(".notification-source");
    if (!badge) throw new Error("missing job error source badge");
    return {
      badgeColor: getComputedStyle(badge).color,
      borderLeft: getComputedStyle(card).borderLeftColor,
    };
  });
  expect(jobError.badgeColor).toBe(sourceIdentity.job.badgeColor);
  expect(jobError.borderLeft).not.toBe(sourceIdentity.job.borderLeft);

  const loadMore = page.locator("#load-more-notifications");
  await expect(loadMore).toBeVisible();
  await expect(loadMore).toHaveAttribute("aria-controls", "notifications-list");
  await expect(loadMore).toHaveAttribute("aria-busy", "false");
  await loadMore.click();
  await expectCardIdsUnique(page, 75);
  await expect(page.locator(".notification-card").last()).toHaveAttribute(
    "data-notification-id",
    "seed-notification-74",
  );
  await expect(loadMore).toBeHidden();
  await expect(page.locator("#notifications-list .notification-state.notifications-empty")).toHaveCount(0);
});

test("live polling picks up an out-of-process insert within 10s, preserves filters, and never duplicates cards", async ({ page, app }) => {
  await signIn(page, app);
  const rows = buildSeedNotifications();
  insertNotifications(app.home, rows);
  const infoUnread = rows.filter((row) => row.level === "info" && row.readAt === null).length;

  await page.goto(`${app.webUrl}/notifications`);
  await page.locator("#level-filter").selectOption("info");
  await page.locator("#unread-filter").check();
  await expect(page.locator(".notification-card")).toHaveCount(infoUnread);
  await expect(page.locator("#level-filter")).toHaveValue("info");
  await expect(page.locator("#unread-filter")).toBeChecked();

  const liveRow: SeedNotification = {
    id: "live-out-of-process-1",
    createdAt: "2026-12-14T13:00:00.000Z",
    level: "info",
    source: "orchestrator",
    title: "Live out-of-process notification",
    body: "Inserted from a separate SQLite connection while the inbox is open.",
    ref: "/operations",
    readAt: null,
  };
  insertOneNotification(app.home, liveRow);

  const liveCard = page.locator('[data-notification-id="live-out-of-process-1"]');
  await expect(liveCard).toHaveCount(1, { timeout: 10_000 });
  await expect(liveCard.locator(".notification-title")).toHaveText("Live out-of-process notification");
  await expect(page.locator(".notification-card")).toHaveCount(infoUnread + 1);
  await expect(page.locator("#level-filter")).toHaveValue("info");
  await expect(page.locator("#unread-filter")).toBeChecked();

  await page.waitForTimeout(6_000);
  await expectCardIdsUnique(page, infoUnread + 1);
  await expect(liveCard).toHaveCount(1);
  await page.reload();
  await expect(page.locator('[data-notification-id="live-out-of-process-1"]')).toHaveCount(1);
  await page.locator("#level-filter").selectOption("info");
  await page.locator("#unread-filter").check();
  await expect(page.locator(".notification-card")).toHaveCount(infoUnread + 1);
  await expect(page.locator(".notification-card").first()).toHaveAttribute(
    "data-notification-id",
    "live-out-of-process-1",
  );
});

test("level and unread filters compose, reset pagination safely, and show filtered empty states", async ({ page, app }) => {
  await signIn(page, app);
  const rows = buildSeedNotifications();
  insertNotifications(app.home, rows);
  const errorRows = rows.filter((row) => row.level === "error");
  const errorUnreadRows = errorRows.filter((row) => row.readAt === null);
  const warningUnreadRows = rows.filter((row) => row.level === "warning" && row.readAt === null);

  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/notifications")) requests.push(request.url());
  });

  await page.goto(`${app.webUrl}/notifications`);
  await expectCardIdsUnique(page, 50);
  await page.locator("#load-more-notifications").click();
  await expectCardIdsUnique(page, 75);

  await page.locator("#level-filter").selectOption("error");
  await expect(page.locator(".notification-card")).toHaveCount(errorRows.length);
  await expect(page.locator('.notification-card[data-level="error"]')).toHaveCount(errorRows.length);
  await expect(page.locator("#load-more-notifications")).toBeHidden();
  await expect(page.locator("#mark-all-read")).toHaveText("Mark filtered as read");
  await expect(page.locator("#mark-all-scope")).toContainText("active level and unread filters");

  await page.locator("#unread-filter").check();
  await expect(page.locator(".notification-card")).toHaveCount(errorUnreadRows.length);
  expect(requests.some((url) => url.includes("/api/notifications?level=error&unread=1&limit=50"))).toBe(true);

  await page.locator("#unread-filter").uncheck();
  await page.locator("#level-filter").selectOption("warning");
  await expect(page.locator(".notification-card")).toHaveCount(
    rows.filter((row) => row.level === "warning").length,
  );
  await expect(page.locator("#unread-filter")).not.toBeChecked();
  await page.locator("#unread-filter").check();
  await expect(page.locator(".notification-card")).toHaveCount(warningUnreadRows.length);
  expect(requests.some((url) => url.includes("/api/notifications?level=warning&unread=1&limit=50"))).toBe(true);

  await page.locator("#level-filter").selectOption("");
  await page.locator("#unread-filter").uncheck();
  await expectCardIdsUnique(page, 50);
  await expect(page.locator("#mark-all-read")).toHaveText("Mark all as read");
  await expect(page.locator("#mark-all-scope")).toContainText("Marks all unread notifications");
});

test("mark-one, filtered mark-all scope, global mark-all, and unread counts persist across reloads", async ({ page, app }) => {
  await signIn(page, app);
  const rows = buildSeedNotifications();
  insertNotifications(app.home, rows);
  const initialUnread = rows.filter((row) => row.readAt === null).length;
  const warningUnread = rows.filter((row) => row.level === "warning" && row.readAt === null).length;

  await page.goto(`${app.webUrl}/notifications`);
  await expect(page.locator("#notifications-unread-count")).toHaveText(`${initialUnread} unread`);
  await expect(page.locator('[data-notification-id="seed-notification-0"]')).toHaveCount(1);

  const firstCard = page.locator('[data-notification-id="seed-notification-0"]');
  await expect(firstCard).toHaveAttribute("data-read", "false");
  await firstCard.getByRole("button", { name: "Mark as read" }).click();
  await expect(firstCard).toHaveAttribute("data-read", "true");
  await expect(firstCard).toHaveAttribute("data-source", "dream");
  await expect(firstCard).toHaveAttribute("data-level", "info");
  await expect(firstCard.locator(".notification-source")).toHaveText("dream");
  await expect(firstCard.locator(".notification-level")).toHaveText("Info");
  await expect(firstCard.locator(".notification-state")).toHaveText("Read");
  await expect(firstCard.getByRole("button", { name: "Mark as read" })).toHaveCount(0);
  await expect(page.locator("#notifications-unread-count")).toHaveText(`${initialUnread - 1} unread`);

  await page.locator("#level-filter").selectOption("warning");
  await page.locator("#unread-filter").check();
  await expect(page.locator(".notification-card")).toHaveCount(warningUnread);
  await expect(page.locator("#mark-all-read")).toHaveText("Mark filtered as read");
  await expect(page.locator("#mark-all-scope")).toContainText("Marks only unread notifications");
  await page.locator("#mark-all-read").click();

  await expect(page.locator(".notification-card")).toHaveCount(0);
  const emptyState = page.locator("#notifications-list .notification-state");
  await expect(emptyState).toHaveText("No notifications match these filters.");
  const emptyStateStyle = await emptyState.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      borderStyle: style.borderTopStyle,
      paddingTop: style.paddingTop,
      backgroundColor: style.backgroundColor,
    };
  });
  expect(emptyStateStyle.borderStyle).toBe("dashed");
  expect(emptyStateStyle.paddingTop).not.toBe("0px");
  expect(emptyStateStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  const unreadAfterFiltered = initialUnread - 1 - warningUnread;
  await expect(page.locator("#notifications-unread-count")).toHaveText(`${unreadAfterFiltered} unread`);

  await page.locator("#level-filter").selectOption("");
  await expect(page.locator(".notification-card")).toHaveCount(unreadAfterFiltered);
  await expect(page.locator('[data-notification-id="seed-notification-5"]')).toHaveAttribute("data-read", "false");
  await expect(page.locator('[data-notification-id="seed-notification-0"]')).toHaveCount(0);

  await page.locator("#unread-filter").uncheck();
  await expectCardIdsUnique(page, 50);
  await expect(page.locator('[data-notification-id="seed-notification-4"]')).toHaveAttribute("data-read", "true");
  await expect(page.locator("#mark-all-read")).toHaveText("Mark all as read");

  await page.locator("#mark-all-read").click();
  await expect(page.locator("#notifications-unread-count")).toHaveText("0 unread");
  await expect(page.locator("#mark-all-read")).toBeDisabled();
  await expect(page.locator('[data-notification-id="seed-notification-5"]')).toHaveAttribute("data-read", "true");
  await expectCardIdsUnique(page, 50);

  await page.reload();
  await expect(page.locator("#notifications-unread-count")).toHaveText("0 unread");
  await expectCardIdsUnique(page, 50);
  await expect(page.locator(".notification-card").first()).toHaveAttribute("data-read", "true");
  await expect(page.locator("#mark-all-read")).toBeDisabled();
});

test("notification centre controls are accessible and avoid horizontal overflow at 320, 390, 768, and 1280", async ({ page, app }) => {
  await signIn(page, app);
  const rows = buildSeedNotifications(60);
  insertNotifications(app.home, rows);

  await page.goto(`${app.webUrl}/notifications`);
  await expect(page.locator("#notifications-unread-count")).not.toHaveText("");
  await expect(page.locator('label[for="unread-filter"]')).toBeVisible();
  await expect(page.locator("#mark-all-read")).toHaveAttribute("aria-describedby", "mark-all-scope");
  await expect(page.locator("#load-more-notifications")).toHaveAttribute("aria-controls", "notifications-list");

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
    await page.goto(`${app.webUrl}/notifications`);
    await expect(page.locator(".notification-card")).toHaveCount(50);
    await expectNoHorizontalOverflow(page);
    await expect(page.locator("#notifications-unread-count")).toBeVisible();
    await expect(page.locator("#mark-all-scope")).toBeVisible();
    await expect(page.locator("#unread-filter")).toBeVisible();
    await expect(page.locator("#load-more-notifications")).toBeVisible();
    const metrics = await page.evaluate(() => {
      const select = document.querySelector<HTMLElement>("#level-filter");
      const toggle = document.querySelector<HTMLElement>('label[for="unread-filter"]');
      const refresh = document.querySelector<HTMLElement>("#refresh-notifications");
      const markAll = document.querySelector<HTMLElement>("#mark-all-read");
      const loadMore = document.querySelector<HTMLElement>("#load-more-notifications");
      if (!select || !toggle || !refresh || !markAll || !loadMore) {
        throw new Error("missing notification controls");
      }
      return {
        selectHeight: select.getBoundingClientRect().height,
        toggleHeight: toggle.getBoundingClientRect().height,
        refreshHeight: refresh.getBoundingClientRect().height,
        markAllHeight: markAll.getBoundingClientRect().height,
        loadMoreHeight: loadMore.getBoundingClientRect().height,
        viewport: window.innerWidth,
      };
    });
    if (width < 768) {
      expect(metrics.selectHeight).toBeGreaterThanOrEqual(43.5);
      expect(metrics.toggleHeight).toBeGreaterThanOrEqual(43.5);
      expect(metrics.refreshHeight).toBeGreaterThanOrEqual(43.5);
      expect(metrics.markAllHeight).toBeGreaterThanOrEqual(43.5);
      expect(metrics.loadMoreHeight).toBeGreaterThanOrEqual(43.5);
    }
  }
});
