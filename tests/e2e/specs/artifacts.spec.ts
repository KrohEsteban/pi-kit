import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  await expect(toggle).toHaveText("Files (3)");
  await expect(panel).toBeHidden();
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#artifacts-list .artifact-item")).toHaveCount(3);

  const item = (name: string) => page.locator(`#artifacts-list .artifact-item[data-name="${name}"]`);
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

  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.locator("#artifact-upload-input").setInputFiles({
    name: "report.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Uploaded\n\nReplaced from upload"),
  });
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

  page.once("dialog", (dialog) => { void dialog.accept(); });
  await item("report.md").locator(".artifact-delete").click();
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
  expect(grid.columns).toBe(3);
  expect(grid.panelWidth).toBeGreaterThanOrEqual(359);
  expect(grid.panelWidth).toBeLessThanOrEqual(461);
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
    if (dialog.message().includes('"replace.md"')) void dialog.accept();
    else void dialog.dismiss();
  });
  const uploadInput = page.locator("#artifact-upload-input");
  await uploadInput.setInputFiles([
    { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first body") },
    { name: "keep.md", mimeType: "text/markdown", buffer: Buffer.from("# Keep changed") },
    { name: "replace.md", mimeType: "text/markdown", buffer: Buffer.from("# Replaced\n\nnew body") },
    { name: "last.txt", mimeType: "text/plain", buffer: Buffer.from("last body") },
  ]);

  await expect(toggle).toHaveText("Files (4)");
  await expect(page.locator("#artifacts-status")).toBeHidden();
  await expect(page.locator("#artifacts-error")).toBeHidden();
  await expect(page.locator("#artifact-preview .artifact-preview-pre")).toHaveText("last body");
  await expect(page.locator('#artifacts-list .artifact-item[data-name="last.txt"]')).toHaveAttribute("data-selected", "true");
  expect(await uploadInput.evaluate((element: HTMLInputElement) => element.value)).toBe("");
  expect(dialogMessages).toEqual([
    '"keep.md" already exists. Replace it?',
    '"replace.md" already exists. Replace it?',
  ]);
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
  await page.locator("#artifacts-list .artifact-select").first().click();
  await expect(page.locator("#artifact-preview .artifact-preview-markdown h1")).toHaveText("Mobile report");
  await back.click();
  await expect(panel).toBeHidden();
  await expect(sheet).not.toHaveAttribute("data-open", "true");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#chat-title")).toBeVisible();
});
