import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";

const READY_ID = "11111111-1111-4111-8111-111111111111";
const DRAFT_ID = "22222222-2222-4222-8222-222222222222";
const READY_BRIEF = [
  "# Ready durable task",
  "",
  "## Objective",
  "",
  "Keep task metadata durable.",
  "",
  "See [unsafe](javascript:alert(1)) and [safe](https://example.test/docs).",
  "",
].join("\n");

function taskRecord(ready: boolean): Record<string, unknown> {
  const id = ready ? READY_ID : DRAFT_ID;
  return {
    version: 1,
    id,
    title: ready ? "Ready durable task" : "Draft durable task",
    directory: ready ? "/projects/demo" : "/projects/draft",
    origin: ready ? { kind: "issue", ref: "#42" } : { kind: "manual" },
    status: ready ? "ready" : "draft",
    objective: ready ? "Keep task metadata durable." : "",
    acceptanceCriteria: ready ? ["Task survives reload."] : [],
    scope: { in: ready ? ["web UI"] : [], out: ready ? ["engine schema"] : [] },
    decisions: ready ? ["Render brief as safe markdown."] : [],
    threatModel: ready ? "Never inject task content as HTML." : "",
    verification: ready ? ["Run Playwright spec."] : [],
    deliverable: ready ? "Tasks page." : "",
    links: ready
      ? {
        pr: "https://example.test/pr/42",
        branch: "feature/tasks-ui",
        issueUrl: "javascript:alert(1)",
        chatIds: ["chat-1"],
      }
      : {},
    parentTaskId: ready ? DRAFT_ID : null,
    followups: ready ? [DRAFT_ID] : [],
    briefSha256: ready ? "a".repeat(64) : null,
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:05:00.000Z",
  };
}

function seedTasks(home: string): void {
  for (const ready of [true, false]) {
    const id = ready ? READY_ID : DRAFT_ID;
    const directory = join(home, "tasks", id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(directory, "task.json"),
      `${JSON.stringify(taskRecord(ready), null, 2)}\n`,
      { mode: 0o600 },
    );
    if (ready) {
      writeFileSync(join(directory, "brief.md"), READY_BRIEF, { mode: 0o600 });
    }
  }
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

test("tasks page covers empty state, seeded list/detail with frozen brief, safe links, and status persistence", async ({ page, app }) => {
  await signIn(page, app);
  await page.goto(`${app.webUrl}/tasks`);
  await expect(page.locator("#tasks-list .tasks-state.tasks-empty")).toHaveText("No tasks yet.");
  await expect(page.locator("#task-detail-empty")).toContainText("Select a task");

  seedTasks(app.home);
  await page.locator("#refresh-tasks").click();
  await expect(page.locator(".task-item")).toHaveCount(2);
  const readyItem = page.locator(`.task-item[data-task-id="${READY_ID}"]`);
  await expect(readyItem).toContainText("Ready durable task");
  await expect(readyItem.locator(".task-status")).toHaveText("Ready");
  await readyItem.click();

  await expect(page.locator("#task-detail-content")).toBeVisible();
  await expect(page.locator("#task-title")).toHaveText("Ready durable task");
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Ready");
  await expect(page.locator('#task-metadata dd[data-field="directory"]')).toContainText("/projects/demo");
  await expect(page.locator('#task-metadata dd[data-field="origin"]')).toContainText("Issue · #42");
  await expect(page.locator('#task-metadata dd[data-field="parentTaskId"]')).toContainText(DRAFT_ID);
  await expect(page.locator('#task-metadata dd[data-field="followups"]')).toContainText(DRAFT_ID);
  await expect(page.locator('#task-metadata dd[data-field="createdAt"] time')).toHaveAttribute(
    "datetime",
    "2026-12-14T12:00:00.000Z",
  );
  await expect(page.locator('#task-metadata dd[data-field="updatedAt"] time')).toHaveAttribute(
    "datetime",
    "2026-12-14T12:05:00.000Z",
  );

  await expect(page.locator("#task-brief h1")).toHaveText("Ready durable task");
  await expect(page.locator("#task-brief")).toContainText("Keep task metadata durable.");
  await expect(page.locator('#task-brief a[href^="javascript:"]')).toHaveCount(0);
  const briefSafe = page.locator("#task-brief a", { hasText: "safe" });
  await expect(briefSafe).toHaveAttribute("href", "https://example.test/docs");
  await expect(briefSafe).toHaveAttribute("target", "_blank");
  const briefRel = await briefSafe.getAttribute("rel");
  expect(briefRel).toContain("noopener");
  expect(briefRel).toContain("noreferrer");

  const prLink = page.locator('#task-links a.task-link-anchor', { hasText: "https://example.test/pr/42" });
  await expect(prLink).toHaveAttribute("href", "https://example.test/pr/42");
  await expect(prLink).toHaveAttribute("target", "_blank");
  const prRel = await prLink.getAttribute("rel");
  expect(prRel).toContain("noopener");
  expect(prRel).toContain("noreferrer");
  await expect(page.locator('#task-links a[href^="javascript:"]')).toHaveCount(0);
  await expect(page.locator("#task-links")).toContainText("javascript:alert(1)");
  await expect(page.locator("#task-links")).toContainText("feature/tasks-ui");

  await page.locator("#task-status-select").selectOption("done");
  await page.locator("#task-status-save").click();
  await expect(page.locator("#task-status-message")).toHaveText("Status updated.");
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Done");
  await expect(page.locator(`.task-item[data-task-id="${READY_ID}"] .task-status`)).toHaveText("Done");

  await page.reload();
  await expect(page.locator(`.task-item[data-task-id="${READY_ID}"] .task-status`)).toHaveText("Done");
  await page.locator(`.task-item[data-task-id="${READY_ID}"]`).click();
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Done");
  await expect(page.locator("#task-brief")).toContainText("Keep task metadata durable.");
});

test("selecting another task during a status save keeps the new task controls usable", async ({ page, app }) => {
  await signIn(page, app);
  seedTasks(app.home);
  await page.goto(`${app.webUrl}/tasks`);
  await expect(page.locator(".task-item")).toHaveCount(2);
  await page.locator(`.task-item[data-task-id="${READY_ID}"]`).click();
  await expect(page.locator("#task-title")).toHaveText("Ready durable task");
  await expect(page.locator("#task-status-save")).toBeEnabled();

  let releasePatch: () => void = () => undefined;
  const patchGate = new Promise<void>((resolvePromise) => {
    releasePatch = resolvePromise;
  });
  await page.route(`**/api/tasks/${READY_ID}`, async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    await patchGate;
    await route.continue();
  });

  const patchRequest = page.waitForRequest((request) => (
    request.method() === "PATCH" && request.url().endsWith(`/api/tasks/${READY_ID}`)
  ));
  await page.locator("#task-status-select").selectOption("done");
  await page.locator("#task-status-save").click();
  await patchRequest;

  await page.locator(`.task-item[data-task-id="${DRAFT_ID}"]`).click();
  await expect(page.locator("#task-title")).toHaveText("Draft durable task");
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Draft");

  releasePatch();
  await expect(page.locator(`.task-item[data-task-id="${READY_ID}"] .task-status`)).toHaveText("Done");
  await expect(page.locator("#task-title")).toHaveText("Draft durable task");
  await expect(page.locator("#task-status-select")).toBeEnabled();
  await expect(page.locator("#task-status-save")).toBeEnabled();
});

test.describe("background status failure", () => {
  test.use({ expectedConsoleErrors: [/Failed to load resource: .*\/api\/tasks\//] });

  test("announces a failed status PATCH while another task is selected and refreshes the list", async ({ page, app }) => {
    await signIn(page, app);
    seedTasks(app.home);
    await page.goto(`${app.webUrl}/tasks`);
    await expect(page.locator(".task-item")).toHaveCount(2);
    await page.locator(`.task-item[data-task-id="${READY_ID}"]`).click();
    await expect(page.locator("#task-title")).toHaveText("Ready durable task");
    await expect(page.locator("#task-status-save")).toBeEnabled();

    let releasePatch: () => void = () => undefined;
    const patchGate = new Promise<void>((resolvePromise) => {
      releasePatch = resolvePromise;
    });
    await page.route(`**/api/tasks/${READY_ID}`, async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }
      await patchGate;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          code: "invalid_task_transition",
          message: "Task cannot return to draft after leaving draft",
        }),
      });
    });

    const patchRequest = page.waitForRequest((request) => (
      request.method() === "PATCH" && request.url().endsWith(`/api/tasks/${READY_ID}`)
    ));
    await page.locator("#task-status-select").selectOption("done");
    await page.locator("#task-status-save").click();
    await patchRequest;

    await page.locator(`.task-item[data-task-id="${DRAFT_ID}"]`).click();
    await expect(page.locator("#task-title")).toHaveText("Draft durable task");
    await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Draft");

    releasePatch();
    await expect(page.locator("#tasks-status")).toHaveText(
      "The task cannot return to draft after leaving draft.",
    );
    await expect(page.locator("#task-detail-error")).toBeHidden();
    await expect(page.locator("#task-title")).toHaveText("Draft durable task");
    await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Draft");
    await expect(page.locator(`.task-item[data-task-id="${READY_ID}"] .task-status`)).toHaveText("Ready");
    await expect(page.locator("#task-status-select")).toBeEnabled();
    await expect(page.locator("#task-status-save")).toBeEnabled();
  });
});

test("tasks page stays within 320, 390, 768, and 1280 viewports without horizontal overflow", async ({ page, app }) => {
  await signIn(page, app);
  seedTasks(app.home);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
    await page.goto(`${app.webUrl}/tasks`);
    await expect(page.locator(".task-item")).toHaveCount(2);
    await page.locator(`.task-item[data-task-id="${READY_ID}"]`).click();
    await expect(page.locator("#task-detail-content")).toBeVisible();
    await expect(page.locator("#task-brief")).toContainText("Keep task metadata durable.");
    await expectNoHorizontalOverflow(page);
    const metrics = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(".tasks-panel");
      const item = document.querySelector<HTMLElement>(".task-item");
      const select = document.querySelector<HTMLElement>("#task-status-select");
      const save = document.querySelector<HTMLElement>("#task-status-save");
      if (!panel || !item || !select || !save) throw new Error("missing tasks layout elements");
      const panelRect = panel.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      return {
        panelLeft: panelRect.left,
        panelRight: panelRect.right,
        panelWidth: panelRect.width,
        itemLeft: itemRect.left,
        itemRight: itemRect.right,
        selectHeight: select.getBoundingClientRect().height,
        saveHeight: save.getBoundingClientRect().height,
        viewport: window.innerWidth,
      };
    });
    expect(metrics.panelLeft).toBeGreaterThanOrEqual(0);
    expect(metrics.panelRight).toBeLessThanOrEqual(metrics.viewport + 0.5);
    expect(metrics.itemLeft).toBeGreaterThanOrEqual(metrics.panelLeft - 0.5);
    expect(metrics.itemRight).toBeLessThanOrEqual(metrics.panelRight + 0.5);
    if (width < 768) {
      expect(metrics.selectHeight).toBeGreaterThanOrEqual(43.5);
      expect(metrics.saveHeight).toBeGreaterThanOrEqual(43.5);
    }
  }
});
