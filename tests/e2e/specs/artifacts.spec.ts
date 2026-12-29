import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, signIn, test } from "../fixtures.js";

test.use({
  expectedConsoleErrors: [
    /Failed to load resource: .*\/api\/artifacts\/[^/]+|Blocked script execution in 'https?:\/\/[^']*\/artifacts\/[^']+\/component\.html[^']*' because the document's frame is sandboxed and the 'allow-scripts' permission is not set\./,
  ],
});

function artifactPath(home: string, chatId: string, name: string): string {
  return join(home, "artifacts", chatId, name);
}

function writeArtifact(home: string, chatId: string, name: string, content: string): void {
  const target = artifactPath(home, chatId, name);
  mkdirSync(join(home, "artifacts", chatId), { recursive: true, mode: 0o700 });
  writeFileSync(target, content);
}

test("artifacts panel previews edits uploads replaces downloads deletes and renders HTML links safely", async ({ page, app }) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  const chat = await app.createChat("Artifacts chat");
  writeArtifact(app.home, chat.id, "report.md", "# Report\n\nHello **artifact**");
  writeArtifact(
    app.home,
    chat.id,
    "component.html",
    "<h1>Prototype</h1><script>window.parent.pwned = true; window.pwned = true;</script>",
  );
  writeArtifact(app.home, chat.id, "evil.html", "<h1>Evil</h1><script>window.pwned = true; document.body.dataset.ran = 'yes';</script>");
  app.writeHistory(chat.id, [
    { role: "user", text: "Show the files" },
    { role: "assistant", text: `[prototype](/artifacts/${chat.id}/evil.html)` },
  ]);
  await signIn(page, app);
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Artifacts chat");
  const toggle = page.locator("#artifacts-toggle");
  const panel = page.locator("#artifacts-panel");
  const resizer = page.locator("#chat-panel-resizer");
  await expect(toggle).toHaveText("Files (3)");
  await expect(panel).toBeHidden();
  await expect(resizer).toBeHidden();
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(resizer).toBeVisible();
  await expect(resizer).toHaveAttribute("role", "separator");
  await expect(resizer).toHaveAttribute("aria-orientation", "vertical");
  await expect(resizer).toHaveAttribute("aria-label", "Resize chat side panel");
  await expect(resizer).toHaveAttribute("aria-valuemin", "300");
  await expect(resizer).toHaveAttribute("aria-valuemax", "674");
  await expect(resizer).toHaveAttribute("aria-valuenow", "400");
  await expect(resizer).toHaveAttribute("tabindex", "0");
  await expect(page.locator("#artifacts-list .artifact-item")).toHaveCount(3);

  const item = (name: string) => page.locator(`#artifacts-list .artifact-item[data-name="${name}"]`);
  const desktopActionBoxes = await item("report.md").locator(".artifact-action").evaluateAll((elements) => (
    elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    })
  ));
  expect(desktopActionBoxes.length).toBe(3);
  for (const box of desktopActionBoxes) {
    expect(box.height).toBeGreaterThanOrEqual(35.5);
    expect(box.height).toBeLessThanOrEqual(36.5);
  }
  await item("report.md").locator(".artifact-select").click();
  const markdown = page.locator("#artifact-preview .artifact-preview-markdown");
  await expect(markdown.locator("h1")).toHaveText("Report");
  await expect(markdown.locator("strong")).toHaveText("artifact");

  const component = item("component.html").locator(".artifact-select");
  await component.click();
  const frame = page.locator("#artifact-preview iframe.artifact-preview-frame");
  await expect(frame).toHaveAttribute("sandbox", "allow-downloads");
  await expect(frame).toHaveAttribute("src", new RegExp(`^/artifacts/${chat.id}/component\\.html\\?v=`));
  await expect(page.frameLocator("#artifact-preview iframe").locator("h1")).toHaveText("Prototype");
  expect(await page.evaluate(() => (window as Window & { pwned?: boolean }).pwned)).toBeUndefined();
  await expect.poll(() => consoleErrors.some((text) => (
    /Blocked script execution in 'https?:\/\/[^']*\/artifacts\/[^']+\/component\.html[^']*' because the document's frame is sandboxed and the 'allow-scripts' permission is not set\./.test(text)
  ))).toBe(true);
  await expect(page.locator("#artifact-preview .artifact-preview-actions .artifact-open"))
    .toHaveAttribute("href", `/artifacts/${chat.id}/component.html`);

  await item("report.md").locator(".artifact-select").click();
  await expect(markdown.locator("h1")).toHaveText("Report");
  writeArtifact(app.home, chat.id, "report.md", "# Updated\n\nFresh preview body");
  await expect(markdown.locator("h1")).toHaveText("Updated", { timeout: 10_000 });
  await expect(markdown).toContainText("Fresh preview body");

  await page.locator("#artifact-upload-input").setInputFiles({
    name: "report.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Uploaded\n\nReplaced from upload"),
  });
  const conflictRow = page.locator('#artifacts-list .artifact-conflict-row[data-name="report.md"]');
  await expect(conflictRow).toBeVisible();
  await expect(conflictRow.locator(".inline-confirm-message")).toHaveText('"report.md" already exists. Replace it?');
  await expect(conflictRow.locator(".inline-confirm-cancel")).toBeFocused();
  await expect(conflictRow.locator(".inline-confirm-confirm")).toHaveText("Replace");
  expect(readFileSync(artifactPath(app.home, chat.id, "report.md"), "utf8")).toContain("# Updated");
  await conflictRow.locator(".inline-confirm-cancel").click();
  await expect(conflictRow).toHaveCount(0);
  expect(readFileSync(artifactPath(app.home, chat.id, "report.md"), "utf8")).toContain("# Updated");
  await page.locator("#artifact-upload-input").setInputFiles({
    name: "report.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Uploaded\n\nReplaced from upload"),
  });
  await expect(conflictRow).toBeVisible();
  await expect(conflictRow.locator(".inline-confirm-cancel")).toBeFocused();
  await conflictRow.locator(".inline-confirm-confirm").click();
  await expect(conflictRow).toHaveCount(0);
  await expect(markdown.locator("h1")).toHaveText("Uploaded");
  await expect(markdown).toContainText("Replaced from upload");
  expect(readFileSync(artifactPath(app.home, chat.id, "report.md"), "utf8")).toContain("# Uploaded");

  await page.locator("#artifact-upload-input").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("plain notes"),
  });
  await expect(toggle).toHaveText("Files (4)");
  await item("notes.txt").locator(".artifact-select").click();
  await expect(page.locator("#artifact-preview .artifact-preview-pre")).toHaveText("plain notes");

  const downloadPromise = page.waitForEvent("download");
  await item("report.md").locator(".artifact-download").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("report.md");

  await item("report.md").locator(".artifact-delete").click();
  const deleteConfirm = item("report.md").locator(".inline-confirm");
  await expect(deleteConfirm).toBeVisible();
  await expect(deleteConfirm.locator(".inline-confirm-message")).toHaveText('Delete "report.md"?');
  await expect(deleteConfirm.locator(".inline-confirm-cancel")).toBeFocused();
  await deleteConfirm.locator(".inline-confirm-cancel").click();
  await expect(deleteConfirm).toHaveCount(0);
  await expect(item("report.md").locator(".artifact-delete")).toBeFocused();
  await expect(item("report.md")).toHaveCount(1);
  expect(readFileSync(artifactPath(app.home, chat.id, "report.md"), "utf8")).toContain("# Uploaded");
  await item("report.md").locator(".artifact-delete").click();
  await expect(deleteConfirm.locator(".inline-confirm-cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(deleteConfirm).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(item("report.md").locator(".artifact-delete")).toBeFocused();
  await item("report.md").locator(".artifact-delete").click();
  await item("report.md").locator(".inline-confirm-confirm").click();
  await expect(item("report.md")).toHaveCount(0);
  await expect(toggle).toHaveText("Files (3)");

  const grid = await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>("#app-shell");
    const panelElement = document.querySelector<HTMLElement>("#artifacts-panel");
    if (!shell || !panelElement) throw new Error("missing artifact layout elements");
    const columns = getComputedStyle(shell).gridTemplateColumns.split(/\s+/).filter(Boolean);
    const rect = panelElement.getBoundingClientRect();
    return {
      columns: columns.length,
      panelWidth: rect.width,
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
        - document.documentElement.clientWidth,
    };
  });
  expect(grid.columns).toBe(4);
  expect(grid.panelWidth).toBeGreaterThanOrEqual(399);
  expect(grid.panelWidth).toBeLessThanOrEqual(401);
  expect(grid.overflow).toBeLessThanOrEqual(1);

  const link = page.locator("#messages a", { hasText: "prototype" });
  await expect(link).toHaveAttribute("href", `/artifacts/${chat.id}/evil.html`);
  const popupPromise = page.waitForEvent("popup");
  await link.click();
  const popup = await popupPromise;
  await popup.waitForLoadState("load");
  expect(new URL(popup.url()).pathname).toBe(`/artifacts/${chat.id}/evil.html`);
  expect(await popup.evaluate(() => (window as Window & { pwned?: boolean }).pwned)).toBeUndefined();
  expect(await popup.evaluate(() => document.body.dataset.ran)).toBeUndefined();
  await popup.close();
});

test("desktop divider drags, persists across reload, supports keyboard bounds, and resets on double-click", async ({ page, app }) => {
  const chat = await app.createChat("Resizable chat");
  writeArtifact(app.home, chat.id, "report.md", "# Resizable\n\nBody");
  app.writeHistory(chat.id, [
    { role: "user", text: "Open files" },
    { role: "assistant", text: "Ready" },
  ]);
  await signIn(page, app);
  const selectChat = async (): Promise<void> => {
    await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
    await expect(page.locator("#chat-title")).toHaveText("Resizable chat");
  };
  await selectChat();
  const panel = page.locator("#artifacts-panel");
  const resizer = page.locator("#chat-panel-resizer");
  const openFiles = async (): Promise<void> => {
    await page.locator("#artifacts-toggle").click();
    await expect(panel).toBeVisible();
    await expect(resizer).toBeVisible();
  };
  const panelWidth = async (): Promise<number> => Math.round((await panel.boundingBox())?.width ?? 0);
  const storedWidth = async (): Promise<string | null> => page.evaluate(() => localStorage.getItem("pi_kit_chat_panel_width_v1"));
  const expectWidth = async (width: number): Promise<void> => {
    await expect(resizer).toHaveAttribute("aria-valuenow", String(width));
    await expect.poll(panelWidth).toBe(width);
  };

  await openFiles();
  await expectWidth(400);
  const box = await resizer.boundingBox();
  if (!box) throw new Error("missing divider bounds");
  const startX = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(startX, y);
  await page.mouse.down();
  expect(await page.evaluate(() => document.body.classList.contains("chat-panel-resizing"))).toBe(true);
  await page.mouse.move(startX - 80, y, { steps: 6 });
  expect(await page.evaluate(() => document.body.classList.contains("chat-panel-resizing"))).toBe(true);
  await page.mouse.up();
  expect(await page.evaluate(() => document.body.classList.contains("chat-panel-resizing"))).toBe(false);
  await expectWidth(480);
  expect(await storedWidth()).toBe("480");

  await page.reload();
  await selectChat();
  await openFiles();
  await expectWidth(480);
  expect(await storedWidth()).toBe("480");

  await resizer.focus();
  await page.keyboard.press("ArrowLeft");
  await expectWidth(504);
  await page.keyboard.press("Shift+ArrowLeft");
  await expectWidth(600);
  await page.keyboard.press("ArrowRight");
  await expectWidth(576);
  await page.keyboard.press("Home");
  await expectWidth(300);
  await page.keyboard.press("ArrowRight");
  await expectWidth(300);
  await page.keyboard.press("End");
  await expectWidth(674);
  await page.keyboard.press("ArrowLeft");
  await expectWidth(674);
  expect(await storedWidth()).toBe("674");

  await resizer.dblclick();
  await expectWidth(400);
  expect(await storedWidth()).toBe("400");

  await page.keyboard.press("Shift+ArrowLeft");
  await expectWidth(496);
  await page.keyboard.press("Shift+ArrowLeft");
  await expectWidth(592);
  await page.setViewportSize({ width: 1024, height: 800 });
  await expect(resizer).toHaveAttribute("aria-valuemax", "418");
  await expectWidth(418);
  expect(await storedWidth()).toBe("592");
  const overflow = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth,
    document.body.scrollWidth,
  ) - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expectWidth(592);

  await page.evaluate(() => localStorage.setItem("pi_kit_chat_panel_width_v1", "not-a-width"));
  await page.reload();
  await selectChat();
  await openFiles();
  await expectWidth(400);
});

test("artifacts panel uploads multiple selected files with per-file conflict confirmation", async ({ page, app }) => {
  const chat = await app.createChat("Batch artifacts");
  writeArtifact(app.home, chat.id, "keep.md", "# Keep original");
  writeArtifact(app.home, chat.id, "replace.md", "# Replace original");
  app.writeHistory(chat.id, [
    { role: "user", text: "Upload several files" },
    { role: "assistant", text: "Ready" },
  ]);
  await signIn(page, app);
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Batch artifacts");
  const toggle = page.locator("#artifacts-toggle");
  const panel = page.locator("#artifacts-panel");
  await expect(toggle).toHaveText("Files (2)");
  await toggle.click();
  await expect(panel).toBeVisible();

  const dialogMessages: string[] = [];
  page.on("dialog", (dialog) => {
    dialogMessages.push(dialog.message());
    void dialog.dismiss();
  });
  const uploadInput = page.locator("#artifact-upload-input");
  await uploadInput.setInputFiles([
    { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first body") },
    { name: "keep.md", mimeType: "text/markdown", buffer: Buffer.from("# Keep changed") },
    { name: "replace.md", mimeType: "text/markdown", buffer: Buffer.from("# Replaced\n\nnew body") },
    { name: "last.txt", mimeType: "text/plain", buffer: Buffer.from("last body") },
  ]);

  const keepConflict = page.locator('#artifacts-list .artifact-conflict-row[data-name="keep.md"]');
  await expect(keepConflict).toBeVisible();
  await expect(keepConflict.locator(".inline-confirm-message")).toHaveText('"keep.md" already exists. Replace it?');
  await expect(keepConflict.locator(".inline-confirm-cancel")).toBeFocused();
  expect(readFileSync(artifactPath(app.home, chat.id, "first.txt"), "utf8")).toBe("first body");
  expect(readFileSync(artifactPath(app.home, chat.id, "keep.md"), "utf8")).toBe("# Keep original");
  await expect(page.locator('#artifacts-list .artifact-conflict-row[data-name="replace.md"]')).toHaveCount(0);
  expect(existsSync(artifactPath(app.home, chat.id, "last.txt"))).toBe(false);

  await keepConflict.locator(".inline-confirm-cancel").click();
  await expect(keepConflict).toHaveCount(0);
  const replaceConflict = page.locator('#artifacts-list .artifact-conflict-row[data-name="replace.md"]');
  await expect(replaceConflict).toBeVisible();
  await expect(replaceConflict.locator(".inline-confirm-message")).toHaveText('"replace.md" already exists. Replace it?');
  await expect(replaceConflict.locator(".inline-confirm-cancel")).toBeFocused();
  expect(readFileSync(artifactPath(app.home, chat.id, "keep.md"), "utf8")).toBe("# Keep original");
  expect(readFileSync(artifactPath(app.home, chat.id, "replace.md"), "utf8")).toBe("# Replace original");
  expect(existsSync(artifactPath(app.home, chat.id, "last.txt"))).toBe(false);

  await replaceConflict.locator(".inline-confirm-confirm").click();
  await expect(replaceConflict).toHaveCount(0);
  await expect(toggle).toHaveText("Files (4)");
  await expect(page.locator("#artifacts-status")).toBeHidden();
  await expect(page.locator("#artifacts-error")).toBeHidden();
  await expect(page.locator("#artifact-preview .artifact-preview-pre")).toHaveText("last body");
  await expect(page.locator('#artifacts-list .artifact-item[data-name="last.txt"]')).toHaveAttribute("data-selected", "true");
  expect(await uploadInput.evaluate((element: HTMLInputElement) => element.value)).toBe("");
  expect(dialogMessages).toEqual([]);
  expect(readFileSync(artifactPath(app.home, chat.id, "first.txt"), "utf8")).toBe("first body");
  expect(readFileSync(artifactPath(app.home, chat.id, "keep.md"), "utf8")).toBe("# Keep original");
  expect(readFileSync(artifactPath(app.home, chat.id, "replace.md"), "utf8")).toContain("# Replaced");
  expect(readFileSync(artifactPath(app.home, chat.id, "last.txt"), "utf8")).toBe("last body");
});

test("artifacts panel at tablet width has a visible Back control and Escape closes it", async ({ page, app }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  const chat = await app.createChat("Tablet artifacts");
  writeArtifact(app.home, chat.id, "report.md", "# Tablet report");
  app.writeHistory(chat.id, [
    { role: "user", text: "Open tablet artifacts" },
    { role: "assistant", text: "Done" },
  ]);
  await signIn(page, app);
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Tablet artifacts");
  const toggle = page.locator("#artifacts-toggle");
  const panel = page.locator("#artifacts-panel");
  const back = page.locator("#artifacts-back");
  await expect(toggle).toHaveText("Files (1)");
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(page.locator("#chat-panel-resizer")).toBeHidden();
  await expect(back).toBeVisible();
  expect(await back.evaluate((element) => getComputedStyle(element).display)).not.toBe("none");
  const layout = await panel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      width: rect.width,
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
        - document.documentElement.clientWidth,
    };
  });
  expect(layout.left).toBeGreaterThanOrEqual(479);
  expect(layout.width).toBeLessThanOrEqual(421);
  expect(layout.overflow).toBeLessThanOrEqual(1);
  await back.click();
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
});

test("artifacts panel switches to a full-screen mobile sheet with tabs and a back button", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const chat = await app.createChat("Mobile artifacts");
  writeArtifact(app.home, chat.id, "report.md", "# Mobile report");
  app.writeHistory(chat.id, [
    { role: "user", text: "Open mobile artifacts" },
    { role: "assistant", text: "Done" },
  ]);
  await signIn(page, app);
  await page.locator("#sidebar-toggle").click();
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Mobile artifacts");
  const chip = page.locator("#artifacts-toggle");
  await expect(chip).toBeHidden();
  const toggle = page.locator("#chat-panel-toggle");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveText("Files & tasks");
  await toggle.click();
  const sheet = page.locator("#chat-side-panels");
  const panel = page.locator("#artifacts-panel");
  await expect(sheet).toHaveAttribute("data-open", "true");
  await expect(page.locator("#chat-panel-tabs")).toBeVisible();
  await expect(page.locator('[data-chat-panel-tab="files"]')).toHaveAttribute("aria-selected", "true");
  await expect(panel).toBeVisible();
  const resizer = page.locator("#chat-panel-resizer");
  await expect(resizer).toBeHidden();
  expect(await resizer.evaluate((element) => {
    (element as HTMLElement).focus();
    return document.activeElement === element;
  })).toBe(false);
  const back = page.locator("#artifacts-back");
  await expect(back).toBeVisible();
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
  const mobileItem = page.locator('#artifacts-list .artifact-item[data-name="report.md"]');
  const mobileActionBoxes = await mobileItem.locator(".artifact-action").evaluateAll((elements) => (
    elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    })
  ));
  expect(mobileActionBoxes.length).toBe(3);
  for (const box of mobileActionBoxes) {
    expect(box.width).toBeGreaterThanOrEqual(43.5);
    expect(box.height).toBeGreaterThanOrEqual(43.5);
  }
  await page.locator("#artifact-upload-input").setInputFiles({
    name: "report.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Replaced mobile"),
  });
  const mobileConflict = page.locator('#artifacts-list .artifact-conflict-row[data-name="report.md"]');
  await expect(mobileConflict).toBeVisible();
  await expect(mobileConflict.locator(".inline-confirm-cancel")).toBeFocused();
  const conflictOverflow = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth,
    document.body.scrollWidth,
  ) - document.documentElement.clientWidth);
  expect(conflictOverflow).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(mobileConflict).toHaveCount(0);
  await expect(panel).toBeVisible();
  expect(readFileSync(artifactPath(app.home, chat.id, "report.md"), "utf8")).toBe("# Mobile report");

  await mobileItem.locator(".artifact-delete").click();
  const mobileDelete = mobileItem.locator(".inline-confirm");
  await expect(mobileDelete).toBeVisible();
  await expect(mobileDelete.locator(".inline-confirm-cancel")).toBeFocused();
  const deleteOverflow = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth,
    document.body.scrollWidth,
  ) - document.documentElement.clientWidth);
  expect(deleteOverflow).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(mobileDelete).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(mobileItem.locator(".artifact-delete")).toBeFocused();

  await page.locator("#artifacts-list .artifact-select").first().click();
  await expect(page.locator("#artifact-preview .artifact-preview-markdown h1")).toHaveText("Mobile report");
  await back.click();
  await expect(panel).toBeHidden();
  await expect(sheet).not.toHaveAttribute("data-open", "true");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#chat-title")).toBeVisible();
});
