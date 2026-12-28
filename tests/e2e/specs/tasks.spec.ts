import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";

const READY_ID = "11111111-1111-4111-8111-111111111111";
const DRAFT_ID = "22222222-2222-4222-8222-222222222222";
const NOW = "2026-12-14T12:00:00.000Z";

interface FixtureLinks {
  issueUrl?: string;
  pr?: string;
  branch?: string;
}

interface FixtureTaskInput {
  title: string;
  directory: string;
  objective: string;
  acceptanceCriteria: string[];
  scope: { in: string[]; out: string[] };
  decisions: string[];
  threatModel: string;
  verification: string[];
  deliverable: string;
  links: FixtureLinks;
}

function taskInput(overrides: Partial<FixtureTaskInput> = {}): FixtureTaskInput {
  return {
    title: "Task",
    directory: "/projects/demo",
    objective: "Keep task metadata durable.",
    acceptanceCriteria: ["Task survives reload."],
    scope: { in: ["web UI"], out: ["engine schema"] },
    decisions: ["Render brief as safe markdown."],
    threatModel: "",
    verification: ["Run Playwright spec."],
    deliverable: "",
    links: {},
    ...overrides,
  };
}

function renderTaskBrief(task: FixtureTaskInput): string {
  const markdownList = (items: readonly string[]): string[] => (
    items.length === 0 ? ["None."] : items.map((item) => `- ${item}`)
  );
  const lines: string[] = [];
  lines.push(`# ${task.title}`, "");
  lines.push("## Objective", "", task.objective, "");
  lines.push("## Acceptance criteria", "");
  if (task.acceptanceCriteria.length === 0) {
    lines.push("None.");
  } else {
    task.acceptanceCriteria.forEach((criterion, index) => {
      lines.push(`${index + 1}. AC-${index + 1}: ${criterion}`);
    });
  }
  lines.push("", "## Scope In", "", ...markdownList(task.scope.in));
  lines.push("", "## Scope Out", "", ...markdownList(task.scope.out));
  lines.push("", "## Decisions", "", ...markdownList(task.decisions));
  if (task.threatModel.trim().length > 0) {
    lines.push("", "## Threat model", "", task.threatModel);
  }
  lines.push("", "## Verification", "", ...markdownList(task.verification));
  if (task.deliverable.trim().length > 0) {
    lines.push("", "## Deliverable", "", task.deliverable);
  }
  return `${lines.join("\n")}\n`;
}

function taskBriefSha256(brief: string): string {
  return createHash("sha256").update(brief, "utf8").digest("hex");
}

function seedTask(
  home: string,
  chatId: string,
  id: string,
  status: "draft" | "ready",
  overrides: Partial<FixtureTaskInput> = {},
): { directory: string; brief: string | null } {
  const input = taskInput(overrides);
  const brief: string | null = status === "ready" ? renderTaskBrief(input) : null;
  const record = {
    version: 2,
    id,
    title: input.title,
    directory: input.directory,
    status,
    objective: input.objective,
    acceptanceCriteria: input.acceptanceCriteria,
    scope: input.scope,
    decisions: input.decisions,
    threatModel: input.threatModel,
    verification: input.verification,
    deliverable: input.deliverable,
    links: input.links,
    briefSha256: brief === null ? null : taskBriefSha256(brief),
    createdAt: NOW,
    updatedAt: NOW,
  };
  const directory = join(home, "tasks", chatId, id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (brief !== null) {
    writeFileSync(join(directory, "brief.md"), brief, { mode: 0o600 });
  }
  writeFileSync(join(directory, "task.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return { directory, brief };
}

function writeArtifact(home: string, chatId: string, name: string, content: string): void {
  const directory = join(home, "artifacts", chatId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, name), content);
}

async function seedChat(page: Page, app: { home: string; createChat(title: string): Promise<{ id: string }>; writeHistory(id: string, entries: Array<{ role: string; text: string }>): void }, title: string): Promise<string> {
  const chat = await app.createChat(title);
  app.writeHistory(chat.id, [
    { role: "user", text: `Open ${title}` },
    { role: "assistant", text: "Ready" },
  ]);
  await page.reload();
  if (await page.locator("#sidebar-toggle").isVisible()) {
    await page.locator("#sidebar-toggle").click();
  }
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText(title);
  return chat.id;
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

test("chat Tasks panel covers mutual exclusion, draft preview vs frozen brief, safe links, transitions, and confirmed delete", async ({ page, app }) => {
  const chat = await app.createChat("Tasks chat");
  writeArtifact(app.home, chat.id, "report.md", "# Report\n");
  const draft = seedTask(app.home, chat.id, DRAFT_ID, "draft", {
    title: "Draft durable task",
    directory: "/projects/draft",
    objective: "Draft objective.",
    acceptanceCriteria: ["Draft criterion."],
    verification: ["Verify draft."],
  });
  seedTask(app.home, chat.id, READY_ID, "ready", {
    title: "Ready durable task",
    directory: "/projects/demo",
    objective: "See [unsafe](javascript:alert(1)) and [safe](https://example.test/docs).",
    acceptanceCriteria: ["Task survives reload."],
    scope: { in: ["web UI"], out: ["engine schema"] },
    decisions: ["Render brief as safe markdown."],
    threatModel: "Never inject task content as HTML.",
    verification: ["Run Playwright spec."],
    deliverable: "Chat Tasks panel.",
    links: {
      pr: "https://example.test/pr/42",
      branch: "feature/tasks-ui",
      issueUrl: "javascript:alert(1)",
    },
  });
  app.writeHistory(chat.id, [
    { role: "user", text: "Show tasks" },
    { role: "assistant", text: "Done" },
  ]);
  await signIn(page, app);
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Tasks chat");

  const filesChip = page.locator("#artifacts-toggle");
  const tasksChip = page.locator("#tasks-toggle");
  const filesPanel = page.locator("#artifacts-panel");
  const tasksPanel = page.locator("#tasks-panel");
  await expect(filesChip).toHaveText("Files (1)");
  await expect(tasksChip).toHaveText("Tasks (2)");
  await expect(filesPanel).toBeHidden();
  await expect(tasksPanel).toBeHidden();

  await filesChip.click();
  await expect(filesPanel).toBeVisible();
  await expect(tasksPanel).toBeHidden();
  await expect(filesChip).toHaveAttribute("aria-expanded", "true");
  await tasksChip.click();
  await expect(tasksPanel).toBeVisible();
  await expect(filesPanel).toBeHidden();
  await expect(filesChip).toHaveAttribute("aria-expanded", "false");
  await expect(tasksChip).toHaveAttribute("aria-expanded", "true");

  const readyItem = page.locator(`#tasks-list .task-item[data-task-id="${READY_ID}"]`);
  const draftItem = page.locator(`#tasks-list .task-item[data-task-id="${DRAFT_ID}"]`);
  await expect(page.locator("#tasks-list .task-item")).toHaveCount(2);
  await expect(readyItem.locator(".task-status")).toHaveText("Ready");
  await expect(draftItem.locator(".task-status")).toHaveText("Draft");
  await readyItem.click();
  await expect(page.locator("#task-detail-title")).toHaveText("Ready durable task");
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Ready");
  await expect(page.locator('#task-metadata dd[data-field="directory"]')).toContainText("/projects/demo");
  await expect(page.locator('#task-metadata dd[data-field="briefSha256"]')).toContainText(/[0-9a-f]{64}/);
  await expect(page.locator(`#task-brief-heading`)).toHaveText("Frozen brief");
  await expect(page.locator("#task-brief")).toHaveAttribute("data-mode", "brief");
  await expect(page.locator("#task-brief h1")).toHaveText("Ready durable task");
  await expect(page.locator('#task-brief a[href^="javascript:"]')).toHaveCount(0);
  const safeBriefLink = page.locator("#task-brief a", { hasText: "safe" });
  await expect(safeBriefLink).toHaveAttribute("href", "https://example.test/docs");
  await expect(safeBriefLink).toHaveAttribute("target", "_blank");
  const rel = await safeBriefLink.getAttribute("rel");
  expect(rel).toContain("noopener");
  expect(rel).toContain("noreferrer");
  await expect(page.locator('#task-links a[href^="javascript:"]')).toHaveCount(0);
  await expect(page.locator("#task-links")).toContainText("javascript:alert(1)");
  const prLink = page.locator('#task-links a.task-link-anchor', { hasText: "https://example.test/pr/42" });
  await expect(prLink).toHaveAttribute("href", "https://example.test/pr/42");
  await expect(prLink).toHaveAttribute("target", "_blank");
  await expect(page.locator("#task-links")).toContainText("feature/tasks-ui");
  await expect(page.locator("#task-action-ready")).toBeHidden();
  await expect(page.locator("#task-action-resolve")).toBeVisible();

  await page.locator("#task-action-resolve").click();
  await expect(page.locator("#task-action-message")).toHaveText("Task updated.");
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Resolved");
  await expect(readyItem.locator(".task-status")).toHaveText("Resolved");
  await expect(page.locator("#task-action-resolve")).toBeHidden();
  const resolvedStored = JSON.parse(readFileSync(join(app.home, "tasks", chat.id, READY_ID, "task.json"), "utf8"));
  expect(resolvedStored.status).toBe("resolved");
  expect(resolvedStored.briefSha256).toMatch(/^[0-9a-f]{64}$/);

  await draftItem.click();
  await expect(page.locator("#task-detail-title")).toHaveText("Draft durable task");
  await expect(page.locator("#task-brief-heading")).toHaveText("Draft preview");
  await expect(page.locator("#task-brief")).toHaveAttribute("data-mode", "preview");
  await expect(page.locator("#task-brief h1")).toHaveText("Draft durable task");
  await expect(page.locator("#task-brief")).toContainText("Draft objective.");
  await expect(page.locator('#task-metadata dd[data-field="briefSha256"]')).toHaveText("None");
  await expect(page.locator("#task-action-ready")).toBeVisible();
  await expect(page.locator("#task-action-resolve")).toBeHidden();

  await page.locator("#task-action-ready").click();
  await expect(page.locator("#task-action-message")).toHaveText("Task updated.");
  await expect(page.locator('#task-metadata dd[data-field="status"]')).toHaveText("Ready");
  await expect(page.locator(`#tasks-list .task-item[data-task-id="${DRAFT_ID}"] .task-status`)).toHaveText("Ready");
  await expect(page.locator("#task-brief-heading")).toHaveText("Frozen brief");
  await expect(page.locator("#task-brief")).toHaveAttribute("data-mode", "brief");
  expect(existsSync(join(draft.directory, "brief.md"))).toBe(true);
  const readyStored = JSON.parse(readFileSync(join(draft.directory, "task.json"), "utf8"));
  expect(readyStored.status).toBe("ready");
  expect(readyStored.briefSha256).toMatch(/^[0-9a-f]{64}$/);

  const deleteButton = page.locator("#task-action-delete");
  const taskDeleteConfirm = page.locator("#task-detail-content .inline-confirm");
  await deleteButton.click();
  await expect(taskDeleteConfirm).toBeVisible();
  await expect(taskDeleteConfirm.locator(".inline-confirm-message")).toContainText('Delete task "Draft durable task"?');
  await expect(taskDeleteConfirm.locator(".inline-confirm-cancel")).toBeFocused();
  await taskDeleteConfirm.locator(".inline-confirm-cancel").click();
  await expect(taskDeleteConfirm).toHaveCount(0);
  await expect(deleteButton).toBeFocused();
  await expect(page.locator("#tasks-list .task-item")).toHaveCount(2);
  expect(existsSync(draft.directory)).toBe(true);

  await deleteButton.click();
  await expect(taskDeleteConfirm.locator(".inline-confirm-cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(taskDeleteConfirm).toHaveCount(0);
  await expect(tasksPanel).toBeVisible();
  await expect(deleteButton).toBeFocused();
  await expect(page.locator("#tasks-list .task-item")).toHaveCount(2);
  expect(existsSync(draft.directory)).toBe(true);

  await deleteButton.click();
  await taskDeleteConfirm.locator(".inline-confirm-confirm").click();
  await expect(page.locator("#tasks-list .task-item")).toHaveCount(1);
  await expect(page.locator("#tasks-list .task-item[data-task-id=\"" + DRAFT_ID + "\"]")).toHaveCount(0);
  expect(existsSync(draft.directory)).toBe(false);
  await expect(tasksChip).toHaveText("Tasks (1)");

  await filesChip.click();
  await expect(filesPanel).toBeVisible();
  await expect(tasksPanel).toBeHidden();
  await expect(tasksChip).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#chat-panel-resizer")).toBeVisible();

  const grid = await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>("#app-shell");
    const panel = document.querySelector<HTMLElement>("#artifacts-panel");
    if (!shell || !panel) throw new Error("missing panel layout elements");
    const columns = getComputedStyle(shell).gridTemplateColumns.split(/\s+/).filter(Boolean);
    return {
      columns: columns.length,
      panelWidth: panel.getBoundingClientRect().width,
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
        - document.documentElement.clientWidth,
    };
  });
  expect(grid.columns).toBe(4);
  expect(grid.panelWidth).toBeGreaterThanOrEqual(399);
  expect(grid.panelWidth).toBeLessThanOrEqual(401);
  expect(grid.overflow).toBeLessThanOrEqual(1);
});

test("numeric task PR references link through the repository issue URL", async ({ page, app }) => {
  const NUMERIC_ID = "33333333-3333-4333-8333-333333333333";
  const FALLBACK_ID = "44444444-4444-4444-8444-444444444444";
  await signIn(page, app);
  const chatId = await seedChat(page, app, "Numeric PR links");
  seedTask(app.home, chatId, NUMERIC_ID, "ready", {
    title: "Numeric PR task",
    links: {
      pr: "315",
      issueUrl: "https://github.com/KrohEsteban/pi-kit/issues/307",
      branch: "feat/numeric-pr",
    },
  });
  seedTask(app.home, chatId, FALLBACK_ID, "ready", {
    title: "Fallback PR task",
    links: { pr: "#401", issueUrl: "https://example.test/issues/9" },
  });
  await page.locator("#tasks-toggle").click();
  await page.locator(`#tasks-list .task-item[data-task-id="${NUMERIC_ID}"]`).click();
  const prLink = page.locator('#task-links a.task-link-anchor', { hasText: "315" });
  await expect(prLink).toHaveAttribute("href", "https://github.com/KrohEsteban/pi-kit/pull/315");
  await expect(prLink).toHaveAttribute("target", "_blank");
  await expect(prLink).toHaveAttribute("rel", "noopener noreferrer");
  await expect(page.locator("#task-links")).toContainText("feat/numeric-pr");

  await page.locator(`#tasks-list .task-item[data-task-id="${FALLBACK_ID}"]`).click();
  await expect(page.locator('#task-links a[href*="example.test/pull"]')).toHaveCount(0);
  await expect(page.locator("#task-links")).toContainText("#401");
});

test("desktop divider keeps one shared width across Files and Tasks", async ({ page, app }) => {
  await signIn(page, app);
  const chatId = await seedChat(page, app, "Shared panel width");
  writeArtifact(app.home, chatId, "report.md", "# Shared\n");
  seedTask(app.home, chatId, READY_ID, "ready", {
    title: "Shared width task",
    directory: "/projects/shared",
    objective: "Shared panel width objective.",
    acceptanceCriteria: ["Width persists across panels."],
    verification: ["Verify shared width."],
  });

  const resizer = page.locator("#chat-panel-resizer");
  const filesPanel = page.locator("#artifacts-panel");
  const tasksPanel = page.locator("#tasks-panel");
  const panelWidth = async (panel: typeof filesPanel): Promise<number> => (
    Math.round((await panel.boundingBox())?.width ?? 0)
  );
  const storedWidth = async (): Promise<string | null> => page.evaluate(
    () => localStorage.getItem("pi_kit_chat_panel_width_v1"),
  );

  await page.locator("#artifacts-toggle").click();
  await expect(filesPanel).toBeVisible();
  await expect(resizer).toBeVisible();
  await resizer.focus();
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(resizer).toHaveAttribute("aria-valuenow", "592");
  await expect.poll(() => panelWidth(filesPanel)).toBe(592);
  expect(await storedWidth()).toBe("592");

  await page.locator("#tasks-toggle").click();
  await expect(tasksPanel).toBeVisible();
  await expect(filesPanel).toBeHidden();
  await expect(resizer).toBeVisible();
  await expect(resizer).toHaveAttribute("aria-valuenow", "592");
  await expect.poll(() => panelWidth(tasksPanel)).toBe(592);
  expect(await storedWidth()).toBe("592");
  await page.locator(`#tasks-list .task-item[data-task-id="${READY_ID}"]`).click();
  await expect(page.locator("#task-detail-title")).toHaveText("Shared width task");

  await page.locator("#artifacts-toggle").click();
  await expect(filesPanel).toBeVisible();
  await expect(tasksPanel).toBeHidden();
  await expect(resizer).toHaveAttribute("aria-valuenow", "592");
  await expect.poll(() => panelWidth(filesPanel)).toBe(592);
});

test("mobile uses one compact panel button and one sheet with Files and Tasks tabs", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, app);
  const chatId = await seedChat(page, app, "Mobile tasks");
  writeArtifact(app.home, chatId, "report.md", "# Mobile report\n");
  seedTask(app.home, chatId, READY_ID, "ready", {
    title: "Mobile ready task",
    directory: "/projects/mobile",
    objective: "Mobile objective.",
    acceptanceCriteria: ["Mobile criterion."],
    verification: ["Verify mobile."],
  });

  const filesChip = page.locator("#artifacts-toggle");
  const tasksChip = page.locator("#tasks-toggle");
  const mobileToggle = page.locator("#chat-panel-toggle");
  await expect(filesChip).toBeHidden();
  await expect(tasksChip).toBeHidden();
  await expect(mobileToggle).toBeVisible();
  await expect(mobileToggle).toHaveText("Files & tasks");
  await expect(mobileToggle).toHaveAttribute("aria-expanded", "false");

  await mobileToggle.click();
  const sheet = page.locator("#chat-side-panels");
  const tabs = page.locator("#chat-panel-tabs");
  const filesTab = page.locator('[data-chat-panel-tab="files"]');
  const tasksTab = page.locator('[data-chat-panel-tab="tasks"]');
  await expect(sheet).toHaveAttribute("data-open", "true");
  await expect(tabs).toBeVisible();
  await expect(filesTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#artifacts-panel")).toBeVisible();
  await expect(page.locator("#chat-panel-resizer")).toBeHidden();
  await expect(page.locator("#tasks-panel")).toBeHidden();
  const geometry = await sheet.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
        - document.documentElement.clientWidth,
    };
  });
  expect(geometry.left).toBe(0);
  expect(geometry.top).toBe(0);
  expect(geometry.width).toBeCloseTo(390, 0);
  expect(geometry.height).toBeCloseTo(844, 0);
  expect(geometry.overflow).toBeLessThanOrEqual(1);

  await filesTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(tasksTab).toBeFocused();
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#tasks-panel")).toBeVisible();
  await expect(page.locator("#artifacts-panel")).toBeHidden();
  await page.keyboard.press("Home");
  await expect(filesTab).toBeFocused();
  await expect(filesTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#artifacts-panel")).toBeVisible();
  await expect(page.locator("#tasks-panel")).toBeHidden();
  await page.keyboard.press("End");
  await expect(tasksTab).toBeFocused();
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#tasks-panel")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(filesTab).toBeFocused();
  await expect(filesTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#artifacts-panel")).toBeVisible();
  await expect(page.locator("#tasks-panel")).toBeHidden();

  await tasksTab.click();
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await expect(filesTab).toHaveAttribute("aria-selected", "false");
  await expect(page.locator("#tasks-panel")).toBeVisible();
  await expect(page.locator("#artifacts-panel")).toBeHidden();
  await page.locator(`#tasks-list .task-item[data-task-id="${READY_ID}"]`).click();
  await expect(page.locator("#task-brief h1")).toHaveText("Mobile ready task");
  await expectNoHorizontalOverflow(page);

  await page.locator("#tasks-back").click();
  await expect(sheet).not.toHaveAttribute("data-open", "true");
  await expect(page.locator("#tasks-panel")).toBeHidden();
  await expect(mobileToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#chat-title")).toBeVisible();
});

test("chat Files and Tasks panels stay within 320, 390, 768, 1024, and 1280 viewports without horizontal overflow", async ({ page, app }) => {
  await signIn(page, app);
  const chatId = await seedChat(page, app, "Responsive tasks");
  writeArtifact(app.home, chatId, "report.md", "# Responsive report\n");
  seedTask(app.home, chatId, READY_ID, "ready", {
    title: "Responsive ready task",
    directory: "/projects/responsive",
    objective: "Responsive objective with a long description that should wrap cleanly.",
    acceptanceCriteria: ["Responsive criterion."],
    verification: ["Verify responsive."],
    links: { pr: "https://example.test/pr/1234567890", branch: "feature/responsive-tasks" },
  });

  for (const width of [320, 390, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 800 });
    if (width < 768) {
      await page.locator("#chat-panel-toggle").click();
      await page.locator('[data-chat-panel-tab="tasks"]').click();
      await expect(page.locator("#artifacts-toggle")).toBeHidden();
      await expect(page.locator("#tasks-toggle")).toBeHidden();
      await expect(page.locator("#chat-panel-toggle")).toBeVisible();
      await expect(page.locator("#chat-panel-tabs")).toBeVisible();
    } else {
      await expect(page.locator("#chat-panel-toggle")).toBeHidden();
      await expect(page.locator("#artifacts-toggle")).toBeVisible();
      await expect(page.locator("#tasks-toggle")).toBeVisible();
      await page.locator("#tasks-toggle").click();
    }
    await expect(page.locator("#tasks-panel")).toBeVisible();
    await expect(page.locator("#artifacts-panel")).toBeHidden();
    await page.locator(`#tasks-list .task-item[data-task-id="${READY_ID}"]`).click();
    await expect(page.locator("#task-detail-content")).toBeVisible();
    await expect(page.locator("#task-brief")).toContainText("Responsive objective");
    await page.locator("#task-action-delete").click();
    const responsiveDelete = page.locator("#task-detail-content .inline-confirm");
    await expect(responsiveDelete).toBeVisible();
    await expect(responsiveDelete.locator(".inline-confirm-cancel")).toBeFocused();
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(responsiveDelete).toHaveCount(0);
    await expect(page.locator("#tasks-panel")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const metrics = await page.evaluate(() => {
      const tasksPanel = document.querySelector<HTMLElement>("#tasks-panel");
      if (!tasksPanel) throw new Error("missing tasks panel");
      const rect = tasksPanel.getBoundingClientRect();
      const shell = document.querySelector<HTMLElement>("#app-shell");
      const columns = shell ? getComputedStyle(shell).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0;
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        viewport: window.innerWidth,
        columns,
      };
    });
    expect(metrics.left).toBeGreaterThanOrEqual(0);
    expect(metrics.right).toBeLessThanOrEqual(metrics.viewport + 0.5);
    if (width >= 1024) {
      expect(metrics.columns).toBe(4);
      await expect(page.locator("#chat-panel-resizer")).toBeVisible();
    } else {
      expect(metrics.columns).toBeLessThan(4);
      await expect(page.locator("#chat-panel-resizer")).toBeHidden();
    }
    if (width >= 768) {
      await page.locator("#artifacts-toggle").click();
      await expect(page.locator("#artifacts-panel")).toBeVisible();
      await expect(page.locator("#tasks-panel")).toBeHidden();
      await page.locator("#tasks-toggle").click();
      await expect(page.locator("#tasks-panel")).toBeVisible();
      await expect(page.locator("#artifacts-panel")).toBeHidden();
    }
    if (width < 768) {
      await page.locator("#tasks-back").click();
      await expect(page.locator("#chat-side-panels")).not.toHaveAttribute("data-open", "true");
    } else if (await page.locator("#tasks-panel").isVisible()) {
      await page.locator("#tasks-toggle").click();
      await expect(page.locator("#tasks-panel")).toBeHidden();
    }
  }
});
