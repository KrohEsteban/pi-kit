import { readFileSync } from "node:fs";
import { expect, signIn, test } from "../fixtures.js";

test("renders and answers an extension UI dialog", async ({ page, app }) => {
  await signIn(page, app);
  app.setUiScript([
    {
      id: "e2e-ui-select",
      method: "select",
      title: "Choose deployment target",
      options: ["staging", "production"],
    },
  ]);

  await page.locator("#prompt-input").fill("Choose a target");
  await page.locator("#send-prompt").click();
  await expect(page).toHaveURL(/[?&]chat=[a-f0-9-]+/);

  const dialog = page.locator("#extension-ui-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.locator("#extension-ui-title")).toHaveText("Choose deployment target");
  await expect(dialog.locator(".extension-ui-label")).toHaveText("Choose an option");
  const select = page.locator("#extension-ui-control");
  await expect(select).toBeVisible();
  await select.selectOption("production");
  await page.locator(".extension-ui-submit").click();

  await expect(dialog).toBeHidden();
  await expect(page.locator("#extension-ui-title")).toHaveCount(0);
  await expect(page.locator("#messages .message-assistant .message-text")).toContainText("Fake response");
  await expect(page.locator("#chat-status")).toHaveAttribute("data-busy", "false");

  await expect.poll(() => {
    const raw = readFileSync(app.uiResponseLog, "utf8").trim();
    return raw.length === 0
      ? []
      : raw.split("\n").map((line) => JSON.parse(line) as unknown);
  }).toEqual([
    { type: "extension_ui_response", id: "e2e-ui-select", value: "production" },
  ]);
});
