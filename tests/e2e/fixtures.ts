import { test as base, expect, type Page } from "@playwright/test";
import { startStack, type Stack } from "./support/stack.js";

export const test = base.extend<{ app: Stack; browserGuard: void; expectedConsoleErrors: RegExp[] }>({
  expectedConsoleErrors: [[], { option: true }],

  app: async ({}, use, testInfo) => {
    const app = await startStack();
    try {
      await use(app);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach("stack-logs", {
          body: app.logs(),
          contentType: "text/plain",
        });
      }
      await app.stop();
    }
  },

  browserGuard: [async ({ page, context, app, expectedConsoleErrors }, use, testInfo) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const blockedRequests: string[] = [];

    page.on("pageerror", (error) => {
      pageErrors.push(error.stack ?? error.message);
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const location = message.location();
      const where = location.url.length > 0
        ? ` (${location.url}:${location.lineNumber}:${location.columnNumber})`
        : "";
      consoleErrors.push(`${message.text()}${where}`);
    });

    const appOrigin = new URL(app.webUrl).origin;
    await context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      let parsed: URL;
      try {
        parsed = new URL(requestUrl);
      } catch {
        blockedRequests.push(requestUrl);
        await route.abort("blockedbyclient");
        return;
      }
      if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.origin === appOrigin) {
        await route.continue();
        return;
      }
      blockedRequests.push(requestUrl);
      await route.abort("blockedbyclient");
    });

    await use();

    const currentUrl = page.url();
    if (testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach("browser-guard", {
        body: JSON.stringify({ currentUrl, pageErrors, consoleErrors, blockedRequests }, null, 2),
        contentType: "application/json",
      });
    }
    const unexpectedConsoleErrors = consoleErrors.filter((error) => (
      !expectedConsoleErrors.some((pattern) => pattern.test(error))
    ));
    expect(blockedRequests, `Blocked external browser requests at ${currentUrl}`).toEqual([]);
    expect(pageErrors, `Uncaught page errors at ${currentUrl}`).toEqual([]);
    expect(unexpectedConsoleErrors, `Browser console errors at ${currentUrl}`).toEqual([]);
  }, { auto: true }],
});

export { expect };

export async function signIn(page: Page, app: Stack): Promise<void> {
  await page.goto(`${app.webUrl}/login`);
  await expect(page.locator("#token")).toBeVisible();
  await page.locator("#token").fill(app.webToken);
  await page.locator("form.login-form button[type=submit]").click();
  await expect(page).toHaveURL(`${app.webUrl}/`);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(page.locator("#prompt-input")).toBeVisible();
}
