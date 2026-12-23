import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, signIn, test } from "../fixtures.js";

async function clearAttachmentChips(page: import("@playwright/test").Page): Promise<void> {
  const chips = page.locator("#attachments .attachment-chip");
  while (await chips.count() > 0) {
    await chips.first().locator("button.attachment-remove").click();
  }
  await expect(chips).toHaveCount(0);
}

test("attaches multiple files and pasted images, removes by reference, and sends a mixed prompt", async ({ page, app }) => {
  await signIn(page, app);
  const notes = {
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hola archivo\n"),
  };
  const photo = {
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from("fake-png"),
  };

  await page.locator("#file-input").setInputFiles([photo, notes]);
  const chips = page.locator("#attachments .attachment-chip");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText("photo.png");
  await expect(chips.nth(1)).toContainText("notes.txt");
  await expect(chips.nth(1).locator("button.attachment-remove"))
    .toHaveAttribute("aria-label", "Remove attachment notes.txt");
  await expect(chips.nth(1).locator("button.attachment-remove"))
    .toHaveAttribute("title", "Remove attachment notes.txt");

  await chips.nth(1).locator("button.attachment-remove").click();
  await expect(chips).toHaveCount(1);
  await expect(chips.nth(0)).toContainText("photo.png");

  await page.locator("#prompt-input").evaluate((input) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["clipboard-image"], "clipboard.png", { type: "image/png" }));
    const event = new ClipboardEvent("paste", {
      clipboardData: transfer,
      bubbles: true,
      cancelable: true,
    });
    if (event.clipboardData === null) {
      Object.defineProperty(event, "clipboardData", { value: transfer });
    }
    input.dispatchEvent(event);
  });
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toContainText("clipboard.png");

  await page.locator("#file-input").setInputFiles(notes);
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(2)).toContainText("notes.txt");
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
  await expect(page.locator("#messages .message-user .message-text")).toContainText("notes.txt");
  await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");

  const uploads = app.uploadsDir(chatId);
  await expect.poll(() => (existsSync(uploads) ? readdirSync(uploads) : [])).toHaveLength(3);
  const files = readdirSync(uploads);
  expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
  const textName = files.find((name) => name.endsWith("notes.txt"));
  expect(textName).toBeDefined();
  if (textName === undefined) throw new Error("Uploaded attachment missing");
  expect(readFileSync(join(uploads, textName), "utf8")).toBe("hola archivo\n");
  expect(files.some((name) => name.endsWith("photo.png"))).toBe(true);
  expect(files.some((name) => name.endsWith("clipboard.png"))).toBe(true);

  const prompts = readFileSync(app.promptLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { message?: string; images?: number });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.message ?? "").toContain("Attached file:");
  expect(prompts[0]?.message ?? "").toContain("notes.txt");
  expect(prompts[0]?.images).toBe(2);
});

test("reports attachment count, empty, size, and total errors while keeping valid files", async ({ page, app }) => {
  await signIn(page, app);
  const chips = page.locator("#attachments .attachment-chip");
  const error = page.locator("#composer-error");

  await page.locator("#file-input").setInputFiles(Array.from({ length: 11 }, (_, index) => ({
    name: `f${index}.txt`,
    mimeType: "text/plain",
    buffer: Buffer.from("x"),
  })));
  await expect(chips).toHaveCount(10);
  await expect(error).toBeVisible();
  await expect(error).toHaveText("At most 10 attachments.");
  await expect(page.locator("#messages .message-error")).toHaveCount(0);
  await clearAttachmentChips(page);

  await page.locator("#file-input").setInputFiles({
    name: "empty.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(0),
  });
  await expect(chips).toHaveCount(0);
  await expect(error).toHaveText("\"empty.txt\" is empty.");

  await page.locator("#file-input").evaluate((input) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new ArrayBuffer(11 * 1024 * 1024)], "big.bin", {
      type: "application/octet-stream",
    }));
    const fileInput = input as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(chips).toHaveCount(0);
  await expect(error).toHaveText("\"big.bin\" exceeds 10 MiB.");

  await page.locator("#file-input").evaluate((input) => {
    const transfer = new DataTransfer();
    for (const name of ["a.bin", "b.bin", "c.bin"]) {
      transfer.items.add(new File([new ArrayBuffer(9 * 1024 * 1024)], name, {
        type: "application/octet-stream",
      }));
    }
    const fileInput = input as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(chips).toHaveCount(2);
  await expect(error).toHaveText("Attachments exceed 25 MiB total.");
  await clearAttachmentChips(page);
});
