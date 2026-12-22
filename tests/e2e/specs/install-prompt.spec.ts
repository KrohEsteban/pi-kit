import type { Page } from "@playwright/test";
import { expect, signIn, test } from "../fixtures.js";

const IPHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const IOS_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";

interface InstallPromptTestWindow extends Window {
  __installPromptCalls?: number;
  __installPromptPrevented?: boolean;
  __resolveInstallChoice?: (value: { outcome: "accepted" | "dismissed" }) => void;
}

async function addMobileChrome(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: { mobile: true },
    });
  });
}

async function addMobileStandalone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: { mobile: true },
    });
    const originalMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = ((query: string) => {
      if (query.includes("display-mode: standalone") || query.includes("display-mode: minimal-ui")) {
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener() {},
          removeListener() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() { return false; },
        } as MediaQueryList;
      }
      return originalMatchMedia(query);
    }) as typeof window.matchMedia;
  });
}

async function addIosBrowser(
  page: Page,
  userAgent: string,
  platform = "iPhone",
): Promise<void> {
  await page.addInitScript(({ agent, navigatorPlatform }) => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      get: () => agent,
    });
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      get: () => navigatorPlatform,
    });
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      get: () => 5,
    });
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: null,
    });
  }, { agent: userAgent, navigatorPlatform: platform });
}

async function dispatchBeforeInstallPrompt(
  page: Page,
  outcome: "accepted" | "dismissed" = "accepted",
  holdChoice = false,
): Promise<void> {
  await page.evaluate(({ choice, hold }) => {
    const testWindow = window as InstallPromptTestWindow;
    testWindow.__installPromptCalls = 0;
    const choicePromise = hold
      ? new Promise<{ outcome: "accepted" | "dismissed" }>((resolveChoice) => {
        testWindow.__resolveInstallChoice = resolveChoice;
      })
      : Promise.resolve({ outcome: choice });
    const event = new Event("beforeinstallprompt", { cancelable: true });
    Object.defineProperty(event, "prompt", {
      configurable: true,
      value: () => {
        testWindow.__installPromptCalls = (testWindow.__installPromptCalls ?? 0) + 1;
        return Promise.resolve();
      },
    });
    Object.defineProperty(event, "userChoice", {
      configurable: true,
      value: choicePromise,
    });
    testWindow.__installPromptPrevented = !window.dispatchEvent(event);
  }, { choice: outcome, hold: holdChoice });
}

async function resolveInstallChoice(page: Page, outcome: "accepted" | "dismissed"): Promise<void> {
  await page.evaluate((choice) => {
    const testWindow = window as InstallPromptTestWindow;
    testWindow.__resolveInstallChoice?.({ outcome: choice });
  }, outcome);
}

async function promptCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as InstallPromptTestWindow).__installPromptCalls ?? 0);
}

async function promptPrevented(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as InstallPromptTestWindow).__installPromptPrevented ?? false);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(async () => page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(doc.scrollWidth, document.body.scrollWidth) - doc.clientWidth;
  })).toBeLessThanOrEqual(1);
}

test("mobile Chrome shows one banner, prevents the native event, installs once, and persists suppression", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await addMobileChrome(page);
  await page.goto(`${app.webUrl}/login`);
  const banner = page.locator("#install-prompt");
  await expect(banner).toBeHidden();

  await dispatchBeforeInstallPrompt(page, "accepted", true);
  await dispatchBeforeInstallPrompt(page, "accepted", true);
  await expect(banner).toBeVisible();
  await expect(page.locator("#install-prompt")).toHaveCount(1);
  await expect(page.locator("#install-prompt-title")).toHaveText("Install pi-kit");
  await expect(page.locator("#install-prompt-description")).toBeVisible();
  await expect(page.locator("#install-prompt-ios")).toBeHidden();
  await expect(page.locator("#install-prompt-action")).toBeVisible();
  expect(await promptPrevented(page)).toBe(true);

  await page.locator("#install-prompt-action").click();
  await expect(page.locator("#install-prompt-action")).toBeDisabled();
  expect(await promptCalls(page)).toBe(1);
  await resolveInstallChoice(page, "accepted");
  await expect(banner).toBeHidden();
  await expect(page.locator("#install-prompt-action")).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem("pi_kit_install_prompt_suppressed"))).toBe("1");

  await dispatchBeforeInstallPrompt(page, "accepted", false);
  expect(await promptPrevented(page)).toBe(false);
  await expect(banner).toBeHidden();
  await page.reload();
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  await expect(banner).toBeHidden();
});

test("dismiss hides the banner, persists across login/chat/reload, and restores login focus", async ({ page, app }) => {
  await addMobileChrome(page);
  await page.goto(`${app.webUrl}/login`);
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  const banner = page.locator("#install-prompt");
  await expect(banner).toBeVisible();

  const dismiss = page.locator("#install-prompt-dismiss");
  await dismiss.focus();
  await dismiss.click();
  await expect(banner).toBeHidden();
  await expect(page.locator("#token")).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem("pi_kit_install_prompt_suppressed"))).toBe("1");

  await page.locator("#token").fill(app.webToken);
  await page.locator("form.login-form button[type=submit]").click();
  await expect(page).toHaveURL(`${app.webUrl}/`);
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  await expect(banner).toBeHidden();

  await page.reload();
  await expect(page.locator("#chat-title")).toHaveText("New chat");
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  await expect(banner).toBeHidden();
});

test("appinstalled hides the banner and persists suppression", async ({ page, app }) => {
  await addMobileChrome(page);
  await page.goto(`${app.webUrl}/login`);
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  await expect(page.locator("#install-prompt")).toBeVisible();

  await page.evaluate(() => { window.dispatchEvent(new Event("appinstalled")); });
  await expect(page.locator("#install-prompt")).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("pi_kit_install_prompt_suppressed"))).toBe("1");

  await page.reload();
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  await expect(page.locator("#install-prompt")).toBeHidden();
});

test("storage event from another tab hides the install banner", async ({ page, context, app }) => {
  await addMobileChrome(page);
  await page.goto(`${app.webUrl}/login`);
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  await expect(page.locator("#install-prompt")).toBeVisible();

  const otherTab = await context.newPage();
  await otherTab.goto(`${app.webUrl}/login`);
  await otherTab.evaluate(() => { localStorage.setItem("pi_kit_install_prompt_suppressed", "1"); });
  await expect(page.locator("#install-prompt")).toBeHidden();
  await otherTab.close();
});

test("iOS Safari shows instructions-only in EN and ES while iOS Chrome and iPad desktop Safari work as expected", async ({ page, context, app }) => {
  await addIosBrowser(page, IPHONE_SAFARI);
  await page.goto(`${app.webUrl}/login`);
  const banner = page.locator("#install-prompt");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("data-variant", "ios");
  await expect(page.locator("#install-prompt-title")).toHaveText("Install pi-kit");
  await expect(page.locator("#install-prompt-description")).toBeHidden();
  await expect(page.locator("#install-prompt-action")).toBeHidden();
  await expect(page.locator("#install-prompt-ios")).toBeVisible();
  await expect(page.locator("#install-prompt-ios")).toHaveText("Tap Share, then Add to Home Screen to install pi-kit.");
  await expect(page.locator("#install-prompt-dismiss")).toBeVisible();

  await context.addCookies([{ name: "pi_kit_locale", value: "es", url: app.webUrl }]);
  await page.reload();
  await expect(page.locator("#install-prompt-title")).toHaveText("Instalar pi-kit");
  await expect(page.locator("#install-prompt-ios")).toHaveText("Tocá Compartir y luego Agregar a pantalla de inicio para instalar pi-kit.");
  await expect(page.locator("#install-prompt-dismiss")).toHaveText("Ahora no");
});

test("iOS Chrome stays hidden without a native install event", async ({ page, app }) => {
  await addIosBrowser(page, IOS_CHROME);
  await page.goto(`${app.webUrl}/login`);
  await expect(page.locator("#install-prompt")).toBeHidden();
});

test("iPadOS desktop Safari touch UA shows the iOS instructions variant", async ({ page, app }) => {
  await addIosBrowser(page, IPAD_DESKTOP_SAFARI, "MacIntel");
  await page.goto(`${app.webUrl}/login`);
  await expect(page.locator("#install-prompt")).toBeVisible();
  await expect(page.locator("#install-prompt")).toHaveAttribute("data-variant", "ios");
});

test("desktop and standalone contexts leave the prompt hidden even with beforeinstallprompt", async ({ page, app }) => {
  await page.goto(`${app.webUrl}/login`);
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  expect(await promptPrevented(page)).toBe(false);
  await expect(page.locator("#install-prompt")).toBeHidden();
});

test("standalone mobile context stays hidden", async ({ page, app }) => {
  await addMobileStandalone(page);
  await page.goto(`${app.webUrl}/login`);
  await expect(page.locator("#install-prompt")).toBeHidden();
  await dispatchBeforeInstallPrompt(page, "accepted", false);
  expect(await promptPrevented(page)).toBe(false);
  await expect(page.locator("#install-prompt")).toBeHidden();
});

test("login install banner fits 320px and 390px without overflow and keeps 44px targets", async ({ page, app }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await addMobileChrome(page);
  await page.goto(`${app.webUrl}/login`);
  await dispatchBeforeInstallPrompt(page, "accepted", true);
  const banner = page.locator("#install-prompt");
  await expect(banner).toBeVisible();

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 640 });
    await expectNoHorizontalOverflow(page);
    const metrics = await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>("#install-prompt");
      const card = document.querySelector<HTMLElement>(".login-card");
      const action = document.querySelector<HTMLElement>("#install-prompt-action");
      const dismiss = document.querySelector<HTMLElement>("#install-prompt-dismiss");
      if (!root || !card || !action || !dismiss) throw new Error("missing login install prompt elements");
      const rootRect = root.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      return {
        position: getComputedStyle(root).position,
        rootLeft: rootRect.left,
        rootRight: rootRect.right,
        cardLeft: cardRect.left,
        cardRight: cardRect.right,
        overflow: root.scrollWidth - root.clientWidth,
        actionHeight: action.getBoundingClientRect().height,
        dismissHeight: dismiss.getBoundingClientRect().height,
        viewport: window.innerWidth,
      };
    });
    expect(metrics.position).not.toBe("fixed");
    expect(metrics.position).not.toBe("absolute");
    expect(metrics.rootLeft).toBeGreaterThanOrEqual(metrics.cardLeft - 0.5);
    expect(metrics.rootRight).toBeLessThanOrEqual(metrics.cardRight + 0.5);
    expect(metrics.rootRight).toBeLessThanOrEqual(metrics.viewport + 0.5);
    expect(metrics.overflow).toBeLessThanOrEqual(1);
    expect(metrics.actionHeight).toBeGreaterThanOrEqual(43.5);
    expect(metrics.dismissHeight).toBeGreaterThanOrEqual(43.5);
  }
});

test("chat install banner stays in flow at 320px and 390px without overlapping the composer and restores prompt focus", async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await addMobileChrome(page);
  await signIn(page, app);
  await dispatchBeforeInstallPrompt(page, "accepted", true);
  const banner = page.locator("#install-prompt");
  await expect(banner).toBeVisible();

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expectNoHorizontalOverflow(page);
    const metrics = await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>("#install-prompt");
      const header = document.querySelector<HTMLElement>(".chat-header");
      const connectionError = document.querySelector<HTMLElement>("#connection-error");
      const history = document.querySelector<HTMLElement>(".history-region");
      const composer = document.querySelector<HTMLElement>(".composer");
      const prompt = document.querySelector<HTMLElement>("#prompt-input");
      const action = document.querySelector<HTMLElement>("#install-prompt-action");
      const dismiss = document.querySelector<HTMLElement>("#install-prompt-dismiss");
      if (!root || !header || !connectionError || !history || !composer || !prompt || !action || !dismiss) {
        throw new Error("missing chat install prompt elements");
      }
      const rect = (element: HTMLElement) => element.getBoundingClientRect();
      const rootRect = rect(root);
      const headerRect = rect(header);
      const composerRect = rect(composer);
      const promptRect = rect(prompt);
      return {
        position: getComputedStyle(root).position,
        headerBottom: headerRect.bottom,
        rootTop: rootRect.top,
        rootBottom: rootRect.bottom,
        rootLeft: rootRect.left,
        rootRight: rootRect.right,
        rootOverflow: root.scrollWidth - root.clientWidth,
        beforeConnectionError: (root.compareDocumentPosition(connectionError) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        historyTop: rect(history).top,
        composerTop: composerRect.top,
        composerBottom: composerRect.bottom,
        promptBottom: promptRect.bottom,
        promptVisible: promptRect.width > 0 && promptRect.height > 0,
        actionHeight: rect(action).height,
        dismissHeight: rect(dismiss).height,
        actionRight: rect(action).right,
        dismissRight: rect(dismiss).right,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        documentOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
      };
    });
    expect(metrics.position).not.toBe("fixed");
    expect(metrics.position).not.toBe("absolute");
    expect(metrics.rootTop).toBeGreaterThanOrEqual(metrics.headerBottom - 1);
    expect(metrics.beforeConnectionError).toBe(true);
    expect(metrics.rootBottom).toBeLessThanOrEqual(metrics.historyTop + 1);
    expect(metrics.rootBottom).toBeLessThan(metrics.composerTop);
    expect(metrics.rootLeft).toBeGreaterThanOrEqual(0);
    expect(metrics.rootRight).toBeLessThanOrEqual(metrics.viewportWidth + 0.5);
    expect(metrics.rootOverflow).toBeLessThanOrEqual(1);
    expect(metrics.documentOverflow).toBeLessThanOrEqual(1);
    expect(metrics.promptVisible).toBe(true);
    expect(metrics.composerBottom).toBeLessThanOrEqual(metrics.viewportHeight + 0.5);
    expect(metrics.promptBottom).toBeLessThanOrEqual(metrics.viewportHeight + 0.5);
    expect(metrics.actionHeight).toBeGreaterThanOrEqual(43.5);
    expect(metrics.dismissHeight).toBeGreaterThanOrEqual(43.5);
    expect(metrics.actionRight).toBeLessThanOrEqual(metrics.rootRight + 0.5);
    expect(metrics.dismissRight).toBeLessThanOrEqual(metrics.rootRight + 0.5);
  }

  const dismiss = page.locator("#install-prompt-dismiss");
  await dismiss.focus();
  await dismiss.click();
  await expect(banner).toBeHidden();
  await expect(page.locator("#prompt-input")).toBeFocused();
  await expect(page.locator(".composer")).toBeVisible();
});
