import { expect, signIn, test } from "../fixtures.js";

test("paginates, filters, renames, and deletes chats", async ({ page, app }) => {
  const projectTitles = Array.from({ length: 31 }, (_, index) => (
    `Project ${String(index + 1).padStart(2, "0")}`
  ));
  const seeds = await app.seedChats([...projectTitles, "Launch checklist"]);
  const launch = seeds.at(-1);
  const project31 = seeds[30];
  if (launch === undefined || project31 === undefined) throw new Error("Seed chats missing");

  await signIn(page, app);
  const rows = page.locator("#session-list .session-row");
  const loadMore = page.locator("#session-load-more");
  await expect(rows).toHaveCount(30);
  await expect(loadMore).toBeVisible();

  await loadMore.click();
  await expect(rows).toHaveCount(32);
  const ids = await rows.evaluateAll((elements) => (
    elements.map((element) => element.getAttribute("data-session-id"))
  ));
  expect(new Set(ids).size).toBe(32);
  await expect(loadMore).toBeHidden();

  const filter = page.locator("#session-filter");
  const filterRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/sessions" && url.searchParams.get("q") === "Launch";
  });
  await filter.fill("Launch");
  await filterRequest;
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".session-item")).toHaveText("Launch checklist");
  await expect(loadMore).toBeHidden();

  const clearRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/sessions" && url.searchParams.get("q") === null;
  });
  await filter.fill("");
  await clearRequest;
  await expect(rows).toHaveCount(30);
  await expect(loadMore).toBeVisible();

  const projectRow = page.locator(
    `#session-list .session-row[data-session-id="${project31.id}"]`,
  );
  await expect(projectRow).toBeVisible();
  await projectRow.locator(".session-rename").click();
  const renameInput = projectRow.locator(".session-rename-input");
  await expect(renameInput).toBeVisible();
  await renameInput.fill("Renamed project");
  await projectRow.locator(".session-rename-save").click();
  await expect(
    page.locator(`#session-list .session-row[data-session-id="${project31.id}"] .session-item`),
  ).toHaveText("Renamed project");

  const launchRow = page.locator(
    `#session-list .session-row[data-session-id="${launch.id}"]`,
  );
  await launchRow.locator(".session-item").click();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${launch.id}`));
  await expect(page.locator("#chat-title")).toHaveText("Launch checklist");

  await launchRow.locator(".session-delete").click();
  const launchConfirm = launchRow.locator(".inline-confirm");
  await expect(launchConfirm).toBeVisible();
  await expect(launchConfirm.locator(".inline-confirm-message")).toContainText('Delete chat "Launch checklist"?');
  await expect(launchConfirm.locator(".inline-confirm-cancel")).toBeFocused();
  await launchConfirm.locator(".inline-confirm-cancel").click();
  await expect(launchConfirm).toHaveCount(0);
  await expect(launchRow.locator(".session-delete")).toBeFocused();
  await expect(launchRow).toHaveCount(1);
  await expect(page.locator("#chat-title")).toHaveText("Launch checklist");
  expect(new URL(page.url()).searchParams.get("chat")).toBe(launch.id);

  await launchRow.locator(".session-delete").click();
  await expect(launchConfirm.locator(".inline-confirm-cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(launchConfirm).toHaveCount(0);
  await expect(launchRow).toHaveCount(1);
  await expect(launchRow.locator(".session-delete")).toBeFocused();
  await expect(page.locator("#chat-title")).toHaveText("Launch checklist");

  await launchRow.locator(".session-delete").click();
  await launchConfirm.locator(".inline-confirm-confirm").click();
  await expect(
    page.locator(`#session-list .session-row[data-session-id="${launch.id}"]`),
  ).toHaveCount(0);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  expect(new URL(page.url()).searchParams.get("chat")).toBeNull();
});

test("mobile sidebar drawer keeps inline chat delete confirmation in place on Escape", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const chat = await app.createChat("Mobile delete");
  app.writeHistory(chat.id, [
    { role: "user", text: "Hello" },
    { role: "assistant", text: "Ready" },
  ]);
  await signIn(page, app);
  await page.locator("#sidebar-toggle").click();
  await expect(page.locator("#sidebar")).toHaveAttribute("data-open", "true");
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  await expect(row).toBeVisible();
  await row.locator(".session-delete").click();
  const confirm = row.locator(".inline-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm.locator(".inline-confirm-cancel")).toBeFocused();
  const overflow = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth,
    document.body.scrollWidth,
  ) - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(page.locator("#sidebar")).toHaveAttribute("data-open", "true");
  await expect(page.locator("#sidebar")).toBeVisible();
  await expect(row).toHaveCount(1);
  await expect(row.locator(".session-delete")).toBeFocused();
  await row.locator(".session-delete").click();
  await row.locator(".inline-confirm-confirm").click();
  await expect(row).toHaveCount(0);
});

test("mobile palette chat delete opens the drawer with a visible focused confirmation", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const chat = await app.createChat("Palette delete");
  app.writeHistory(chat.id, [
    { role: "user", text: "Open chat" },
    { role: "assistant", text: "Ready" },
  ]);
  await signIn(page, app);
  await page.locator("#sidebar-toggle").click();
  await page.locator(`#session-list .session-row[data-session-id="${chat.id}"] .session-item`).click();
  await expect(page.locator("#chat-title")).toHaveText("Palette delete");
  const sidebar = page.locator("#sidebar");
  await expect(sidebar).not.toHaveAttribute("data-open", "true");

  const palette = page.locator("#command-palette");
  const deleteOption = page.locator(
    "#command-palette-results .palette-option",
    { hasText: "Delete current conversation" },
  );
  await page.locator("#command-palette-open").click();
  await expect(palette).toBeVisible();
  await page.locator("#command-palette-input").fill("delete");
  await deleteOption.click();
  await expect(palette).toBeHidden();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  const row = page.locator(`#session-list .session-row[data-session-id="${chat.id}"]`);
  const confirm = row.locator(".inline-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm.locator(".inline-confirm-cancel")).toBeFocused();
  await confirm.locator(".inline-confirm-cancel").click();
  await expect(confirm).toHaveCount(0);
  await expect(row.locator(".session-delete")).toBeFocused();
  await expect(row).toHaveCount(1);
  await expect(page.locator("#chat-title")).toHaveText("Palette delete");

  await page.keyboard.press("Escape");
  await expect(sidebar).not.toHaveAttribute("data-open", "true");
  await page.locator("#command-palette-open").click();
  await page.locator("#command-palette-input").fill("delete");
  await deleteOption.click();
  await expect(sidebar).toHaveAttribute("data-open", "true");
  await expect(confirm.locator(".inline-confirm-cancel")).toBeFocused();
  await confirm.locator(".inline-confirm-confirm").click();
  await expect(row).toHaveCount(0);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
});

test("ignores a stale chat snapshot during rapid selection", async ({ page, app }) => {
  const chatA = await app.createChat("Chat A");
  const chatB = await app.createChat("Chat B");
  await signIn(page, app);

  const rowA = page.locator(`#session-list .session-row[data-session-id="${chatA.id}"]`);
  const rowB = page.locator(`#session-list .session-row[data-session-id="${chatB.id}"]`);
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();

  let releaseA = (): void => {};
  const gate = new Promise<void>((resolvePromise) => { releaseA = resolvePromise; });
  let markRequested = (): void => {};
  const requested = new Promise<void>((resolvePromise) => { markRequested = resolvePromise; });
  const routePattern = new RegExp(`/api/sessions/${chatA.id}(\\?.*)?$`);
  await page.route(routePattern, async (route) => {
    if (route.request().method() === "GET") {
      markRequested();
      await gate;
    }
    await route.continue();
  });

  const aResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname === `/api/sessions/${chatA.id}`;
  });

  await rowA.locator(".session-item").click();
  await requested;
  await rowB.locator(".session-item").click();
  await expect(page).toHaveURL(new RegExp(`[?&]chat=${chatB.id}`));
  await expect(page.locator("#chat-title")).toHaveText("Chat B");
  await expect(rowB).toHaveAttribute("data-active", "true");
  await expect(rowA).toHaveAttribute("data-active", "false");

  releaseA();
  const response = await aResponse;
  await response.finished();
  await page.evaluate(() => new Promise<void>((resolvePromise) => {
    requestAnimationFrame(() => { resolvePromise(); });
  }));

  await expect(page.locator("#chat-title")).toHaveText("Chat B");
  await expect(rowB).toHaveAttribute("data-active", "true");
  await expect(rowA).toHaveAttribute("data-active", "false");
  expect(new URL(page.url()).searchParams.get("chat")).toBe(chatB.id);
  await page.unroute(routePattern);
});
