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

test("immediate locale switch keeps the login path, query, and hash", async ({ page, app }) => {
  await page.goto(`${app.webUrl}/login?error=1#token`);
  await expect(page.locator("#locale-login")).toHaveValue("en");
  await page.locator("#locale-login").selectOption("es");
  await expect(page).toHaveURL(`${app.webUrl}/login?error=1#token`);
  await expect(page.locator("#locale-login")).toHaveValue("es");
  await expect(page.locator("form.login-form button[type=submit]")).toHaveText("Ingresar");
  await expect(page.locator("form.login-form .form-error")).toHaveText("El token no es válido");

  await page.locator("#locale-login").selectOption("en");
  await expect(page).toHaveURL(`${app.webUrl}/login?error=1#token`);
  await expect(page.locator("#locale-login")).toHaveValue("en");
  await expect(page.locator("form.login-form button[type=submit]")).toHaveText("Sign in");
});

test("immediate locale switch in chat preserves the active chat query", async ({ page, app }) => {
  await signIn(page, app);
  const chat = await app.createChat("Locale chat");
  await page.goto(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#chat-title")).toHaveText("Locale chat");
  await expect(page.locator("#locale-switch")).toHaveValue("en");

  await page.locator("#locale-switch").selectOption("es");
  await expect(page).toHaveURL(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#locale-switch")).toHaveValue("es");
  await expect(page.locator("#chat-status-text")).toHaveText("Listo");
  await expect(page.locator("#chat-title")).toHaveText("Locale chat");

  await page.locator("#locale-switch").selectOption("en");
  await expect(page).toHaveURL(`${app.webUrl}/?chat=${chat.id}`);
  await expect(page.locator("#locale-switch")).toHaveValue("en");
  await expect(page.locator("#chat-status-text")).toHaveText("Ready");
});
