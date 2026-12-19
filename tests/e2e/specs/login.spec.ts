import { expect, signIn, test } from "../fixtures.js";

test("redirects unauthenticated users, rejects invalid tokens, and manages the login session", async ({ page, context, app }) => {
  await page.goto(`${app.webUrl}/`);
  await expect(page).toHaveURL(`${app.webUrl}/login`);
  await expect(page.locator("#token")).toBeVisible();

  await page.locator("#token").fill("not-the-token");
  await page.locator("form.login-form button[type=submit]").click();
  await expect(page).toHaveURL(`${app.webUrl}/login?error=1`);
  await expect(page.getByText("The token is not valid")).toBeVisible();

  await page.locator("#token").fill(app.webToken);
  await page.locator("form.login-form button[type=submit]").click();
  await expect(page).toHaveURL(`${app.webUrl}/`);
  await expect(page.locator("#chat-title")).toHaveText("New chat");

  const cookie = (await context.cookies()).find((entry) => entry.name === "pi_kit_auth");
  expect(cookie).toBeDefined();
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe("Strict");
  expect(cookie?.path).toBe("/");
  expect(cookie?.value).not.toBe(app.webToken);
  expect(cookie?.value ?? "").not.toContain(app.webToken);

  await page.reload();
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await expect(page.locator("#prompt-input")).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${app.webUrl}/login`);
  await expect(page.locator("#token")).toBeVisible();

  await page.goto(`${app.webUrl}/`);
  await expect(page).toHaveURL(`${app.webUrl}/login`);

  await signIn(page, app);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
});
