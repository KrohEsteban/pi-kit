import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, signIn, test } from "../fixtures.js";

test("adds and removes an attachment, then submits an attachment-only prompt", async ({ page, app }) => {
  await signIn(page, app);
  const payload = {
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hola archivo\n"),
  };

  await page.locator("#file-input").setInputFiles(payload);
  const chips = page.locator("#attachments .attachment-chip");
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toContainText("notes.txt");
  await expect(chips.first().locator("button.attachment-remove"))
    .toHaveAttribute("aria-label", "Remove attachment");

  await chips.first().locator("button.attachment-remove").click();
  await expect(chips).toHaveCount(0);
  await expect(page.locator("#attachments")).toBeHidden();

  await page.locator("#file-input").setInputFiles(payload);
  await expect(chips).toHaveCount(1);
  await expect(page.locator("#prompt-input")).toHaveValue("");

  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);
  const chatId = new URL(page.url()).searchParams.get("chat");
  expect(chatId).toBeTruthy();
  if (chatId === null) throw new Error("Chat id missing from URL");

  await expect(page.locator("#composer-error")).toBeHidden();
  await expect(page.locator("#attachments .attachment-chip")).toHaveCount(0);
  await expect(page.locator("#attachments")).toBeHidden();
  await expect(page.locator("#messages .message-user .message-text")).toContainText("Attached file:");
  await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");

  const uploads = app.uploadsDir(chatId);
  await expect.poll(() => (existsSync(uploads) ? readdirSync(uploads) : [])).toHaveLength(1);
  const files = readdirSync(uploads);
  expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
  const uploadName = files[0];
  expect(uploadName).toBeDefined();
  if (uploadName === undefined) throw new Error("Uploaded attachment missing");
  expect(uploadName).toContain("notes.txt");
  expect(readFileSync(join(uploads, uploadName), "utf8")).toBe("hola archivo\n");

  const rawPrompts = readFileSync(app.promptLog, "utf8").trim();
  const prompts = rawPrompts
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { message?: string; images?: number });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.message ?? "").toContain("Attached file:");
  expect(prompts[0]?.message ?? "").toContain("notes.txt");
  expect(prompts[0]?.images).toBe(0);
});
