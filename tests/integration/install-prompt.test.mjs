import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const IPHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const IOS_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
const DESKTOP_CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function flush(times = 8) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
  }
}

function deferred() {
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

class FakeElement {
  constructor(tagName, document) {
    this.tagName = tagName.toLowerCase();
    this._document = document;
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.attributes = {};
    this.dataset = {};
    this.className = "";
    this.id = "";
    this.hidden = false;
    this.disabled = false;
    this.text = "";
    this.focusCount = 0;
  }

  get textContent() {
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.children = [];
    this.text = String(value);
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => typeof child.contains === "function" && child.contains(node));
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "id") this.id = String(value);
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  hasAttribute(name) {
    return Object.hasOwn(this.attributes, name);
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(type, event = {}) {
    const prepared = {
      type,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...event,
    };
    for (const listener of this.listeners.get(type) ?? []) listener(prepared);
    return prepared;
  }

  click() {
    this.dispatchEvent("click");
  }

  focus() {
    this.focusCount += 1;
    this._document.activeElement = this;
  }
}

async function mountInstallPrompt(t, options = {}) {
  const elements = {};
  const document = {
    activeElement: null,
    documentElement: { lang: options.locale ?? "en" },
    body: null,
    querySelector(selector) {
      if (!selector.startsWith("#")) throw new Error(`Unsupported selector: ${selector}`);
      return elements[selector.slice(1)] ?? null;
    },
  };
  document.body = new FakeElement("body", document);

  const create = (id, tagName, hidden = false) => {
    const element = new FakeElement(tagName, document);
    element.id = id;
    element.hidden = hidden;
    elements[id] = element;
    return element;
  };

  const root = create("install-prompt", "section", true);
  const description = create("install-prompt-description", "p");
  const ios = create("install-prompt-ios", "p", true);
  const action = create("install-prompt-action", "button", true);
  const dismiss = create("install-prompt-dismiss", "button");
  root.append(description, ios, action, dismiss);
  if (options.focusTarget === "token") create("token", "input");
  if (options.focusTarget === "prompt-input") create("prompt-input", "textarea");

  const storageValues = new Map();
  if (options.suppressed === true) {
    storageValues.set("pi_kit_install_prompt_suppressed", "1");
  }
  const storage = {
    getItem(key) {
      return storageValues.get(key) ?? null;
    },
    setItem(key, value) {
      storageValues.set(key, value);
    },
  };

  const windowListeners = new Map();
  const matchMedia = options.matchMedia ?? ((query) => ({
    matches: (options.displayModes ?? []).includes(query),
  }));
  const windowStub = {
    addEventListener(type, listener) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    matchMedia,
  };

  const navigatorValue = {
    userAgent: options.userAgent ?? DESKTOP_CHROME,
    platform: options.platform ?? "",
    maxTouchPoints: options.maxTouchPoints ?? 0,
    ...(options.userAgentData === undefined ? {} : { userAgentData: options.userAgentData }),
    ...(options.standalone === undefined ? {} : { standalone: options.standalone }),
  };

  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
  };
  globalThis.document = document;
  globalThis.window = windowStub;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: navigatorValue,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  t.after(() => {
    globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
    if (previous.navigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", previous.navigator);
    if (previous.localStorage === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", previous.localStorage);
  });

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  await jiti.import(resolve("web/scripts/install-prompt.ts"));

  const dispatchWindow = (type, event = {}) => {
    const prepared = {
      type,
      cancelable: false,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...event,
    };
    for (const listener of windowListeners.get(type) ?? []) listener(prepared);
    return prepared;
  };

  const installEvent = (promptCalls, outcomePromise) => dispatchWindow("beforeinstallprompt", {
    cancelable: true,
    prompt() {
      promptCalls.push("prompt");
      return Promise.resolve();
    },
    userChoice: outcomePromise,
  });

  return {
    document,
    elements,
    storageValues,
    dispatchWindow,
    installEvent,
    storage,
  };
}

test("desktop leaves the prompt hidden and does not prevent the browser event", async (t) => {
  const desktop = await mountInstallPrompt(t, { userAgent: DESKTOP_CHROME });
  assert.equal(desktop.elements["install-prompt"].hidden, true);
  const desktopEvent = desktop.installEvent([], Promise.resolve({ outcome: "accepted" }));
  assert.equal(desktopEvent.defaultPrevented, false, "desktop event must not be prevented");
  assert.equal(desktop.elements["install-prompt"].hidden, true);
});

test("standalone, suppressed, and unsupported mobile contexts stay hidden", async (t) => {
  const standalone = await mountInstallPrompt(t, {
    userAgent: ANDROID_CHROME,
    displayModes: ["(display-mode: standalone)"],
  });
  assert.equal(standalone.elements["install-prompt"].hidden, true);
  const standaloneEvent = standalone.installEvent([], Promise.resolve({ outcome: "accepted" }));
  assert.equal(standaloneEvent.defaultPrevented, false);
  assert.equal(standalone.elements["install-prompt"].hidden, true);
});

test("stored suppression keeps the prompt hidden before and after beforeinstallprompt", async (t) => {
  const suppressed = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME, suppressed: true });
  assert.equal(suppressed.elements["install-prompt"].hidden, true);
  const event = suppressed.installEvent([], Promise.resolve({ outcome: "accepted" }));
  assert.equal(event.defaultPrevented, false);
  assert.equal(suppressed.elements["install-prompt"].hidden, true);
});

test("unsupported mobile browser stays hidden until a native install event exists", async (t) => {
  const mobile = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME });
  assert.equal(mobile.elements["install-prompt"].hidden, true);
});

test("mobile eligible event prevents default, shows one banner, installs once, and suppresses repeats", async (t) => {
  const env = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME, focusTarget: "prompt-input" });
  const root = env.elements["install-prompt"];
  assert.equal(root.hidden, true);
  assert.equal(env.elements["install-prompt-action"].disabled, false);

  const firstCalls = [];
  const first = env.installEvent(firstCalls, Promise.resolve({ outcome: "accepted" }));
  assert.equal(first.defaultPrevented, true);
  assert.equal(root.hidden, false);
  assert.equal(root.dataset.variant, "native");
  assert.equal(env.elements["install-prompt-description"].hidden, false);
  assert.equal(env.elements["install-prompt-action"].hidden, false);
  assert.equal(env.elements["install-prompt-ios"].hidden, true);

  const secondCalls = [];
  const gate = deferred();
  const second = env.installEvent(secondCalls, gate.promise);
  assert.equal(second.defaultPrevented, true);
  assert.equal(root.hidden, false, "repeated beforeinstallprompt must update the single banner");

  env.elements["install-prompt-action"].click();
  assert.equal(env.elements["install-prompt-action"].disabled, true);
  assert.equal(firstCalls.length, 0, "only the latest deferred event is used");
  assert.equal(secondCalls.length, 1);
  gate.resolve({ outcome: "accepted" });
  await flush();
  assert.equal(root.hidden, true);
  assert.equal(env.elements["install-prompt-action"].disabled, false);
  assert.equal(env.storageValues.get("pi_kit_install_prompt_suppressed"), "1");

  const afterSuppression = env.installEvent([], Promise.resolve({ outcome: "accepted" }));
  assert.equal(afterSuppression.defaultPrevented, false);
  assert.equal(root.hidden, true);
  env.elements["install-prompt-action"].click();
  assert.equal(secondCalls.length, 1, "cleared deferred event is not prompted again");
});

test("dismiss hides, persists suppression, and restores focus from inside the banner", async (t) => {
  const env = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME, focusTarget: "token" });
  env.installEvent([], Promise.resolve({ outcome: "dismissed" }));
  const root = env.elements["install-prompt"];
  assert.equal(root.hidden, false);

  const dismiss = env.elements["install-prompt-dismiss"];
  dismiss.focus();
  dismiss.click();
  assert.equal(root.hidden, true);
  assert.equal(env.storageValues.get("pi_kit_install_prompt_suppressed"), "1");
  assert.equal(env.document.activeElement, env.elements.token);
  assert.equal(env.elements.token.focusCount, 1);
});

test("appinstalled hides and persists suppression", async (t) => {
  const env = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME });
  env.installEvent([], Promise.resolve({ outcome: "accepted" }));
  assert.equal(env.elements["install-prompt"].hidden, false);

  env.dispatchWindow("appinstalled");
  assert.equal(env.elements["install-prompt"].hidden, true);
  assert.equal(env.storageValues.get("pi_kit_install_prompt_suppressed"), "1");
});

test("storage events hide the banner only when the suppression key is set", async (t) => {
  const env = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME });
  env.installEvent([], Promise.resolve({ outcome: "accepted" }));
  const root = env.elements["install-prompt"];
  assert.equal(root.hidden, false);

  env.dispatchWindow("storage", { key: "unrelated" });
  assert.equal(root.hidden, false);
  env.dispatchWindow("storage", { key: "pi_kit_install_prompt_suppressed", newValue: null });
  assert.equal(root.hidden, false, "clearing suppression must not hide an open banner");
  env.dispatchWindow("storage", { key: "pi_kit_install_prompt_suppressed", newValue: "0" });
  assert.equal(root.hidden, false, "non-suppressed values must not hide an open banner");
  env.dispatchWindow("storage", { key: "pi_kit_install_prompt_suppressed", newValue: "1" });
  assert.equal(root.hidden, true);
});

test("iOS Safari shows the localized instructions-only variant", async (t) => {
  const ios = await mountInstallPrompt(t, { userAgent: IPHONE_SAFARI, maxTouchPoints: 5 });
  const root = ios.elements["install-prompt"];
  assert.equal(root.hidden, false);
  assert.equal(root.dataset.variant, "ios");
  assert.equal(ios.elements["install-prompt-description"].hidden, true);
  assert.equal(ios.elements["install-prompt-action"].hidden, true);
  assert.equal(ios.elements["install-prompt-ios"].hidden, false);
});

test("rejected prompt and userChoice are caught without unhandled rejections", async (t) => {
  const env = await mountInstallPrompt(t, { userAgent: ANDROID_CHROME });
  env.dispatchWindow("beforeinstallprompt", {
    cancelable: true,
    prompt() {
      return Promise.reject(new Error("prompt failed"));
    },
    userChoice: Promise.resolve({ outcome: "dismissed" }),
  });
  env.elements["install-prompt-action"].click();
  await flush();
  assert.equal(env.elements["install-prompt"].hidden, true);
  assert.equal(env.elements["install-prompt-action"].disabled, false);

  env.dispatchWindow("beforeinstallprompt", {
    cancelable: true,
    prompt() {
      return Promise.resolve();
    },
    userChoice: Promise.reject(new Error("choice failed")),
  });
  env.elements["install-prompt-action"].click();
  await flush();
  assert.equal(env.elements["install-prompt"].hidden, true);
  assert.equal(env.elements["install-prompt-action"].disabled, false);
});

test("install prompt markup, script, and styles satisfy the PWA and CSP contracts", () => {
  const component = readFileSync(resolve("web/components/install-prompt.astro"), "utf8");
  const login = readFileSync(resolve("web/pages/login.astro"), "utf8");
  const index = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/install-prompt.ts"), "utf8");
  const helper = readFileSync(resolve("web/lib/install-prompt.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");

  assert.match(component, /id="install-prompt"/);
  assert.match(component, /class="install-prompt"/);
  assert.match(component, /hidden/);
  assert.match(component, /aria-labelledby="install-prompt-title"/);
  assert.match(component, /src="\/icons\/icon-192\.png"/);
  assert.match(component, /width="48"/);
  assert.match(component, /height="48"/);
  assert.match(component, /alt=""/);
  for (const key of ["install.title", "install.description", "install.action", "install.dismiss", "install.ios_instructions"]) {
    assert.match(component, new RegExp(`translate\\(locale, "${key.replaceAll(".", "\\.")}"\\)`), `component must localize ${key}`);
  }
  assert.equal((component.match(/scripts\/install-prompt/g) ?? []).length, 1, "install script must be bundled once");
  assert.doesNotMatch(component, /innerHTML|onclick=|onerror=|https?:\/\//);

  for (const page of [login, index]) {
    assert.equal((page.match(/<InstallPrompt locale=\{locale\} \/>/g) ?? []).length, 1, "component must render once per page");
    assert.equal((page.match(/components\/install-prompt\.astro/g) ?? []).length, 1, "component must be imported once per page");
  }
  const loginCard = /<section class="login-card">([\s\S]*?)<\/section>/.exec(login)?.[1] ?? "";
  assert.match(loginCard, /<InstallPrompt locale=\{locale\} \/>/);
  const chatOrder = /<header class="chat-header">[\s\S]*?<\/header>([\s\S]*?)<p id="connection-error"/.exec(index)?.[1] ?? "";
  assert.match(chatOrder, /<InstallPrompt locale=\{locale\} \/>/);

  for (const source of [script, helper]) {
    assert.doesNotMatch(source, /innerHTML|eval\(|new Function|serviceWorker/);
    assert.doesNotMatch(source, /https?:\/\//);
  }
  assert.match(helper, /pi_kit_install_prompt_suppressed/);
  assert.match(script, /beforeinstallprompt/);
  assert.match(script, /appinstalled/);
  assert.match(script, /storage/);

  const installBlock = /\.install-prompt \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(installBlock, /position:\s*(?:fixed|absolute)/);
  assert.match(installBlock, /width: 100%/);
  assert.match(installBlock, /min-width: 0/);
  assert.match(css, /\.install-prompt-action, \.install-prompt-dismiss \{[^}]*min-height: 2\.75rem;/s);
  assert.match(css, /\.chat-panel > \.install-prompt \{[^}]*width: min\(820px, calc\(100% - var\(--chat-gutter-left\) - var\(--chat-gutter-right\)\)\)/s);
});
