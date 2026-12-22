import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { createJiti } from "jiti";

async function flush(times = 12) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
  }
}

function jsonResponse(body, ok = true, status = ok ? 200 : 400) {
  return { ok, status, json: async () => body };
}

class FakeClassList {
  constructor(element) {
    this.element = element;
  }

  add(name) {
    const names = new Set(this.element.className.split(/\s+/).filter(Boolean));
    names.add(name);
    this.element.className = [...names].join(" ");
  }

  remove(name) {
    const names = new Set(this.element.className.split(/\s+/).filter(Boolean));
    names.delete(name);
    this.element.className = [...names].join(" ");
  }

  contains(name) {
    return this.element.className.split(/\s+/).includes(name);
  }
}

function matchesSelector(element, selector) {
  const match = /^([a-z0-9]*)((?:\.[A-Za-z0-9_-]+)*)$/.exec(selector);
  if (match === null) throw new Error(`Unsupported selector: ${selector}`);
  const [, tag, classes] = match;
  if (tag !== "" && element.tagName !== tag) return false;
  if (classes !== undefined) {
    for (const name of classes.split(".").filter(Boolean)) {
      if (!element.classList.contains(name)) return false;
    }
  }
  return true;
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toLowerCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.value = "";
    this.files = [];
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.scrollIntoViewCalls = [];
    this.clientHeight = 0;
    this.scrollWidth = 0;
    this.clientWidth = 0;
    this.text = "";
    this.open = false;
    this.maxLength = undefined;
    this.rows = undefined;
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

  prepend(...nodes) {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      node.parentNode = this;
      this.children.unshift(node);
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.text = "";
    this.append(...nodes);
  }

  remove() {
    if (this.parentNode === null) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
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

  scrollTo(options = {}) {
    if (typeof options === "number") {
      this.scrollTop = options;
      return;
    }
    if (options !== null && typeof options === "object" && typeof options.top === "number") {
      this.scrollTop = options.top;
    }
  }

  scrollIntoView(options = {}) {
    this.scrollIntoViewCalls.push(options);
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  focus() {
    this.focusCount += 1;
    if (this._document !== undefined) this._document.activeElement = this;
  }

  showModal() {
    this.open = true;
    this.setAttribute("open", "");
  }

  close() {
    this.open = false;
    this.removeAttribute("open");
  }

  requestSubmit() {
    this.dispatchEvent("submit");
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (typeof child.tagName !== "string") continue;
      if (matchesSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested !== null) return nested;
    }
    return null;
  }

  querySelectorAll(selector, out = []) {
    for (const child of this.children) {
      if (typeof child.tagName !== "string") continue;
      if (matchesSelector(child, selector)) out.push(child);
      child.querySelectorAll(selector, out);
    }
    return out;
  }
}

function collectElements(node, predicate, out = []) {
  if (node !== null && typeof node === "object" && typeof node.tagName === "string") {
    if (predicate(node)) out.push(node);
  }
  for (const child of node?.children ?? []) collectElements(child, predicate, out);
  return out;
}

function renderedTimeline(messages) {
  return messages.children.map((child) => {
    if (typeof child.tagName !== "string") return `text:${child.textContent}`;
    if (child.classList.contains("notice")) return `notice:${child.dataset.noticeId}`;
    if (child.classList.contains("message")) {
      const text = child.querySelector(".message-text")?.textContent;
      if (typeof text === "string") return `message:${text}`;
    }
    return `other:${child.className}`;
  });
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

const SLASH_SKILL_NAMES = [
  "architecture",
  "build-project",
  "ci-cd",
  "code-review",
  "conventions",
  "create-pr",
  "docker",
  "pi-kit-maintenance",
  "project-layout",
  "quality-gates",
  "security",
  "testing",
];

const SLASH_COMMANDS = [
  { name: "pi-kit", description: "Operate the pi-kit runtime", source: "extension" },
  { name: "pi-kit-status", description: "Show the runtime status", source: "prompt" },
  ...SLASH_SKILL_NAMES.map((name) => ({
    name: `skill:${name}`,
    description: name === "quality-gates" ? "Testing and quality gates" : `Guide for ${name}`,
    source: "skill",
  })),
];

function slashActiveOption(menu, input) {
  const activeId = input.getAttribute("aria-activedescendant");
  if (activeId === null) return null;
  return menu.querySelectorAll(".slash-item").find((option) => option.getAttribute("id") === activeId) ?? null;
}

function assertSlashMenuOpenAria(input, menu, expectedIndex, message) {
  const options = menu.querySelectorAll(".slash-item");
  assert.equal(menu.hidden, false, `${message}: menu is visible`);
  assert.equal(input.getAttribute("aria-expanded"), "true", `${message}: expanded`);
  const ids = options.map((option) => option.getAttribute("id"));
  assert.ok(
    ids.every((id) => typeof id === "string" && id.startsWith(`${menu.id}-option-`)),
    `${message}: option ids derive from listbox id`,
  );
  assert.equal(new Set(ids).size, ids.length, `${message}: option ids are unique`);
  assert.equal(
    options.filter((option) => option.getAttribute("aria-selected") === "true").length,
    1,
    `${message}: exactly one option selected`,
  );
  assert.equal(options[expectedIndex].getAttribute("aria-selected"), "true", `${message}: expected option selected`);
  assert.equal(
    input.getAttribute("aria-activedescendant"),
    options[expectedIndex].getAttribute("id"),
    `${message}: activedescendant matches selected option`,
  );
  assert.equal(slashActiveOption(menu, input), options[expectedIndex], `${message}: activedescendant resolves`);
}

function assertSlashMenuClosedAria(input, menu, message) {
  assert.equal(menu.hidden, true, `${message}: menu is hidden`);
  assert.equal(input.getAttribute("aria-expanded"), "false", `${message}: collapsed`);
  assert.equal(input.getAttribute("aria-activedescendant"), null, `${message}: no stale activedescendant`);
}

const ELEMENT_TAGS = {
  "session-list": "nav",
  "session-filter": "input",
  "session-load-more": "button",
  messages: "section",
  "chat-title": "h2",
  "chat-status": "p",
  "chat-status-text": "span",
  "prompt-form": "form",
  "prompt-input": "textarea",
  "new-chat": "button",
  "cancel-run": "button",
  "send-prompt": "button",
  "file-input": "input",
  attachments: "div",
  "slash-menu": "div",
  "composer-error": "p",
  "connection-error": "p",
  "load-older": "button",
  "history-error": "p",
  "jump-latest": "button",
  "session-error": "p",
  "extension-ui-dialog": "dialog",
  sidebar: "aside",
  "sidebar-backdrop": "div",
  "sidebar-toggle": "button",
  "sidebar-close": "button",
  "chat-panel": "main",
};

async function mountChat(t, options = {}) {
  const elements = {};
  for (const [id, tag] of Object.entries(ELEMENT_TAGS)) {
    const element = new FakeElement(tag);
    element.setAttribute("id", id);
    elements[id] = element;
  }
  if (options.notifications === true) {
    for (const id of ["notification-badge", "notification-badge-label"]) {
      const element = new FakeElement("span");
      element.setAttribute("id", id);
      elements[id] = element;
    }
  }
  elements["cancel-run"].hidden = true;
  elements["session-load-more"].hidden = true;
  elements["session-load-more"].type = "button";
  elements["session-filter"].type = "search";
  elements["composer-error"].hidden = true;
  elements["composer-error"].setAttribute("role", "alert");
  elements["composer-error"].classList.add("form-error");
  elements["connection-error"].hidden = true;
  elements["connection-error"].setAttribute("role", "alert");
  elements["connection-error"].classList.add("form-error");
  elements["history-error"].hidden = true;
  elements["history-error"].setAttribute("role", "alert");
  elements["history-error"].classList.add("form-error");
  elements["load-older"].hidden = true;
  elements["load-older"].type = "button";
  elements["jump-latest"].hidden = true;
  elements["jump-latest"].type = "button";
  elements["jump-latest"].setAttribute("aria-controls", "messages");
  elements.messages.setAttribute("tabindex", "-1");
  elements["sidebar-toggle"].type = "button";
  elements["sidebar-toggle"].setAttribute("aria-controls", "sidebar");
  elements["sidebar-toggle"].setAttribute("aria-expanded", "false");
  elements["sidebar-close"].type = "button";
  elements["sidebar-backdrop"].hidden = true;
  elements["sidebar-backdrop"].setAttribute("aria-hidden", "true");
  elements.sidebar.append(
    elements["sidebar-close"],
    elements["new-chat"],
    elements["session-filter"],
    elements["session-list"],
    elements["session-load-more"],
    elements["session-error"],
  );
  elements["session-error"].hidden = true;
  elements["session-error"].setAttribute("role", "alert");
  elements["session-error"].classList.add("form-error");
  elements.attachments.hidden = true;
  elements["prompt-input"].setAttribute("aria-controls", "slash-menu");
  elements["prompt-input"].setAttribute("aria-haspopup", "listbox");
  elements["prompt-input"].setAttribute("aria-expanded", "false");
  elements["prompt-input"].setAttribute("aria-autocomplete", "list");
  elements["slash-menu"].hidden = true;
  elements["slash-menu"].setAttribute("role", "listbox");
  elements["slash-menu"].setAttribute("aria-label", options.locale === "es" ? "Comandos" : "Commands");
  elements["extension-ui-dialog"].setAttribute("aria-labelledby", "extension-ui-title");

  const documentListeners = new Map();
  const documentElement = new FakeElement("html");
  documentElement.lang = options.locale === "es" ? "es" : "en";
  const bodyElement = new FakeElement("body");
  const initialVisibility = options.visibilityState ?? "visible";
  const document = {
    documentElement,
    body: bodyElement,
    activeElement: null,
    visibilityState: initialVisibility,
    hidden: initialVisibility === "hidden",
    listeners: documentListeners,
    addEventListener(type, listener) {
      const list = documentListeners.get(type) ?? [];
      list.push(listener);
      documentListeners.set(type, list);
    },
    dispatchEvent(type, event = {}) {
      const prepared = {
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...event,
      };
      for (const listener of documentListeners.get(type) ?? []) listener(prepared);
      return prepared;
    },
    querySelector(selector) {
      if (!selector.startsWith("#")) throw new Error(`Unsupported document selector: ${selector}`);
      return elements[selector.slice(1)] ?? null;
    },
    createElement(tag) {
      const element = new FakeElement(tag);
      element._document = document;
      return element;
    },
    createElementNS(_namespace, tag) {
      return new FakeElement(tag);
    },
    createTextNode(value) {
      return {
        nodeType: 3,
        textContent: String(value),
        parentNode: null,
        remove() {
          if (this.parentNode === null) return;
          const index = this.parentNode.children.indexOf(this);
          if (index >= 0) this.parentNode.children.splice(index, 1);
          this.parentNode = null;
        },
      };
    },
  };

  documentElement._document = document;
  bodyElement._document = document;
  for (const element of Object.values(elements)) element._document = document;
  const fetchCalls = [];
  const fetchStub = async (path, init = {}) => {
    fetchCalls.push({ path, method: init.method ?? "GET", body: init.body });
    if (options.fetch !== undefined) {
      const response = await options.fetch(path, init);
      if (response !== undefined) return response;
    }
    if (path === "/api/sessions" || path.startsWith("/api/sessions?")) {
      return jsonResponse({ sessions: options.sessions ?? [], nextCursor: options.nextCursor ?? null });
    }
    if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
    if (path.endsWith("/prompt")) return jsonResponse({ accepted: true });
    if (path.endsWith("/cancel")) return jsonResponse({ cancelled: true });
    const id = path.split("?")[0].split("/").pop();
    return jsonResponse({ summary: { id, title: "Chat", busy: false }, messages: [] });
  };

  const eventSources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      this.closed = false;
      this.readyState = 1;
      eventSources.push(this);
    }

    emit(data) {
      if (typeof data === "object" && data !== null && data.type === "ready") this.readyState = 1;
      if (this.onmessage !== null) this.onmessage({ data: JSON.stringify(data) });
    }

    fail() {
      this.readyState = 0;
      if (this.onerror !== null) this.onerror({});
    }

    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }

  const confirmCalls = [];
  const historyCalls = [];
  const locationStub = { href: options.location ?? "http://localhost/" };
  Object.defineProperty(locationStub, "search", {
    get() { return new URL(this.href).search; },
  });
  const windowListeners = new Map();
  let maxWidthMatches = options.mobile === true;
  let pointerCoarseMatches = options.pointerCoarse === true;
  const maxWidthListeners = new Set();
  const pointerListeners = new Set();
  const maxWidthQuery = {
    media: "(max-width: 767px)",
    get matches() { return maxWidthMatches; },
    addEventListener(type, listener) {
      if (type === "change") maxWidthListeners.add(listener);
    },
  };
  const pointerQuery = {
    media: "(pointer: coarse)",
    get matches() { return pointerCoarseMatches; },
    addEventListener(type, listener) {
      if (type === "change") pointerListeners.add(listener);
    },
  };
  const windowStub = {
    confirm(message) {
      confirmCalls.push(message);
      const result = options.confirm ?? true;
      return typeof result === "function" ? Boolean(result(message)) : Boolean(result);
    },
    addEventListener(type, listener) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    location: locationStub,
    history: {
      pushState(state, title, url) {
        historyCalls.push({ method: "push", state, title, url });
        if (typeof url === "string") locationStub.href = new URL(url, locationStub.href).href;
      },
      replaceState(state, title, url) {
        historyCalls.push({ method: "replace", state, title, url });
        if (typeof url === "string") locationStub.href = new URL(url, locationStub.href).href;
      },
    },
  };
  if (options.matchMedia === true) {
    windowStub.matchMedia = (query) => {
      if (query === "(max-width: 767px)") return maxWidthQuery;
      if (query === "(pointer: coarse)") return pointerQuery;
      throw new Error(`Unexpected media query: ${query}`);
    };
  }
  if (typeof options.innerWidth === "number") windowStub.innerWidth = options.innerWidth;
  const previous = {
    document: globalThis.document,
    EventSource: globalThis.EventSource,
    fetch: globalThis.fetch,
    window: globalThis.window,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };
  globalThis.document = document;
  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = fetchStub;
  globalThis.window = windowStub;
  if (typeof options.maxTouchPoints === "number") {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { maxTouchPoints: options.maxTouchPoints },
    });
  }
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.EventSource = previous.EventSource;
    globalThis.fetch = previous.fetch;
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
    if (previous.navigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", previous.navigator);
  });

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  await jiti.import(resolve("web/scripts/chat.ts"));
  await flush();
  const dispatchWindowEvent = (type, event = {}) => {
    for (const listener of windowListeners.get(type) ?? []) listener(event);
  };
  const setMediaMatches = (value) => {
    maxWidthMatches = Boolean(value);
    for (const listener of maxWidthListeners) listener({ matches: maxWidthMatches, media: maxWidthQuery.media });
  };
  const setPointerCoarse = (value) => {
    pointerCoarseMatches = Boolean(value);
    for (const listener of pointerListeners) listener({ matches: pointerCoarseMatches, media: pointerQuery.media });
  };
  const setInnerWidth = (value) => { windowStub.innerWidth = value; };
  const setVisibility = (state) => {
    document.visibilityState = state;
    document.hidden = state === "hidden";
    document.dispatchEvent("visibilitychange");
  };
  return {
    document,
    elements,
    fetchCalls,
    eventSources,
    confirmCalls,
    historyCalls,
    locationStub,
    windowStub,
    mediaQuery: maxWidthQuery,
    pointerQuery,
    setMediaMatches,
    setPointerCoarse,
    setInnerWidth,
    setVisibility,
    dispatchWindowEvent,
    dispatchDocumentEvent: document.dispatchEvent,
  };
}

test("stale chat selection responses are ignored", { timeout: 20_000 }, async (t) => {
  let releaseFirst;
  const firstGate = new Promise((resolvePromise) => { releaseFirst = resolvePromise; });
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        await firstGate;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: true },
          messages: [{ id: "m1", role: "assistant", text: "from A" }],
        });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "m2", role: "assistant", text: "from B" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") {
        return jsonResponse({ commands: [{ name: "cmd-a", description: "A", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b/commands") {
        return jsonResponse({ commands: [{ name: "cmd-b", description: "B", source: "extension" }] });
      }
      return undefined;
    },
  });

  const buttons = chat.elements["session-list"].querySelectorAll(".session-item");
  assert.equal(buttons.length, 2);
  buttons.find((button) => button.textContent === "Chat A").click();
  await flush();
  buttons.find((button) => button.textContent === "Chat B").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.ok(chat.elements.messages.textContent.includes("from B"));
  assert.equal(chat.elements["cancel-run"].hidden, true);

  releaseFirst();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.ok(!chat.elements.messages.textContent.includes("from A"));
  assert.equal(chat.elements["cancel-run"].hidden, true);

  chat.elements["prompt-input"].value = "/";
  chat.elements["prompt-input"].dispatchEvent("input");
  await flush();
  const palette = chat.elements["slash-menu"].textContent;
  assert.ok(palette.includes("cmd-b"));
  assert.ok(!palette.includes("cmd-a"));
});

test("attachment-only prompts submit and clear the composer", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let promptBody;
  const chat = await mountChat(t, {
    sessions,
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const file = new File(["hello"], "note.txt", { type: "text/plain" });
  chat.elements["file-input"].files = [file];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  const attachmentChip = chat.elements.attachments.children[0];
  const attachmentName = attachmentChip.children.find((child) => child.classList.contains("attachment-name"));
  assert.ok(attachmentName !== undefined, "attachment filename has layout class");
  assert.equal(attachmentName.textContent, "note.txt");
  assert.equal(chat.elements["prompt-input"].value, "");

  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(promptBody !== undefined, "prompt request was sent");
  assert.equal(promptBody.text, "");
  assert.equal(promptBody.attachments.length, 1);
  assert.deepEqual(promptBody.attachments[0], {
    name: "note.txt",
    mimeType: "text/plain",
    data: Buffer.from("hello").toString("base64"),
  });
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements["composer-error"].hidden, true);
});

test("empty submission shows an accessible composer error and sends nothing", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  const error = chat.elements["composer-error"];
  assert.equal(error.hidden, false);
  assert.equal(error.getAttribute("role"), "alert");
  assert.equal(error.textContent, "Write a message or attach a file.");
  assert.equal(chat.elements.messages.querySelector(".form-error"), null);
  assert.equal(chat.elements.messages.children.length, 0);
  assert.ok(!chat.fetchCalls.some((call) => call.path.endsWith("/prompt")));
});

test("file input resets so the same file can be attached again after removal", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const input = chat.elements["file-input"];
  const file = new File(["again"], "again.txt", { type: "text/plain" });
  input.value = "again.txt";
  input.files = [file];
  input.dispatchEvent("change");
  assert.equal(input.value, "");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);

  const chip = chat.elements.attachments.children[0];
  const removeButton = chip.children.find((child) => child.tagName === "button");
  removeButton.click();
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(input.value, "");

  input.value = "again.txt";
  input.files = [file];
  input.dispatchEvent("change");
  assert.equal(input.value, "");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
});

test("Spanish catalog localizes composer and attachment errors", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [], locale: "es" });
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "Escribí un mensaje o adjuntá un archivo.");
  const input = chat.elements["file-input"];
  input.files = Array.from({ length: 11 }, (_, index) => new File(["x"], `f${index}.txt`, { type: "text/plain" }));
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "Máximo 10 adjuntos.");

  const clearAttachments = () => {
    while (chat.elements.attachments.children.length > 0) {
      const chip = chat.elements.attachments.children[0];
      chip.children.find((child) => child.tagName === "button").click();
    }
  };
  clearAttachments();
  const bigFile = { name: "big.bin", type: "application/octet-stream", size: 11 * 1024 * 1024 };
  input.files = [bigFile];
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "\"big.bin\" supera 10 MiB.");

  const large = (name) => ({ name, type: "application/octet-stream", size: 9 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(1) });
  input.files = [large("a.bin"), large("b.bin"), large("c.bin")];
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "Los adjuntos superan 25 MiB en total.");
});

test("English chat client localizes avatars and tool output", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [
      { id: "u1", role: "user", text: "hi" },
      { id: "a1", role: "assistant", text: "hello" },
      { id: "t1", role: "tool", text: "raw" },
    ],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const avatars = collectElements(chat.elements.messages, (element) => element.classList.contains("avatar")).map((element) => element.textContent);
  assert.ok(avatars.includes("YOU"));
  assert.ok(!avatars.includes("TÚ"));
  assert.ok(avatars.includes("π"));
  assert.ok(avatars.includes("⚙"));

  const [events] = chat.eventSources;
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "done",
    args: "ls",
    output: "file.txt",
  });
  await flush();
  const toolOutput = chat.elements.messages.querySelector(".tool-output");
  assert.ok(toolOutput);
  assert.equal(toolOutput.querySelector(".tool-section-label").textContent, "Output");
  assert.equal(toolOutput.querySelector("pre").textContent, "file.txt");
  const card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.tagName, "details");
  assert.equal(card.open, false, "live tool cards start closed");
  assert.equal(card.querySelector(".tool-label").textContent, "Tool");
  assert.equal(card.querySelector(".tool-args").textContent, "ls");
});

test("Spanish chat client localizes avatars and tool output", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [
      { id: "u1", role: "user", text: "hi" },
      { id: "a1", role: "assistant", text: "hello" },
      { id: "t1", role: "tool", text: "raw" },
    ],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "es",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const avatars = collectElements(chat.elements.messages, (element) => element.classList.contains("avatar")).map((element) => element.textContent);
  assert.ok(avatars.includes("TÚ"));
  assert.ok(!avatars.includes("YOU"));
  assert.ok(avatars.includes("π"));
  assert.ok(avatars.includes("⚙"));

  const [events] = chat.eventSources;
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "done",
    args: "ls",
    output: "file.txt",
  });
  await flush();
  const toolOutput = chat.elements.messages.querySelector(".tool-output");
  assert.ok(toolOutput);
  assert.equal(toolOutput.querySelector(".tool-section-label").textContent, "Resultado");
  assert.equal(toolOutput.querySelector("pre").textContent, "file.txt");
  const card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.tagName, "details");
  assert.equal(card.open, false, "live tool cards start closed");
  assert.equal(card.querySelector(".tool-label").textContent, "Herramienta");
});

test("attachment validation errors render near the composer, not in messages", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const input = chat.elements["file-input"];
  const tooMany = Array.from({ length: 11 }, (_, index) => new File(["x"], `f${index}.txt`, { type: "text/plain" }));
  input.files = tooMany;
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "At most 10 attachments.");
  assert.equal(chat.elements["composer-error"].getAttribute("role"), "alert");
  assert.equal(chat.elements.messages.querySelector(".form-error"), null);
  assert.equal(chat.elements.messages.querySelector(".notice"), null);

  while (chat.elements.attachments.children.length > 0) {
    const chip = chat.elements.attachments.children[0];
    chip.children.find((child) => child.tagName === "button").click();
  }
  const bigFile = { name: "big.bin", type: "application/octet-stream", size: 11 * 1024 * 1024 };
  input.files = [bigFile];
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "\"big.bin\" exceeds 10 MiB.");
  assert.equal(chat.elements.messages.querySelector(".form-error"), null);

  const large = (name) => ({ name, type: "application/octet-stream", size: 9 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(1) });
  input.files = [large("a.bin"), large("b.bin"), large("c.bin")];
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "Attachments exceed 25 MiB total.");
});

test("reconnect reloads sessions and replaces in-progress chat rendering from the snapshot", { timeout: 20_000 }, async (t) => {
  let snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [{ id: "m1", role: "user", text: "hello" }],
  };
  let sessionList = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions: sessionList,
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionList });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements.messages.textContent.includes("hello"));

  events.emit({ type: "delta", chatId: "chat-a", text: "partial answer" });
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "running",
    args: "ls",
  });
  assert.ok(chat.elements.messages.textContent.includes("partial answer"));
  assert.notEqual(chat.elements.messages.querySelector(".tool-card"), null);

  snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: true },
    messages: [
      { id: "m1", role: "user", text: "hello" },
      { id: "m2", role: "assistant", text: "snapshot final" },
    ],
  };
  sessionList = [
    { id: "chat-a", title: "Chat A", busy: true },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const snapshotCallsBefore = chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a?limit=30").length;
  events.fail();
  assert.equal(chat.elements["connection-error"].hidden, true, "transient errors must not flash the banner");
  assert.equal(chat.elements["connection-error"].getAttribute("role"), "alert");

  events.emit({ type: "ready" });
  await flush();
  const snapshotCallsAfter = chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a?limit=30").length;
  assert.ok(snapshotCallsAfter > snapshotCallsBefore, "reconnect must fetch a fresh chat snapshot");
  assert.equal(chat.elements["connection-error"].hidden, true);
  assert.ok(chat.elements["session-list"].textContent.includes("Chat B"));
  assert.ok(chat.elements.messages.textContent.includes("snapshot final"));
  assert.ok(!chat.elements.messages.textContent.includes("partial answer"));
  assert.equal(chat.elements.messages.querySelector(".tool-card"), null);
  assert.equal(chat.elements["cancel-run"].hidden, false, "busy state comes from the snapshot");
  assert.equal(chat.elements["send-prompt"].hidden, true);

  events.emit({ type: "delta", chatId: "chat-a", text: "continued" });
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "m3", role: "assistant", text: "persisted final" },
  });
  const text = chat.elements.messages.textContent;
  assert.ok(text.includes("persisted final"));
  assert.equal(text.split("persisted final").length - 1, 1);
  assert.ok(!text.includes("continued"), "final persisted message replaces the live bubble");
  assert.equal(chat.elements.messages.querySelector(".streaming"), null);
});

test("engine unavailability shows a connection error and recovers on reconnect", { timeout: 20_000 }, async (t) => {
  let engineUp = false;
  const chat = await mountChat(t, {
    sessions: [],
    fetch: async (path) => {
      if (!engineUp) {
        return jsonResponse({ code: "engine_unavailable", message: "The Pi engine is unavailable" }, false, 502);
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: [{ id: "chat-a", title: "Chat A", busy: false }] });
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  events.fail();
  await flush();
  assert.equal(chat.elements["connection-error"].hidden, true, "banner waits for the grace period");
  assert.equal(chat.elements["session-list"].children.length, 0);

  await delay(5_100);
  assert.equal(chat.elements["connection-error"].hidden, false);
  assert.equal(chat.elements["connection-error"].getAttribute("role"), "alert");
  assert.match(chat.elements["connection-error"].textContent, /Connection to the Pi engine was lost/);

  engineUp = true;
  events.emit({ type: "ready" });
  await flush();
  assert.equal(chat.elements["connection-error"].hidden, true);
  assert.ok(chat.elements["session-list"].textContent.includes("Chat A"));
});

test("connection banner waits for one grace period, stays hidden when backgrounded, and restarts grace on return", { timeout: 30_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const [events] = chat.eventSources;
  events.fail();
  assert.equal(chat.elements["connection-error"].hidden, true);
  assert.equal(chat.elements["connection-error"].textContent, "");

  await delay(3_000);
  events.fail();
  assert.equal(chat.elements["connection-error"].hidden, true, "repeated errors must not show early");
  await delay(2_200);
  assert.equal(chat.elements["connection-error"].hidden, false, "banner shows after one grace period");
  assert.match(chat.elements["connection-error"].textContent, /Connection to the Pi engine was lost/);

  chat.setVisibility("hidden");
  assert.equal(chat.elements["connection-error"].hidden, true, "banner is not shown while hidden");
  chat.setVisibility("visible");
  assert.equal(chat.elements["connection-error"].hidden, true, "returning restarts the grace period");
  const latestEvents = chat.eventSources.filter((source) => source.url === "/api/events").at(-1);
  assert.ok(latestEvents);
  latestEvents.readyState = 0;
  await delay(4_000);
  assert.equal(chat.elements["connection-error"].hidden, true);
  await delay(1_200);
  assert.equal(chat.elements["connection-error"].hidden, false, "banner returns while the reopened stream is not ready");

  latestEvents.emit({ type: "ready" });
  await flush();
  assert.equal(chat.elements["connection-error"].hidden, true);
});

test("connection grace accepts only a positive finite test override and otherwise keeps the default", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const [events] = chat.eventSources;

  chat.windowStub.__PI_KIT_CONNECTION_GRACE_MS__ = 0;
  events.fail();
  await delay(80);
  assert.equal(chat.elements["connection-error"].hidden, true, "non-positive override falls back to default grace");
  events.emit({ type: "ready" });
  await flush();

  chat.windowStub.__PI_KIT_CONNECTION_GRACE_MS__ = Number.POSITIVE_INFINITY;
  events.fail();
  await delay(80);
  assert.equal(chat.elements["connection-error"].hidden, true, "non-finite override falls back to default grace");
  events.emit({ type: "ready" });
  await flush();

  chat.windowStub.__PI_KIT_CONNECTION_GRACE_MS__ = 30;
  events.fail();
  await delay(80);
  assert.equal(chat.elements["connection-error"].hidden, false, "positive finite override shortens grace");
});

test("lifecycle resume reopens stale streams, resyncs single-flight, refreshes notifications, and restores the UI stream", { timeout: 20_000 }, async (t) => {
  let releaseSnapshot;
  const snapshotGate = new Promise((resolvePromise) => { releaseSnapshot = resolvePromise; });
  let gateNextSnapshot = false;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    notifications: true,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        if (gateNextSnapshot) {
          gateNextSnapshot = false;
          await snapshotGate;
        }
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  const globalSources = () => chat.eventSources.filter((source) => source.url === "/api/events");
  const uiSources = () => chat.eventSources.filter((source) => source.url === "/api/sessions/chat-a/ui-events");
  const snapshotCalls = () => chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a?limit=30").length;
  const notificationCalls = () => chat.fetchCalls.filter((call) => call.path === "/api/notifications?limit=1&unread=1").length;
  assert.equal(globalSources().length, 1);
  assert.equal(uiSources().length, 1);
  const oldGlobal = globalSources()[0];
  const oldUi = uiSources()[0];

  oldUi.fail();
  assert.equal(oldUi.closed, true, "failed UI stream closes");
  oldGlobal.fail();
  oldGlobal.readyState = 2;

  const snapshotCallsBefore = snapshotCalls();
  const notificationCallsBefore = notificationCalls();
  gateNextSnapshot = true;
  chat.dispatchWindowEvent("online");
  chat.dispatchWindowEvent("pageshow", { persisted: true });
  await flush();
  assert.equal(globalSources().length, 2, "stale global stream is replaced once");
  assert.equal(oldGlobal.closed, true);
  assert.equal(uiSources().length, 2, "missing per-chat UI stream is reopened once");
  assert.equal(oldUi.closed, true);

  releaseSnapshot();
  await flush(20);
  assert.equal(snapshotCalls(), snapshotCallsBefore + 1, "lifecycle events share one in-flight resync");
  assert.ok(notificationCalls() > notificationCallsBefore, "lifecycle resume refreshes notifications");

  const latestGlobal = globalSources().at(-1);
  assert.ok(latestGlobal);
  const snapshotCallsAfter = snapshotCalls();
  oldGlobal.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls(), snapshotCallsAfter, "stale source ready is ignored");

  chat.dispatchWindowEvent("online");
  await flush();
  assert.equal(globalSources().filter((source) => !source.closed).length, 1, "no duplicate global stream");
  assert.equal(uiSources().filter((source) => !source.closed).length, 1, "no duplicate UI stream");
  assert.equal(snapshotCalls(), snapshotCallsAfter, "no redundant resync when stream is healthy");
  latestGlobal.emit({ type: "ready" });
  await flush();
});

test("initial or non-persisted pageshow does not trigger resume side effects", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    notifications: true,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  const globalSources = () => chat.eventSources.filter((source) => source.url === "/api/events");
  const uiSources = () => chat.eventSources.filter((source) => source.url === "/api/sessions/chat-a/ui-events");
  const notificationCalls = () => chat.fetchCalls.filter((call) => call.path === "/api/notifications?limit=1&unread=1").length;
  assert.equal(globalSources().length, 1);
  assert.equal(uiSources().length, 1);
  const globalSource = globalSources()[0];
  const uiSource = uiSources()[0];
  uiSource.fail();
  globalSource.fail();
  globalSource.readyState = 2;
  const notificationsBefore = notificationCalls();

  chat.dispatchWindowEvent("pageshow");
  chat.dispatchWindowEvent("pageshow", { persisted: false });
  await flush();
  assert.equal(chat.eventSources.length, 2, "non-persisted pageshow does not reopen streams");
  assert.equal(uiSources().filter((source) => !source.closed).length, 0);
  assert.equal(notificationCalls(), notificationsBefore, "non-persisted pageshow does not refresh notifications");

  chat.dispatchWindowEvent("pageshow", { persisted: true });
  await flush();
  assert.equal(globalSources().length, 2, "persisted pageshow reopens the stale global stream");
  assert.equal(uiSources().length, 2, "persisted pageshow restores the missing UI stream");
  assert.ok(notificationCalls() > notificationsBefore, "persisted pageshow refreshes notifications");
});

test("connection loss and ready during an in-flight resync queue a follow-up resync", { timeout: 20_000 }, async (t) => {
  let releaseSnapshot;
  const snapshotGate = new Promise((resolvePromise) => { releaseSnapshot = resolvePromise; });
  let gateNextSnapshot = false;
  let snapshotBody = "initial snapshot";
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        const text = snapshotBody;
        if (gateNextSnapshot) {
          gateNextSnapshot = false;
          await snapshotGate;
        }
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "m1", role: "assistant", text }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.ok(chat.elements.messages.textContent.includes("initial snapshot"));
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events);
  const snapshotCalls = () => chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a?limit=30").length;
  const callsBefore = snapshotCalls();

  gateNextSnapshot = true;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls(), callsBefore + 1, "initial reconnect resync is in flight");

  snapshotBody = "follow-up snapshot";
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls(), callsBefore + 1, "follow-up waits for the in-flight resync");

  releaseSnapshot();
  await flush(30);
  assert.equal(snapshotCalls(), callsBefore + 2, "a loss and ready during resync queue a follow-up resync");
  assert.ok(chat.elements.messages.textContent.includes("follow-up snapshot"));
  assert.ok(!chat.elements.messages.textContent.includes("initial snapshot"));
  assert.equal(chat.elements["connection-error"].hidden, true);
});

test("failed reconnect resync keeps resync pending, re-arms grace, and retries without unhandled rejection", { timeout: 20_000 }, async (t) => {
  let engineUp = false;
  const chat = await mountChat(t, {
    sessions: [],
    fetch: async (path) => {
      if (!engineUp) {
        return jsonResponse({ code: "engine_unavailable", message: "The Pi engine is unavailable" }, false, 502);
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: [{ id: "chat-a", title: "Chat A", busy: false }] });
      }
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(chat.elements["connection-error"].hidden, true, "failed resync waits for a fresh grace");
  assert.equal(chat.elements["session-list"].children.length, 0);

  engineUp = true;
  events.emit({ type: "ready" });
  await flush(20);
  assert.ok(chat.elements["session-list"].textContent.includes("Chat A"));
  assert.equal(chat.elements["connection-error"].hidden, true);
});

test("successful resync with a healthy global event stream clears connection loss and its grace timer", { timeout: 20_000 }, async (t) => {
  let engineUp = false;
  const chat = await mountChat(t, {
    sessions: [],
    fetch: async (path) => {
      if (path === "/api/sessions") {
        if (!engineUp) {
          return jsonResponse({ code: "engine_unavailable", message: "The Pi engine is unavailable" }, false, 502);
        }
        return jsonResponse({ sessions: [{ id: "chat-a", title: "Chat A", busy: false }] });
      }
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  assert.equal(events.readyState, 1, "the global stream stays open after the API failure");
  assert.equal(chat.elements["connection-error"].hidden, true);

  engineUp = true;
  chat.dispatchWindowEvent("online");
  await flush();
  assert.ok(chat.elements["session-list"].textContent.includes("Chat A"));
  assert.equal(chat.elements["connection-error"].hidden, true);

  events.readyState = 0;
  chat.dispatchWindowEvent("online");
  await flush();
  assert.equal(
    chat.eventSources.filter((source) => source.url === "/api/events").length,
    1,
    "successful resync clears connectionLost while the stream is healthy",
  );
  events.readyState = 1;

  await delay(5_100);
  assert.equal(chat.elements["connection-error"].hidden, true, "successful resync cancels the grace timer");
});

test("successful resync with an unhealthy global event stream keeps connection loss pending", { timeout: 20_000 }, async (t) => {
  let engineUp = false;
  let releaseSessions;
  const sessionsGate = new Promise((resolvePromise) => { releaseSessions = resolvePromise; });
  let gateSessions = false;
  const chat = await mountChat(t, {
    sessions: [],
    fetch: async (path) => {
      if (path === "/api/sessions") {
        if (!engineUp) {
          return jsonResponse({ code: "engine_unavailable", message: "The Pi engine is unavailable" }, false, 502);
        }
        if (gateSessions) {
          gateSessions = false;
          await sessionsGate;
        }
        return jsonResponse({ sessions: [{ id: "chat-a", title: "Chat A", busy: false }] });
      }
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  assert.equal(events.readyState, 1);

  engineUp = true;
  gateSessions = true;
  chat.dispatchWindowEvent("online");
  await flush();
  events.readyState = 0;
  releaseSessions();
  await flush(30);
  assert.ok(chat.elements["session-list"].textContent.includes("Chat A"));

  chat.dispatchWindowEvent("online");
  await flush();
  const globalSources = chat.eventSources.filter((source) => source.url === "/api/events");
  assert.equal(globalSources.length, 2, "an unhealthy stream still reopens after successful resync");
  assert.equal(globalSources[0].closed, true);
});

test("successful resync while replacement stream is still connecting does not resync again on ready", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: sessions[0],
          messages: [{ id: "m1", role: "assistant", text: "snapshot" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const globalSources = () => chat.eventSources.filter((source) => source.url === "/api/events");
  const events = globalSources()[0];
  assert.ok(events);
  const snapshotCalls = () => chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a?limit=30").length;
  const sessionCalls = () => chat.fetchCalls.filter((call) => call.path === "/api/sessions").length;
  events.emit({ type: "ready" });
  await flush();
  const snapshotBefore = snapshotCalls();
  const sessionBefore = sessionCalls();

  events.fail();
  chat.dispatchWindowEvent("online");
  const replacement = globalSources().at(-1);
  assert.ok(replacement);
  assert.notEqual(replacement, events);
  replacement.readyState = 0;
  await flush(30);
  assert.equal(snapshotCalls(), snapshotBefore + 1, "resync runs while the replacement stream is connecting");
  assert.equal(sessionCalls(), sessionBefore + 1, "sessions refresh while the replacement stream is connecting");

  replacement.emit({ type: "ready" });
  await flush(30);
  assert.equal(snapshotCalls(), snapshotBefore + 1, "ready after a successful resync must not repeat the snapshot");
  assert.equal(sessionCalls(), sessionBefore + 1, "ready after a successful resync must not repeat the sessions refresh");
  assert.equal(chat.elements["connection-error"].hidden, true);

  replacement.fail();
  replacement.emit({ type: "ready" });
  await flush(30);
  assert.equal(snapshotCalls(), snapshotBefore + 2, "a later disconnect still resyncs the chat snapshot");
  assert.equal(sessionCalls(), sessionBefore + 2, "a later disconnect still refreshes sessions");
});

test("successful resync with a healthy stream clears a concurrent unrelated connection loss", { timeout: 20_000 }, async (t) => {
  let releaseChatSnapshot;
  const chatSnapshotGate = new Promise((resolvePromise) => { releaseChatSnapshot = resolvePromise; });
  let gateChatSnapshot = false;
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions });
      if (path === "/api/sessions/chat-a?limit=30") {
        if (gateChatSnapshot) {
          gateChatSnapshot = false;
          await chatSnapshotGate;
        }
        return jsonResponse({
          summary: sessions[0],
          messages: [{ id: "m1", role: "assistant", text: "fresh snapshot" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ code: "engine_unavailable", message: "The Pi engine is unavailable" }, false, 502);
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_CONNECTION_GRACE_MS__ = 50;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events);
  assert.ok(chat.elements.messages.textContent.includes("fresh snapshot"));
  assert.equal(chat.elements["connection-error"].hidden, true);

  gateChatSnapshot = true;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(events.readyState, 1, "resync runs while the global stream is healthy");

  const chatButtons = chat.elements["session-list"].querySelectorAll(".session-item");
  chatButtons.find((button) => button.textContent === "Chat B").click();
  await flush();

  releaseChatSnapshot();
  await flush(30);
  await delay(100);
  assert.equal(
    chat.elements["connection-error"].hidden,
    true,
    "a successful resync with a healthy stream clears a concurrent connection loss",
  );

  const sessionCallsBefore = chat.fetchCalls.filter((call) => call.path === "/api/sessions").length;
  chat.dispatchWindowEvent("online");
  await flush();
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions").length,
    sessionCallsBefore,
    "the healthy stream does not remain marked for resync",
  );

  events.fail();
  await delay(100);
  assert.equal(
    chat.elements["connection-error"].hidden,
    false,
    "a later failure still shows the connection banner",
  );
});

test("assistant Markdown renders headings, lists, quotes, links, code blocks, tables, and plain user text", { timeout: 20_000 }, async (t) => {
  const markdown = [
    "# Title",
    "",
    "Some **bold**, *italic*, `inline code`, and [a link](https://example.com/docs).",
    "",
    "> quoted line",
    "",
    "- one",
    "- two",
    "  - nested",
    "",
    "1. first",
    "2. second",
    "",
    "```ts",
    "const x = 1 < 2;",
    "```",
    "",
    "| Name | Value |",
    "| --- | ---: |",
    "| A | 1 |",
    "",
    "---",
  ].join("\n");
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [
      { id: "user-1", role: "user", text: "**not markdown** <b>raw</b>" },
      { id: "assistant-1", role: "assistant", text: markdown },
    ],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  const assistant = chat.elements.messages.querySelector(".message-assistant");
  assert.ok(assistant);
  const heading = assistant.querySelector("h1");
  assert.ok(heading);
  assert.equal(heading.textContent, "Title");
  const strong = assistant.querySelector("strong");
  assert.ok(strong);
  assert.equal(strong.textContent, "bold");
  const emphasis = assistant.querySelector("em");
  assert.ok(emphasis);
  assert.equal(emphasis.textContent, "italic");
  const inlineCode = assistant.querySelector("code");
  assert.ok(inlineCode);
  assert.equal(inlineCode.textContent, "inline code");
  const anchor = assistant.querySelector("a");
  assert.ok(anchor);
  assert.equal(anchor.textContent, "a link");
  assert.equal(anchor.getAttribute("href"), "https://example.com/docs");
  assert.equal(anchor.getAttribute("target"), "_blank");
  assert.equal(anchor.getAttribute("rel"), "noopener noreferrer");
  const quote = assistant.querySelector("blockquote");
  assert.ok(quote);
  assert.match(quote.textContent, /quoted line/);
  const lists = collectElements(assistant, (element) => element.tagName === "ul" || element.tagName === "ol");
  assert.equal(lists.length, 3);
  const listItems = collectElements(assistant, (element) => element.tagName === "li").map((element) => element.textContent);
  assert.ok(listItems.includes("one"));
  assert.ok(listItems.some((item) => item.startsWith("two")));
  assert.ok(listItems.includes("nested"));
  assert.ok(listItems.includes("first"));
  assert.ok(listItems.includes("second"));

  const codeBlocks = collectElements(assistant, (element) => element.classList.contains("code-block"));
  assert.equal(codeBlocks.length, 1);
  const codeLang = assistant.querySelector(".code-lang");
  assert.ok(codeLang);
  assert.equal(codeLang.textContent, "ts");
  const pre = assistant.querySelector("pre");
  assert.ok(pre);
  assert.equal(pre.textContent, "const x = 1 < 2;");
  const table = assistant.querySelector("table");
  assert.ok(table);
  const tableWrap = assistant.querySelector(".table-wrap");
  assert.ok(tableWrap);
  assert.equal(tableWrap.querySelector("table"), table);
  const cells = collectElements(table, (element) => element.tagName === "th" || element.tagName === "td").map((element) => element.textContent);
  assert.deepEqual(cells, ["Name", "Value", "A", "1"]);
  assert.equal(collectElements(assistant, (element) => element.tagName === "hr").length, 1);

  const userMessage = chat.elements.messages.querySelector(".message-user");
  assert.ok(userMessage);
  const userText = userMessage.querySelector(".message-text");
  assert.ok(userText);
  assert.equal(userText.textContent, "**not markdown** <b>raw</b>");
  assert.equal(collectElements(userText, (element) => ["strong", "b", "p"].includes(element.tagName)).length, 0);
});

test("assistant Markdown sanitizes raw HTML, event handlers, and unsafe URLs", { timeout: 20_000 }, async (t) => {
  const payload = [
    "<script>window.pwned = true</script>",
    "<img src=x onerror=\"window.pwned = true\">",
    "<svg onload=alert(1)></svg>",
    "[bad](javascript:alert(1))",
    "[data](data:text/html,unsafe)",
    "[good](https://example.com/safe)",
  ].join("\n\n");
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [{ id: "assistant-xss", role: "assistant", text: payload }],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  const assistant = chat.elements.messages.querySelector(".message-assistant");
  assert.ok(assistant);
  assert.equal(collectElements(assistant, (element) => ["script", "img", "svg", "iframe"].includes(element.tagName)).length, 0);
  const anchors = collectElements(assistant, (element) => element.tagName === "a");
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].getAttribute("href"), "https://example.com/safe");
  assert.equal(anchors[0].getAttribute("rel"), "noopener noreferrer");
  assert.equal(anchors[0].getAttribute("target"), "_blank");
  for (const element of collectElements(assistant, () => true)) {
    for (const [name, value] of Object.entries(element.attributes)) {
      assert.ok(!name.toLowerCase().startsWith("on"), `unexpected event handler attribute: ${name}`);
      if (name.toLowerCase() === "href") {
        assert.doesNotMatch(String(value), /^\s*(?:javascript|data):/i);
      }
    }
  }
});

test("streaming Markdown re-renders throttled updates without duplicates and final message matches persisted content", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
  });
  const [events] = chat.eventSources;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  events.emit({ type: "delta", chatId: "chat-a", text: "# Stream Title\n\n- first" });
  assert.equal(chat.elements.messages.querySelector("h1")?.textContent, "Stream Title");
  assert.equal(chat.elements.messages.querySelector("li")?.textContent, "first");
  assert.notEqual(chat.elements.messages.querySelector(".streaming"), null);

  events.emit({ type: "delta", chatId: "chat-a", text: " item\n\n```js\nconst a = 1;\n```" });
  await delay(80);
  assert.equal(chat.elements.messages.querySelectorAll("h1").length, 1);
  assert.equal(chat.elements.messages.querySelectorAll("li").length, 1);
  assert.equal(chat.elements.messages.querySelector("li")?.textContent, "first item");
  assert.equal(chat.elements.messages.querySelector(".code-lang")?.textContent, "js");
  assert.equal(chat.elements.messages.querySelector("pre")?.textContent, "const a = 1;");

  const finalText = "# Stream Title\n\n- first item\n\n```js\nconst a = 1;\n```\n\nDone **now**";
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "m2", role: "assistant", text: finalText },
  });
  assert.equal(chat.elements.messages.querySelector(".streaming"), null);
  assert.equal(chat.elements.messages.querySelectorAll("h1").length, 1);
  assert.equal(chat.elements.messages.querySelectorAll("strong").length, 1);
  assert.equal(chat.elements.messages.querySelector("strong")?.textContent, "now");
  assert.equal(chat.elements.messages.textContent.split("Stream Title").length - 1, 1);
  await delay(80);
  assert.equal(chat.elements.messages.querySelectorAll("h1").length, 1);
  assert.equal(chat.elements.messages.querySelectorAll("strong").length, 1);
});

test("Markdown handles balanced parentheses in links, literal trailing hashes, and loose lists", { timeout: 20_000 }, async (t) => {
  const markdown = [
    "[Foo](https://en.wikipedia.org/wiki/Foo_(bar))",
    "",
    "# C#",
    "",
    "## Title ##",
    "",
    "- one",
    "",
    "- two",
    "",
    "  - nested",
  ].join("\n");
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [{ id: "assistant-edges", role: "assistant", text: markdown }],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  const assistant = chat.elements.messages.querySelector(".message-assistant");
  assert.ok(assistant);
  const anchors = collectElements(assistant, (element) => element.tagName === "a");
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].getAttribute("href"), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(anchors[0].textContent, "Foo");
  assert.doesNotMatch(assistant.textContent, /\)/);

  const h1 = assistant.querySelector("h1");
  assert.ok(h1);
  assert.equal(h1.textContent, "C#");
  const h2 = assistant.querySelector("h2");
  assert.ok(h2);
  assert.equal(h2.textContent, "Title");

  const topLists = assistant.querySelectorAll("ul");
  assert.equal(topLists.length, 2);
  assert.equal(topLists[0].children.filter((child) => child.tagName === "li").length, 2);
  const firstItem = topLists[0].children[0];
  const secondItem = topLists[0].children[1];
  assert.ok(firstItem);
  assert.ok(secondItem);
  assert.equal(firstItem.textContent, "one");
  assert.ok(secondItem.textContent.startsWith("two"));
  const nested = secondItem.querySelector("ul");
  assert.ok(nested);
  assert.equal(nested.children.length, 1);
  assert.equal(nested.children[0].textContent, "nested");
});


function sessionRows(chat) {
  return chat.elements["session-list"].querySelectorAll(".session-row");
}

function sessionRowByTitle(chat, title) {
  return sessionRows(chat).find((row) => row.querySelector(".session-item")?.textContent === title);
}

function actionButton(row, action) {
  return row.querySelector(`.${action}`);
}

function renameForm(chat) {
  return chat.elements["session-list"].querySelector(".session-rename-form");
}

function renameInput(chat) {
  return chat.elements["session-list"].querySelector(".session-rename-input");
}

test("sidebar rename and delete controls are native, accessible, and update the chat inline", { timeout: 20_000 }, async (t) => {
  let sessionsList = [{ id: "chat-a", title: "Chat A", busy: false }];
  const patchBodies = [];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a" && init.method === "PATCH") {
        const payload = JSON.parse(init.body);
        patchBodies.push(payload);
        sessionsList = [{ id: "chat-a", title: payload.title, busy: false }];
        return jsonResponse({ session: { id: "chat-a", title: payload.title, busy: false } });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: sessionsList[0]?.title ?? "Chat A", busy: false },
          messages: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });

  const rows = sessionRows(chat);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dataset.sessionId, "chat-a");
  const rename = actionButton(rows[0], "session-rename");
  const remove = actionButton(rows[0], "session-delete");
  assert.equal(rename.tagName, "button");
  assert.equal(rename.type, "button");
  assert.equal(rename.title, "Rename chat");
  assert.equal(rename.getAttribute("aria-label"), "Rename chat Chat A");
  assert.equal(remove.tagName, "button");
  assert.equal(remove.type, "button");
  assert.equal(remove.title, "Delete chat");
  assert.equal(remove.getAttribute("aria-label"), "Delete chat Chat A");
  assert.equal(chat.elements["session-error"].getAttribute("role"), "alert");

  chat.elements["session-list"].querySelector(".session-item").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");

  rename.click();
  const form = renameForm(chat);
  assert.ok(form);
  assert.equal(form.tagName, "form");
  const input = renameInput(chat);
  assert.equal(input.value, "Chat A");
  assert.equal(input.maxLength, 200);
  const save = form.querySelector(".session-rename-save");
  const cancel = form.querySelector(".session-rename-cancel");
  assert.equal(save.tagName, "button");
  assert.equal(save.type, "submit");
  assert.equal(save.textContent, "Save");
  assert.equal(cancel.tagName, "button");
  assert.equal(cancel.type, "button");
  assert.equal(cancel.textContent, "Cancel");

  input.value = "  Renamed chat  ";
  input.dispatchEvent("keydown", { key: "Enter" });
  await flush();
  assert.deepEqual(patchBodies, [{ title: "Renamed chat" }]);
  assert.ok(chat.fetchCalls.some((call) => call.path === "/api/sessions/chat-a" && call.method === "PATCH"));
  assert.equal(chat.elements["chat-title"].textContent, "Renamed chat");
  assert.equal(renameForm(chat), null);
  assert.equal(sessionRows(chat)[0].querySelector(".session-item").textContent, "Renamed chat");
  const patchIndex = chat.fetchCalls.findIndex((call) => call.method === "PATCH");
  assert.ok(chat.fetchCalls.slice(patchIndex + 1).some((call) => call.path === "/api/sessions"));
  assert.equal(chat.elements["session-error"].hidden, true);

  actionButton(sessionRows(chat)[0], "session-rename").click();
  const discardInput = renameInput(chat);
  discardInput.value = "Discard me";
  discardInput.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(renameForm(chat), null);
  assert.equal(patchBodies.length, 1);
  assert.equal(sessionRows(chat)[0].querySelector(".session-item").textContent, "Renamed chat");

  actionButton(sessionRows(chat)[0], "session-rename").click();
  const invalidInput = renameInput(chat);
  invalidInput.value = "   ";
  invalidInput.dispatchEvent("keydown", { key: "Enter" });
  await flush();
  assert.equal(patchBodies.length, 1);
  assert.equal(chat.elements["session-error"].hidden, false);
  assert.equal(chat.elements["session-error"].getAttribute("role"), "alert");
  assert.equal(
    chat.elements["session-error"].textContent,
    "Enter a title between 1 and 200 characters without control characters.",
  );
});

test("deleting the current chat confirms with its title, resets selection, and clears the query param", { timeout: 20_000 }, async (t) => {
  let confirmResult = false;
  let sessionsList = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const deleteCalls = [];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    locale: "en",
    location: "http://localhost/?chat=chat-a",
    confirm: () => confirmResult,
    fetch: async (path, init) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        deleteCalls.push(init);
        sessionsList = sessionsList.filter((session) => session.id !== "chat-a");
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "m1", role: "assistant", text: "from A" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements.messages.textContent.includes("from A"));

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(chat.confirmCalls.length, 1);
  assert.match(chat.confirmCalls[0], /Chat A/);
  assert.equal(
    chat.confirmCalls[0],
    "Delete chat \"Chat A\"? This removes its messages, session history, and uploaded files. This cannot be undone.",
  );
  assert.equal(deleteCalls.length, 0);
  assert.equal(sessionRows(chat).length, 2);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");

  confirmResult = true;
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(chat.confirmCalls.length, 2);
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0].method, "DELETE");
  assert.equal(deleteCalls[0].body, undefined);
  assert.equal(sessionRows(chat).length, 1);
  assert.equal(sessionRows(chat)[0].querySelector(".session-item").textContent, "Chat B");
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.ok(chat.elements.messages.querySelector(".empty-state"));
  assert.ok(!chat.elements.messages.textContent.includes("from A"));
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["session-error"].hidden, true);
  assert.equal(chat.historyCalls.length, 1);
  assert.equal(chat.historyCalls[0].url, "/");
  assert.equal(chat.locationStub.href, "http://localhost/");
});

test("busy delete shows a localized alert and keeps the chat row", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    confirm: true,
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        return jsonResponse({ code: "chat_busy", message: "This chat already has an active run" }, false, 409);
      }
      if (path === "/api/sessions") return jsonResponse({ sessions });
      return undefined;
    },
  });
  actionButton(sessionRows(chat)[0], "session-delete").click();
  await flush();
  assert.equal(chat.elements["session-error"].hidden, false);
  assert.equal(chat.elements["session-error"].getAttribute("role"), "alert");
  assert.equal(chat.elements["session-error"].textContent, "Stop the active run before deleting this chat.");
  assert.equal(sessionRows(chat).length, 1);
  assert.equal(sessionRows(chat)[0].querySelector(".session-item").textContent, "Chat A");
});

test("Spanish sidebar controls, tooltip labels, and validation errors are localized", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "es",
    confirm: true,
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        return jsonResponse({ code: "chat_busy", message: "busy" }, false, 409);
      }
      if (path === "/api/sessions") return jsonResponse({ sessions });
      return undefined;
    },
  });
  const row = sessionRows(chat)[0];
  const rename = actionButton(row, "session-rename");
  const remove = actionButton(row, "session-delete");
  assert.equal(rename.title, "Renombrar conversación");
  assert.equal(rename.getAttribute("aria-label"), "Renombrar conversación Chat A");
  assert.equal(remove.title, "Eliminar conversación");
  assert.equal(remove.getAttribute("aria-label"), "Eliminar conversación Chat A");

  rename.click();
  const input = renameInput(chat);
  input.value = "   ";
  input.dispatchEvent("keydown", { key: "Enter" });
  await flush();
  assert.equal(
    chat.elements["session-error"].textContent,
    "Ingresá un título de 1 a 200 caracteres sin caracteres de control.",
  );
  renameForm(chat).querySelector(".session-rename-cancel").click();
  assert.equal(renameForm(chat), null);

  actionButton(sessionRows(chat)[0], "session-delete").click();
  await flush();
  assert.equal(chat.elements["session-error"].textContent, "Detené la ejecución activa antes de eliminar esta conversación.");
  assert.equal(sessionRows(chat).length, 1);
});

test("deep-linked chat restores on reload without rewriting history", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    location: "http://localhost/?chat=chat-a&ref=notification",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "m1", role: "assistant", text: "restored A" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });

  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements.messages.textContent.includes("restored A"));
  const rows = sessionRows(chat);
  assert.equal(rows.find((row) => row.dataset.sessionId === "chat-a").dataset.active, "true");
  assert.equal(rows.find((row) => row.dataset.sessionId === "chat-b").dataset.active, "false");
  assert.equal(chat.historyCalls.length, 0);
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions").length, 1);
  assert.equal(chat.locationStub.href, "http://localhost/?chat=chat-a&ref=notification");
});

test("unknown deep-linked chat shows a localized alert, resets to landing, and removes chat from the URL once", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    location: "http://localhost/?chat=ghost",
    fetch: async (path) => {
      if (path === "/api/sessions/ghost?limit=30") {
        return jsonResponse({ code: "chat_not_found", message: "Chat not found" }, false, 404);
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "m1", role: "assistant", text: "from A" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });

  const alert = chat.elements["session-error"];
  assert.equal(alert.hidden, false);
  assert.equal(alert.getAttribute("role"), "alert");
  assert.equal(alert.textContent, "Chat not found. It may have been deleted.");
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.ok(chat.elements.messages.querySelector(".empty-state"));
  assert.equal(chat.historyCalls.length, 1);
  assert.equal(chat.historyCalls[0].method, "replace");
  assert.equal(chat.historyCalls[0].url, "/");
  assert.equal(chat.locationStub.href, "http://localhost/");
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/ghost?limit=30").length, 1);
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/ghost?limit=30").length, 1, "must not retry in a loop");

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(alert.hidden, true);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.equal(chat.locationStub.href, "http://localhost/?chat=chat-a");
  assert.equal(chat.historyCalls.length, 2);
  assert.equal(chat.historyCalls[1].method, "push");
  assert.equal(chat.historyCalls[1].url, "/?chat=chat-a");
});

test("unknown deep-linked chat preserves other query parameters and hash when removing chat", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    location: "http://localhost/?chat=ghost&ref=notification&view=compact#messages",
    fetch: async (path) => {
      if (path === "/api/sessions/ghost?limit=30") {
        return jsonResponse({ code: "chat_not_found", message: "Chat not found" }, false, 404);
      }
      return undefined;
    },
  });

  assert.equal(chat.elements["session-error"].textContent, "Chat not found. It may have been deleted.");
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(chat.historyCalls.length, 1);
  assert.equal(chat.historyCalls[0].method, "replace");
  assert.equal(chat.historyCalls[0].url, "/?ref=notification&view=compact#messages");
  assert.equal(chat.locationStub.href, "http://localhost/?ref=notification&view=compact#messages");
});

test("successful selections push history entries and popstate restores chats, landing, and unknown ids", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const snapshots = {
    "chat-a": { summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [{ id: "m1", role: "assistant", text: "from A" }] },
    "chat-b": { summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [{ id: "m2", role: "assistant", text: "from B" }] },
  };
  const chat = await mountChat(t, {
    sessions,
    location: "http://localhost/",
    fetch: async (path) => {
      if (path === "/api/sessions/ghost?limit=30") {
        return jsonResponse({ code: "chat_not_found", message: "Chat not found" }, false, 404);
      }
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshots["chat-a"]);
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse(snapshots["chat-b"]);
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.equal(chat.historyCalls.length, 2);
  assert.deepEqual(chat.historyCalls.map((call) => [call.method, call.url]), [
    ["push", "/?chat=chat-a"],
    ["push", "/?chat=chat-b"],
  ]);

  chat.locationStub.href = "http://localhost/?chat=chat-a";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements.messages.textContent.includes("from A"));
  assert.equal(sessionRows(chat).find((row) => row.dataset.sessionId === "chat-a").dataset.active, "true");
  assert.equal(chat.historyCalls.length, 2, "popstate must not push history");

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.ok(chat.elements.messages.querySelector(".empty-state"));
  assert.ok(sessionRows(chat).every((row) => row.dataset.active === "false"));
  assert.equal(chat.historyCalls.length, 2, "landing popstate must not rewrite the URL");
  assert.equal(chat.locationStub.href, "http://localhost/");

  chat.locationStub.href = "http://localhost/?chat=ghost";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["session-error"].textContent, "Chat not found. It may have been deleted.");
  assert.equal(chat.historyCalls.length, 3);
  assert.equal(chat.historyCalls[2].method, "replace");
  assert.equal(chat.historyCalls[2].url, "/");
  assert.equal(chat.locationStub.href, "http://localhost/");
});

test("load more appends deduplicated pages and hides the button at the end", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    nextCursor: "cursor-1",
    fetch: async (path) => {
      if (path === "/api/sessions?cursor=cursor-1") {
        return jsonResponse({
          sessions: [
            { id: "chat-b", title: "Chat B", busy: false },
            { id: "chat-c", title: "Chat C", busy: false },
          ],
          nextCursor: null,
        });
      }
      return undefined;
    },
  });
  const loadMore = chat.elements["session-load-more"];
  assert.equal(loadMore.hidden, false);
  assert.equal(sessionRows(chat).length, 2);

  loadMore.click();
  await flush();
  assert.ok(chat.fetchCalls.some((call) => call.path === "/api/sessions?cursor=cursor-1"));
  const rows = sessionRows(chat);
  assert.deepEqual(rows.map((row) => row.dataset.sessionId), ["chat-a", "chat-b", "chat-c"]);
  assert.equal(loadMore.hidden, true);

  const callsBefore = chat.fetchCalls.length;
  loadMore.click();
  await flush();
  assert.equal(chat.fetchCalls.length, callsBefore);
});

test("sidebar filter debounces, resets the cursor, and shows localized no-match state", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    nextCursor: "cursor-1",
    fetch: async (path) => {
      if (path === "/api/sessions?q=beta") {
        return jsonResponse({ sessions: [{ id: "chat-b", title: "Beta", busy: false }], nextCursor: null });
      }
      if (path === "/api/sessions?q=zzz") {
        return jsonResponse({ sessions: [], nextCursor: null });
      }
      return undefined;
    },
  });
  const filter = chat.elements["session-filter"];
  filter.value = "beta";
  filter.dispatchEvent("input");
  await delay(100);
  await flush();
  assert.equal(chat.fetchCalls.some((call) => call.path.includes("?q=beta")), false, "filter must debounce");

  await delay(200);
  await flush(20);
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions?q=beta").length, 1);
  const rows = sessionRows(chat);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dataset.sessionId, "chat-b");
  assert.equal(chat.elements["session-load-more"].hidden, true);

  filter.value = "zzz";
  filter.dispatchEvent("input");
  await delay(300);
  await flush(20);
  assert.ok(chat.elements["session-list"].textContent.includes("No matching conversations"));
  assert.equal(chat.elements["session-load-more"].hidden, true);
});

test("stale filter responses are ignored by sequence guards", { timeout: 20_000 }, async (t) => {
  let releaseSlow;
  const slowGate = new Promise((resolvePromise) => { releaseSlow = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions?q=slow") {
        await slowGate;
        return jsonResponse({ sessions: [{ id: "chat-slow", title: "Slow", busy: false }], nextCursor: null });
      }
      if (path === "/api/sessions?q=fast") {
        return jsonResponse({ sessions: [{ id: "chat-fast", title: "Fast", busy: false }], nextCursor: null });
      }
      return undefined;
    },
  });
  const filter = chat.elements["session-filter"];
  filter.value = "slow";
  filter.dispatchEvent("input");
  await delay(280);
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions?q=slow").length, 1);

  filter.value = "fast";
  filter.dispatchEvent("input");
  await delay(280);
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-fast"]);

  releaseSlow();
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-fast"]);
});

test("stale filter failures do not show connection lost for fresh results", { timeout: 20_000 }, async (t) => {
  let releaseSlow;
  const slowGate = new Promise((resolvePromise) => { releaseSlow = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions?q=slow") {
        await slowGate;
        return jsonResponse({ code: "internal_error", message: "slow failure" }, false, 500);
      }
      if (path === "/api/sessions?q=fast") {
        return jsonResponse({ sessions: [{ id: "chat-fast", title: "Fast", busy: false }], nextCursor: null });
      }
      return undefined;
    },
  });
  const filter = chat.elements["session-filter"];
  filter.value = "slow";
  filter.dispatchEvent("input");
  await delay(280);
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions?q=slow").length, 1);

  filter.value = "fast";
  filter.dispatchEvent("input");
  await delay(280);
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-fast"]);

  releaseSlow();
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-fast"]);
  assert.equal(chat.elements["connection-error"].hidden, true);
  assert.equal(chat.elements["session-error"].hidden, true);
});

test("stale load-more failures do not show connection lost for a newer filter result", { timeout: 20_000 }, async (t) => {
  let releaseSlow;
  const slowGate = new Promise((resolvePromise) => { releaseSlow = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    nextCursor: "cursor-1",
    fetch: async (path) => {
      if (path === "/api/sessions?cursor=cursor-1") {
        await slowGate;
        return jsonResponse({ code: "internal_error", message: "old page failure" }, false, 500);
      }
      if (path === "/api/sessions?q=fast") {
        return jsonResponse({ sessions: [{ id: "chat-fast", title: "Fast", busy: false }], nextCursor: null });
      }
      return undefined;
    },
  });
  chat.elements["session-load-more"].click();
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions?cursor=cursor-1").length, 1);

  const filter = chat.elements["session-filter"];
  filter.value = "fast";
  filter.dispatchEvent("input");
  await delay(280);
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-fast"]);

  releaseSlow();
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-fast"]);
  assert.equal(chat.elements["connection-error"].hidden, true);
});

test("selecting a chat preserves loaded sidebar pages without refetching the list", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
    ],
    nextCursor: "cursor-2",
    fetch: async (path) => {
      if (path === "/api/sessions?cursor=cursor-2") {
        return jsonResponse({ sessions: [{ id: "chat-c", title: "Chat C", busy: false }], nextCursor: null });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "m1", role: "assistant", text: "from A" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-load-more"].click();
  await flush();
  assert.equal(sessionRows(chat).length, 3);
  const listCalls = () => chat.fetchCalls.filter(
    (call) => call.path === "/api/sessions" || call.path.startsWith("/api/sessions?"),
  ).length;
  const listCallsBefore = listCalls();

  sessionRowByTitle(chat, "Chat A").querySelector(".session-item").click();
  await flush();
  assert.equal(listCalls(), listCallsBefore);
  assert.equal(sessionRows(chat).length, 3);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-a", "chat-b", "chat-c"]);
  assert.equal(sessionRowByTitle(chat, "Chat A").dataset.active, "true");
  assert.equal(chat.locationStub.href, "http://localhost/?chat=chat-a");
});

test("renders and submits all four extension dialogs in English with queueing and keyboard support", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const responseBodies = [];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/ui-response") {
        responseBodies.push(JSON.parse(init.body));
        return jsonResponse({ responded: true });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const uiSource = chat.eventSources.find((source) => source.url === "/api/sessions/chat-a/ui-events");
  assert.ok(uiSource, "chat selection opens the per-chat UI stream");
  const dialog = chat.elements["extension-ui-dialog"];
  chat.document.activeElement = chat.elements["prompt-input"];

  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "s1", method: "select", title: "Choose", options: ["Allow", "Block"] },
  });
  assert.equal(dialog.open, true);
  assert.equal(dialog.getAttribute("aria-labelledby"), "extension-ui-title");
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Choose");
  assert.equal(dialog.querySelector(".extension-ui-label")?.textContent, "Choose an option");
  const select = dialog.querySelector("select");
  assert.ok(select);
  assert.equal(select.children.length, 2);
  assert.equal(select.children[0].textContent, "Allow");
  assert.equal(select.value, "Allow");
  assert.ok(select.focusCount > 0, "first control receives focus");
  assert.equal(dialog.querySelector(".extension-ui-submit")?.textContent, "Submit");
  assert.equal(dialog.querySelector(".extension-ui-cancel")?.textContent, "Cancel");

  select.value = "Block";
  select.dispatchEvent("keydown", { key: "Enter" });
  await flush();
  assert.deepEqual(responseBodies[0], { requestId: "s1", value: "Block" });
  assert.equal(dialog.open, false);
  assert.equal(chat.document.activeElement, chat.elements["prompt-input"], "focus restores after dialog closes");

  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "c1", method: "confirm", title: "Confirm", message: "Proceed?" },
  });
  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "i1", method: "input", title: "Name", placeholder: "Enter name" },
  });
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Confirm");
  assert.equal(dialog.querySelector(".extension-ui-message")?.textContent, "Proceed?");
  assert.equal(dialog.querySelector(".extension-ui-confirm")?.textContent, "Confirm");
  assert.equal(dialog.querySelector(".extension-ui-decline")?.textContent, "Decline");
  assert.equal(dialog.querySelector(".extension-ui-cancel")?.textContent, "Cancel");
  dialog.querySelector(".extension-ui-decline").click();
  await flush();
  assert.deepEqual(responseBodies[1], { requestId: "c1", confirmed: false });

  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Name", "queued dialog is shown next");
  assert.equal(dialog.querySelector(".extension-ui-label")?.textContent, "Response");
  const input = dialog.querySelector("input");
  assert.ok(input);
  assert.equal(input.getAttribute("placeholder"), "Enter name");
  input.value = "Ada";
  input.dispatchEvent("keydown", { key: "Escape" });
  await flush();
  assert.deepEqual(responseBodies[2], { requestId: "i1", cancelled: true });
  assert.equal(dialog.open, false);

  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "e1", method: "editor", title: "Notes", prefill: "start" },
  });
  assert.equal(dialog.querySelector(".extension-ui-label")?.textContent, "Text");
  const textarea = dialog.querySelector("textarea");
  assert.ok(textarea);
  assert.equal(textarea.value, "start");
  textarea.value = "updated";
  textarea.dispatchEvent("keydown", { key: "Enter", ctrlKey: true });
  await flush();
  assert.deepEqual(responseBodies[3], { requestId: "e1", value: "updated" });

  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "c2", method: "confirm", title: "Confirm", message: "Proceed?" },
  });
  dialog.querySelector(".extension-ui-confirm").click();
  await flush();
  assert.deepEqual(responseBodies[4], { requestId: "c2", confirmed: true });
  assert.equal(responseBodies.length, 5);
});

test("localizes Spanish extension dialogs, keeps errors accessible, supports fallback open, and renders warning notices", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const responseBodies = [];
  let responseCount = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "es",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/ui-response") {
        responseBodies.push(JSON.parse(init.body));
        responseCount += 1;
        if (responseCount === 1) {
          return jsonResponse({ code: "invalid_extension_ui_response", message: "bad" }, false, 400);
        }
        return jsonResponse({ responded: true });
      }
      return undefined;
    },
  });
  const dialog = chat.elements["extension-ui-dialog"];
  dialog.showModal = undefined;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const uiSource = chat.eventSources.find((source) => source.url === "/api/sessions/chat-a/ui-events");
  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "es1", method: "input", title: "", placeholder: "Escribí" },
  });
  assert.equal(dialog.open, true);
  assert.equal(dialog.getAttribute("open"), "", "fallback uses the open attribute");
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Acción requerida");
  assert.equal(dialog.querySelector(".extension-ui-label")?.textContent, "Respuesta");
  assert.equal(dialog.querySelector(".extension-ui-submit")?.textContent, "Enviar");
  assert.equal(dialog.querySelector(".extension-ui-cancel")?.textContent, "Cancelar");
  const input = dialog.querySelector("input");
  input.value = "hola";
  dialog.querySelector(".extension-ui-submit").click();
  await flush();
  assert.deepEqual(responseBodies[0], { requestId: "es1", value: "hola" });
  assert.equal(dialog.open, true, "failed response keeps the dialog open");
  const error = dialog.querySelector(".extension-ui-error");
  assert.ok(error);
  assert.equal(error.hidden, false);
  assert.equal(error.getAttribute("role"), "alert");
  assert.equal(error.textContent, "No se pudo enviar la respuesta. Intentá de nuevo.");
  assert.equal(dialog.querySelector(".extension-ui-submit").disabled, false);
  assert.equal(dialog.querySelector(".extension-ui-cancel").disabled, false);

  dialog.querySelector(".extension-ui-cancel").click();
  await flush();
  assert.deepEqual(responseBodies[1], { requestId: "es1", cancelled: true });
  assert.equal(dialog.open, false);
  assert.equal(dialog.getAttribute("open"), null);

  const [events] = chat.eventSources;
  const warning = "Una solicitud interactiva de la extensión agotó el tiempo de espera y se canceló.";
  events.emit({ type: "notice", chatId: "chat-a", message: warning, level: "warning" });
  const notice = chat.elements.messages.querySelector(".notice-warning");
  assert.ok(notice);
  assert.equal(notice.textContent, warning);
});

test("closes extension UI streams and dialogs on chat switch and delete, ignoring other chats and duplicates", { timeout: 20_000 }, async (t) => {
  let sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    confirm: true,
    fetch: async (path, init) => {
      if (path === "/api/sessions" || path.startsWith("/api/sessions?")) {
        return jsonResponse({ sessions, nextCursor: null });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b" && init.method === "DELETE") {
        sessions = sessions.filter((session) => session.id !== "chat-b");
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const dialog = chat.elements["extension-ui-dialog"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const sourceA = chat.eventSources.find((source) => source.url === "/api/sessions/chat-a/ui-events");
  assert.ok(sourceA);
  sourceA.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "a1", method: "input", title: "A prompt" },
  });
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "A prompt");
  sourceA.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "a1", method: "input", title: "Duplicate" },
  });
  sourceA.emit({
    type: "ui_request",
    chatId: "chat-b",
    request: { id: "b-other", method: "input", title: "Wrong chat" },
  });
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "A prompt");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(sourceA.closed, true, "switching chats closes the previous UI EventSource");
  assert.equal(dialog.open, false);
  assert.equal(dialog.children.length, 0);
  const sourceB = chat.eventSources.find((source) => source.url === "/api/sessions/chat-b/ui-events");
  assert.ok(sourceB);
  assert.equal(sourceB.closed, false);
  sourceA.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "a2", method: "input", title: "Stale" },
  });
  assert.equal(dialog.open, false);
  sourceB.emit({
    type: "ui_request",
    chatId: "chat-b",
    request: { id: "b1", method: "input", title: "B prompt" },
  });
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "B prompt");

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-delete").click();
  await flush();
  assert.equal(sourceB.closed, true, "deleting the current chat closes its UI EventSource");
  assert.equal(dialog.open, false);
  assert.equal(dialog.children.length, 0);
});

test("re-selecting the active chat and resyncing keep the UI stream and pending dialog open", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const uiSources = () => chat.eventSources.filter((source) => source.url === "/api/sessions/chat-a/ui-events");
  assert.equal(uiSources().length, 1);
  const uiSource = uiSources()[0];
  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "stay", method: "input", title: "Stay open" },
  });
  const dialog = chat.elements["extension-ui-dialog"];
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Stay open");

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(uiSource.closed, false, "re-selecting the active chat must not close the UI stream");
  assert.equal(uiSources().length, 1, "re-selecting the active chat must not reopen the UI stream");
  assert.equal(dialog.open, true, "pending dialog survives re-selection");
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Stay open");

  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(uiSource.closed, false, "global reconnect resync must not close the UI stream");
  assert.equal(uiSources().length, 1, "global reconnect resync must not reopen the UI stream");
  assert.equal(dialog.open, true, "pending dialog survives reconnect resync");
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Stay open");
});

test("drops active and queued dialogs on UI stream error and reopens the stream after resync", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const responseBodies = [];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/ui-response") {
        responseBodies.push(JSON.parse(init.body));
        return jsonResponse({ responded: true });
      }
      return undefined;
    },
  });
  const dialog = chat.elements["extension-ui-dialog"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const uiSources = () => chat.eventSources.filter((source) => source.url === "/api/sessions/chat-a/ui-events");
  assert.equal(uiSources().length, 1);
  const firstSource = uiSources()[0];
  firstSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "active", method: "input", title: "Active" },
  });
  firstSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "queued", method: "input", title: "Queued" },
  });
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Active");

  firstSource.fail();
  assert.equal(firstSource.closed, true, "failed UI stream is closed");
  assert.equal(dialog.open, false, "active dialog is dropped");
  assert.equal(dialog.children.length, 0);

  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(uiSources().length, 2, "global reconnect resync recreates the UI stream");
  const reopened = uiSources()[1];
  assert.equal(reopened.closed, false);
  reopened.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "fresh", method: "input", title: "Recovered" },
  });
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector(".extension-ui-title")?.textContent, "Recovered");
  dialog.querySelector("input").value = "ok";
  dialog.querySelector(".extension-ui-submit").click();
  await flush();
  assert.deepEqual(responseBodies, [{ requestId: "fresh", value: "ok" }]);
  assert.equal(dialog.open, false, "queued dialog from before the error does not reappear");
});

test("disables extension dialog actions while a response is in flight and accepts only one submission", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  let responseCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/ui-response") {
        responseCalls += 1;
        await gate;
        return jsonResponse({ responded: true });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const uiSource = chat.eventSources.find((source) => source.url === "/api/sessions/chat-a/ui-events");
  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "inflight", method: "input", title: "Wait" },
  });
  const dialog = chat.elements["extension-ui-dialog"];
  const input = dialog.querySelector("input");
  input.value = "value";
  const submit = dialog.querySelector(".extension-ui-submit");
  const cancel = dialog.querySelector(".extension-ui-cancel");
  submit.click();
  assert.equal(submit.disabled, true);
  assert.equal(cancel.disabled, true);
  assert.equal(input.disabled, true);
  submit.click();
  cancel.click();
  assert.equal(responseCalls, 1, "in-flight dialog ignores duplicate actions");
  release();
  await flush();
  assert.equal(dialog.open, false);
  assert.equal(responseCalls, 1);
});

test("rename and delete refresh the first page while preserving the active filter", { timeout: 20_000 }, async (t) => {
  let filteredRows = [{ id: "chat-a", title: "Alpha A", busy: false }];
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Alpha A", busy: false },
      { id: "chat-b", title: "Beta B", busy: false },
    ],
    locale: "en",
    location: "http://localhost/",
    confirm: true,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions?q=alpha") {
        return jsonResponse({ sessions: filteredRows, nextCursor: null });
      }
      if (path === "/api/sessions/chat-a" && init.method === "PATCH") {
        const payload = JSON.parse(init.body);
        filteredRows = [{ id: "chat-a", title: payload.title, busy: false }];
        return jsonResponse({ session: { id: "chat-a", title: payload.title, busy: false } });
      }
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        filteredRows = filteredRows.filter((session) => session.id !== "chat-a");
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: filteredRows[0]?.title ?? "Alpha A", busy: false },
          messages: [],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const filter = chat.elements["session-filter"];
  filter.value = "alpha";
  filter.dispatchEvent("input");
  await delay(300);
  await flush(20);
  assert.deepEqual(sessionRows(chat).map((row) => row.dataset.sessionId), ["chat-a"]);

  sessionRows(chat)[0].querySelector(".session-item").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Alpha A");
  assert.equal(chat.locationStub.href, "http://localhost/?chat=chat-a");

  actionButton(sessionRows(chat)[0], "session-rename").click();
  const input = renameInput(chat);
  input.value = "Alpha Renamed";
  input.dispatchEvent("keydown", { key: "Enter" });
  await flush();
  const patchIndex = chat.fetchCalls.findIndex((call) => call.method === "PATCH");
  assert.ok(chat.fetchCalls.slice(patchIndex + 1).some((call) => call.path === "/api/sessions?q=alpha"));
  assert.equal(chat.elements["chat-title"].textContent, "Alpha Renamed");
  assert.equal(sessionRows(chat)[0].querySelector(".session-item").textContent, "Alpha Renamed");

  actionButton(sessionRows(chat)[0], "session-delete").click();
  await flush();
  const deleteIndex = chat.fetchCalls.findIndex((call) => call.method === "DELETE");
  assert.ok(chat.fetchCalls.slice(deleteIndex + 1).some((call) => call.path === "/api/sessions?q=alpha"));
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(chat.locationStub.href, "http://localhost/");
  assert.equal(sessionRows(chat).length, 0);
  assert.ok(chat.elements["session-list"].textContent.includes("No matching conversations"));
});

test("commands load lazily on slash input with per-chat caching, in-flight dedupe, and retry after failure", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  let chatACommandsCalls = 0;
  let chatBCommandsCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30" || path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: path.includes("chat-a") ? "chat-a" : "chat-b", title: "Chat", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        chatACommandsCalls += 1;
        if (chatACommandsCalls === 1) {
          return jsonResponse({ code: "internal_error", message: "boom" }, false, 500);
        }
        return jsonResponse({ commands: [{ name: "cmd-a", description: "Command A", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b/commands") {
        chatBCommandsCalls += 1;
        return jsonResponse({ commands: [{ name: "cmd-b", description: "Command B", source: "extension" }] });
      }
      return undefined;
    },
  });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chatACommandsCalls, 0, "selecting a chat must not request commands");

  const lazyInput = chat.elements["prompt-input"];
  const lazyMenu = chat.elements["slash-menu"];
  assertSlashMenuClosedAria(lazyInput, lazyMenu, "initial slash menu");
  lazyInput.value = "/";
  lazyInput.dispatchEvent("input");
  await flush();
  assert.equal(chatACommandsCalls, 1, "typing slash triggers the first lazy commands request");
  assertSlashMenuClosedAria(lazyInput, lazyMenu, "failed commands");

  lazyInput.dispatchEvent("input");
  await flush();
  assert.equal(chatACommandsCalls, 2, "commands failures are not cached and retry is allowed");
  assert.ok(lazyMenu.textContent.includes("cmd-a"));
  assertSlashMenuOpenAria(lazyInput, lazyMenu, 0, "retried commands");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(chatBCommandsCalls, 0, "switching chats must not eagerly fetch commands");
  assertSlashMenuClosedAria(lazyInput, lazyMenu, "chat switch");
  lazyInput.value = "/";
  lazyInput.dispatchEvent("input");
  await flush();
  assert.equal(chatBCommandsCalls, 1);
  assert.ok(lazyMenu.textContent.includes("cmd-b"));
  assert.ok(!lazyMenu.textContent.includes("cmd-a"));
  assertSlashMenuOpenAria(lazyInput, lazyMenu, 0, "chat B commands");

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  lazyInput.value = "/";
  lazyInput.dispatchEvent("input");
  await flush();
  assert.equal(chatACommandsCalls, 2, "cached commands are reused per chat");
  assert.ok(lazyMenu.textContent.includes("cmd-a"));
  assertSlashMenuOpenAria(lazyInput, lazyMenu, 0, "cached chat A commands");
  assert.equal(chatBCommandsCalls, 1);
});

test("slash palette renders all 14 commands with source badges, ranking, filtering, clamping, and cache reuse", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let commandCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        commandCalls += 1;
        return jsonResponse({ commands: SLASH_COMMANDS });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  const optionElements = () => menu.querySelectorAll(".slash-item");
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(commandCalls, 0, "selecting a chat does not request commands");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(commandCalls, 1);
  assert.equal(menu.hidden, false);
  const options = optionElements();
  assert.equal(options.length, 14, "all matching commands render without a 12-item cap");
  assert.deepEqual(options.map((option) => option.tagName), Array(14).fill("button"));
  assert.ok(options.every((option) => option.type === "button" && option.getAttribute("role") === "option"));
  assert.ok(options.every((option) => option.getAttribute("tabindex") === "-1" && option.tabIndex === -1));
  assert.deepEqual(
    options.map((option) => option.querySelector(".slash-name").textContent),
    ["/pi-kit", "/pi-kit-status", ...SLASH_SKILL_NAMES.map((name) => `/skill:${name}`)],
  );
  assert.ok(options.some((option) => option.textContent.includes("/skill:pi-kit-maintenance")));
  const sourceCounts = options.reduce((counts, option) => {
    const source = option.querySelector(".slash-source").textContent;
    counts[source] = (counts[source] ?? 0) + 1;
    return counts;
  }, {});
  assert.deepEqual(sourceCounts, { extension: 1, prompt: 1, skill: 12 });
  assert.equal(options[0].dataset.selected, "true");
  assert.equal(options[0].getAttribute("aria-selected"), "true");
  assert.ok(options.slice(1).every((option) => option.getAttribute("aria-selected") === "false"));
  assert.equal(menu.scrollTop, 0);
  assertSlashMenuOpenAria(input, menu, 0, "initial 14-option palette");

  input.dispatchEvent("keydown", { key: "ArrowUp" });
  assert.equal(optionElements()[13].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 13, "wrapped-up palette");
  menu.scrollTop = 80;
  input.value = "/skill:";
  input.dispatchEvent("input");
  await flush();
  assert.equal(menu.hidden, false);
  assert.equal(menu.scrollTop, 0, "changing the option list resets menu scroll");
  assert.equal(optionElements().length, 12);
  assert.ok(optionElements().every((option) => option.querySelector(".slash-source").textContent === "skill"));
  assert.equal(optionElements()[11].getAttribute("aria-selected"), "true", "selection index clamps to the filtered list");
  assertSlashMenuOpenAria(input, menu, 11, "filtered and clamped palette");

  input.value = "/nomatch";
  input.dispatchEvent("input");
  await flush();
  assertSlashMenuClosedAria(input, menu, "no-match palette");
  assert.equal(optionElements().length, 0);

  input.value = "/testing";
  input.dispatchEvent("input");
  await flush();
  assert.equal(menu.hidden, false);
  assert.deepEqual(
    optionElements().map((option) => option.querySelector(".slash-name").textContent),
    ["/skill:testing", "/skill:quality-gates"],
    "bare skill-name match ranks before description matches",
  );
  assertSlashMenuOpenAria(input, menu, 0, "ranked palette");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(optionElements().length, 14);
  assert.equal(commandCalls, 1, "reopening the palette reuses cached commands");
  assertSlashMenuOpenAria(input, menu, 0, "reopened palette");
  input.dispatchEvent("keydown", { key: "Escape" });
  assertSlashMenuClosedAria(input, menu, "Escape dismissal");
  input.dispatchEvent("input");
  await flush();
  assert.equal(optionElements().length, 14);
  assertSlashMenuOpenAria(input, menu, 0, "menu reopened from cached commands");
  assert.equal(commandCalls, 1, "cached commands do not trigger another request");
});

test("slash palette supports keyboard selection, Enter/Tab fill, Escape, last option click, and missing scrollIntoView", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        return jsonResponse({ commands: SLASH_COMMANDS });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  const optionElements = () => menu.querySelectorAll(".slash-item");
  const promptRequests = () => chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  input.focus();
  const options = optionElements();
  assert.equal(options.length, 14);
  assertSlashMenuOpenAria(input, menu, 0, "keyboard initial palette");

  const down = input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(down.defaultPrevented, true);
  assert.equal(optionElements()[0], options[0], "selection updates option attributes in place");
  assert.equal(optionElements()[1].dataset.selected, "true");
  assert.equal(optionElements()[1].getAttribute("aria-selected"), "true");
  assert.equal(optionElements()[0].getAttribute("aria-selected"), "false");
  assertSlashMenuOpenAria(input, menu, 1, "ArrowDown selection");
  assert.deepEqual(optionElements()[1].scrollIntoViewCalls.at(-1), { block: "nearest" });
  assert.equal(optionElements()[0].scrollIntoViewCalls.length, 0);
  assert.equal(chat.document.activeElement, input);
  assert.equal(optionElements()[1].focusCount, 0);

  input.dispatchEvent("keydown", { key: "ArrowUp" });
  assert.equal(optionElements()[0].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 0, "ArrowUp selection");
  input.dispatchEvent("keydown", { key: "ArrowUp" });
  assert.equal(optionElements()[13].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 13, "ArrowUp wrap selection");
  assert.deepEqual(optionElements()[13].scrollIntoViewCalls.at(-1), { block: "nearest" });
  input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(optionElements()[0].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 0, "ArrowDown wrap selection");
  input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(optionElements()[1].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 1, "ArrowDown after wrap selection");

  const focusBeforeEnter = input.focusCount;
  const enter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, true);
  assert.equal(input.value, "/pi-kit-status ");
  assertSlashMenuClosedAria(input, menu, "Enter choose");
  assert.equal(menu.children.length, 0);
  assert.ok(input.focusCount > focusBeforeEnter);
  assert.equal(promptRequests(), 0, "Enter selecting a command never submits the prompt");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assertSlashMenuOpenAria(input, menu, 0, "reopened before Tab");
  input.dispatchEvent("keydown", { key: "ArrowDown" });
  assertSlashMenuOpenAria(input, menu, 1, "ArrowDown before Tab");
  const tab = input.dispatchEvent("keydown", { key: "Tab" });
  assert.equal(tab.defaultPrevented, true);
  assert.equal(input.value, "/pi-kit-status ");
  assertSlashMenuClosedAria(input, menu, "Tab choose");
  assert.equal(promptRequests(), 0, "Tab selecting a command never submits the prompt");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assertSlashMenuOpenAria(input, menu, 0, "reopened before Escape");
  const escape = input.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assertSlashMenuClosedAria(input, menu, "Escape dismissal");
  assert.equal(menu.children.length, 0);
  assert.equal(input.value, "/");
  assert.equal(promptRequests(), 0, "Escape only hides the palette");

  input.dispatchEvent("input");
  await flush();
  assertSlashMenuOpenAria(input, menu, 0, "reopened before click");
  const last = optionElements()[13];
  const mouseDown = last.dispatchEvent("mousedown");
  assert.equal(mouseDown.defaultPrevented, true);
  const focusBeforeClick = input.focusCount;
  last.click();
  assert.equal(input.value, "/skill:testing ");
  assertSlashMenuClosedAria(input, menu, "click choose");
  assert.ok(input.focusCount > focusBeforeClick);
  assert.equal(promptRequests(), 0, "clicking a command fills the composer without submitting");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assertSlashMenuOpenAria(input, menu, 0, "reopened without scrollIntoView");
  for (const option of optionElements()) option.scrollIntoView = undefined;
  input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(optionElements()[1].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 1, "ArrowDown without scrollIntoView");
  input.dispatchEvent("keydown", { key: "ArrowUp" });
  assert.equal(optionElements()[0].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 0, "ArrowUp without scrollIntoView");
  assert.equal(promptRequests(), 0);
});

test("slash palette clears ARIA state when the composer submits", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let promptBody;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        return jsonResponse({ commands: SLASH_COMMANDS });
      }
      if (path === "/api/sessions/chat-a/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "/pi-kit";
  input.dispatchEvent("input");
  await flush();
  assertSlashMenuOpenAria(input, menu, 0, "open palette before submit");

  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assertSlashMenuClosedAria(input, menu, "prompt submit");
  assert.equal(promptBody.text, "/pi-kit");
});

test("stale command responses are ignored after chat switch and delete", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  let releaseA;
  let releaseB;
  const gateA = new Promise((resolvePromise) => { releaseA = resolvePromise; });
  const gateB = new Promise((resolvePromise) => { releaseB = resolvePromise; });
  let callsA = 0;
  let callsB = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: sessions[1], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        callsA += 1;
        await gateA;
        return jsonResponse({ commands: [{ name: "stale-a", description: "Stale A", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b/commands") {
        callsB += 1;
        await gateB;
        return jsonResponse({ commands: [{ name: "stale-b", description: "Stale B", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b" && init.method === "DELETE") {
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  const sessionButtons = () => chat.elements["session-list"].querySelectorAll(".session-item");
  sessionButtons().find((button) => button.textContent === "Chat A").click();
  await flush();
  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(callsA, 1);

  sessionButtons().find((button) => button.textContent === "Chat B").click();
  await flush();
  assert.equal(callsB, 0, "switching chats does not eagerly request commands");
  assertSlashMenuClosedAria(input, menu, "stale response chat switch");
  input.dispatchEvent("input");
  await flush();
  assert.equal(callsB, 1);
  releaseA();
  await flush();
  assertSlashMenuClosedAria(input, menu, "switched-away response");
  assert.ok(!menu.textContent.includes("stale-a"));
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);

  const rowB = chat.elements["session-list"].querySelectorAll(".session-row")
    .find((row) => row.dataset.sessionId === "chat-b");
  assert.ok(rowB);
  rowB.querySelector(".session-delete").click();
  await flush();
  assertSlashMenuClosedAria(input, menu, "chat delete");
  releaseB();
  await flush();
  assertSlashMenuClosedAria(input, menu, "deleted chat response");
  assert.ok(!menu.textContent.includes("stale-b"));
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);
});

test("structured paginated history renders thinking, tools, compaction, and falls back to legacy messages", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const structured = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    history: {
      entries: [
        { type: "message", id: "u1:0", role: "user", text: "hello history" },
        { type: "thinking", id: "a1:0", text: "hidden reasoning" },
        { type: "message", id: "a1:1", role: "assistant", text: "**bold answer**" },
        {
          type: "tool",
          id: "a1:2",
          toolCallId: "call-1",
          name: "read",
          args: "{\"path\":\"README.md\"}",
          output: "file body",
          status: "done",
        },
        { type: "compaction", id: "comp:compaction", summary: "older context summary" },
        { type: "message", id: "a2:0", role: "assistant", text: "after compaction" },
      ],
      nextCursor: "older-cursor",
    },
    notices: [],
  };
  const legacy = {
    summary: { id: "chat-b", title: "Chat B", busy: false },
    messages: [{ id: "legacy-1", role: "user", text: "legacy message" }],
    notices: [],
  };
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(structured);
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse(legacy);
      if (path === "/api/sessions/chat-a?limit=30&cursor=older-cursor") {
        return jsonResponse({
          summary: structured.summary,
          history: {
            entries: [
              { type: "message", id: "u0:0", role: "user", text: "older message" },
              { type: "message", id: "a0:0", role: "assistant", text: "older reply" },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements.messages.textContent.includes("hello history"));
  assert.ok(chat.elements.messages.textContent.includes("bold answer"));
  const assistant = chat.elements.messages.querySelector(".message-assistant");
  assert.ok(assistant);
  assert.equal(assistant.querySelector("strong")?.textContent, "bold answer");

  const thinking = chat.elements.messages.querySelector(".thinking-panel");
  assert.ok(thinking);
  assert.equal(thinking.open, false, "history thinking is rendered closed");
  assert.equal(thinking.querySelector("summary")?.textContent, "Thinking");
  assert.equal(thinking.querySelector(".thinking-text")?.textContent, "hidden reasoning");

  const tool = chat.elements.messages.querySelector(".tool-card");
  assert.ok(tool);
  assert.equal(tool.tagName, "details");
  assert.equal(tool.open, false, "history tool cards are rendered closed");
  assert.equal(tool.dataset.status, "done");
  assert.equal(tool.querySelector(".tool-status")?.textContent, "Done");
  assert.equal(tool.querySelector(".tool-header")?.querySelector("strong")?.textContent, "read");
  assert.equal(tool.querySelector(".tool-label")?.textContent, "Tool");
  assert.equal(tool.querySelector(".tool-args")?.textContent, "{\n  \"path\": \"README.md\"\n}");
  const toolOutput = tool.querySelector(".tool-output");
  assert.ok(toolOutput);
  assert.equal(toolOutput.querySelector(".tool-section-label")?.textContent, "Output");
  assert.equal(toolOutput.querySelector("pre")?.textContent, "file body");
  assert.equal(toolOutput.hidden, false);

  const compaction = chat.elements.messages.querySelector(".history-compaction");
  assert.ok(compaction);
  assert.equal(compaction.open, false, "history compaction is rendered closed");
  assert.equal(compaction.querySelector("summary")?.textContent, "Compaction");
  assert.equal(compaction.querySelector(".compaction-summary")?.textContent, "older context summary");

  const loadOlder = chat.elements["load-older"];
  assert.equal(loadOlder.hidden, false);
  assert.equal(loadOlder.disabled, false);
  loadOlder.click();
  await flush();
  assert.ok(chat.fetchCalls.some((call) => call.path === "/api/sessions/chat-a?limit=30&cursor=older-cursor"));
  const rendered = chat.elements.messages.children.map((child) => child.textContent);
  assert.ok(rendered[0].includes("older message"), "older page is prepended before current messages");
  assert.ok(rendered[1].includes("older reply"));
  assert.equal(loadOlder.hidden, true, "load earlier hides when the cursor is exhausted");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.ok(chat.elements.messages.textContent.includes("legacy message"), "legacy engine responses still render messages");
  assert.equal(chat.elements["load-older"].hidden, true);
});

test("merged notice entries render once chronologically and dedupe SSE, reload, switch, resync, and older pages", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const noticeOne = {
    type: "notice",
    id: "n-1",
    createdAt: "2026-12-14T12:00:01.000Z",
    level: "info",
    title: "Update ready",
    body: "Body one",
    operationId: "op-1",
  };
  const topNoticeOne = {
    id: "n-1",
    chatId: "chat-a",
    createdAt: "2026-12-14T12:00:01.000Z",
    level: "info",
    title: "Update ready",
    body: "Body one",
    operationId: "op-1",
  };
  let snapshotA = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    history: {
      entries: [
        { type: "message", id: "a-m1", role: "user", text: "first" },
        noticeOne,
        { type: "message", id: "a-m2", role: "assistant", text: "second" },
      ],
      nextCursor: "older-a",
      noticesMerged: true,
    },
    notices: [
      topNoticeOne,
      {
        id: "n-top-only",
        chatId: "chat-a",
        createdAt: "2026-12-14T12:00:02.000Z",
        level: "warning",
        title: "Top only",
        body: "must be ignored",
        operationId: "op-top",
      },
    ],
  };
  const snapshotB = {
    summary: { id: "chat-b", title: "Chat B", busy: false },
    history: {
      entries: [
        {
          type: "notice",
          id: "n-b",
          createdAt: "2026-12-14T12:01:00.000Z",
          level: "warning",
          title: "B notice",
          body: "Body B",
          operationId: "op-b",
        },
        { type: "message", id: "b-m1", role: "assistant", text: "B answer" },
      ],
      nextCursor: null,
      noticesMerged: true,
    },
    notices: [{
      id: "n-b",
      chatId: "chat-b",
      createdAt: "2026-12-14T12:01:00.000Z",
      level: "warning",
      title: "B notice",
      body: "Body B",
      operationId: "op-b",
    }],
  };
  const olderA = {
    summary: snapshotA.summary,
    history: {
      entries: [
        { type: "message", id: "a-m0", role: "user", text: "oldest" },
        {
          type: "notice",
          id: "n-old",
          createdAt: "2026-12-14T12:00:00.500Z",
          level: "info",
          title: "Older notice",
          body: "Older body",
          operationId: "op-old",
        },
        { type: "message", id: "a-m1", role: "user", text: "first" },
        noticeOne,
      ],
      nextCursor: null,
      noticesMerged: true,
    },
    notices: [],
  };
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    location: "http://localhost/?chat=chat-a",
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshotA);
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse(snapshotB);
      if (path === "/api/sessions/chat-a?limit=30&cursor=older-a") return jsonResponse(olderA);
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  await flush();
  const messages = chat.elements.messages;
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.deepEqual(renderedTimeline(messages), [
    "message:first",
    "notice:n-1",
    "message:second",
  ]);
  assert.equal(messages.querySelectorAll(".notice").length, 1, "top-level notices are ignored when noticesMerged is true");
  const renderedNotice = messages.querySelector(".notice");
  assert.equal(renderedNotice.dataset.noticeId, "n-1");
  assert.equal(renderedNotice.querySelector(".notice-title")?.textContent, "Update ready");
  assert.equal(renderedNotice.querySelector(".notice-body")?.textContent, "Body one");

  const [events] = chat.eventSources;
  events.emit({
    type: "notice",
    chatId: "chat-a",
    noticeId: "n-1",
    level: "info",
    message: "Update ready\nBody one",
  });
  await flush();
  assert.equal(messages.querySelectorAll(".notice").length, 1, "SSE duplicates of merged history notices are ignored");
  events.emit({
    type: "notice",
    chatId: "chat-a",
    noticeId: "n-live",
    level: "warning",
    message: "Live warning\nLive body",
  });
  events.emit({
    type: "notice",
    chatId: "chat-a",
    noticeId: "n-live",
    level: "warning",
    message: "Live warning\nLive body",
  });
  await flush();
  assert.deepEqual(renderedTimeline(messages), [
    "message:first",
    "notice:n-1",
    "message:second",
    "notice:n-live",
  ]);

  snapshotA = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    history: {
      entries: [
        { type: "message", id: "a-m1", role: "user", text: "first" },
        noticeOne,
        { type: "message", id: "a-m2", role: "assistant", text: "second" },
        {
          type: "notice",
          id: "n-live",
          createdAt: "2026-12-14T12:00:03.000Z",
          level: "warning",
          title: "Live warning",
          body: "Live body",
          operationId: "op-live",
        },
      ],
      nextCursor: "older-a",
      noticesMerged: true,
    },
    notices: [topNoticeOne, {
      id: "n-live",
      chatId: "chat-a",
      createdAt: "2026-12-14T12:00:03.000Z",
      level: "warning",
      title: "Live warning",
      body: "Live body",
      operationId: "op-live",
    }],
  };
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.deepEqual(renderedTimeline(messages), [
    "message:first",
    "notice:n-1",
    "message:second",
    "notice:n-live",
  ], "reconnect resync replaces live notices with one chronological snapshot copy");

  const sessionButtons = () => chat.elements["session-list"].querySelectorAll(".session-item");
  sessionButtons().find((button) => button.textContent === "Chat B").click();
  await flush();
  assert.deepEqual(renderedTimeline(messages), ["notice:n-b", "message:B answer"]);
  assert.equal(messages.querySelectorAll(".notice").length, 1);
  sessionButtons().find((button) => button.textContent === "Chat A").click();
  await flush();
  assert.deepEqual(renderedTimeline(messages), [
    "message:first",
    "notice:n-1",
    "message:second",
    "notice:n-live",
  ], "switching away and back resets per-chat notice dedupe without duplicates");

  chat.elements["load-older"].click();
  await flush();
  assert.ok(chat.fetchCalls.some((call) => call.path === "/api/sessions/chat-a?limit=30&cursor=older-a"));
  assert.deepEqual(renderedTimeline(messages), [
    "message:oldest",
    "notice:n-old",
    "message:first",
    "notice:n-1",
    "message:second",
    "notice:n-live",
  ], "older pages prepend new notices chronologically and skip duplicate history or notice ids");
  assert.equal(messages.querySelectorAll(".notice").length, 3);
  assert.equal(messages.querySelectorAll(".notice").filter((element) => element.dataset.noticeId === "n-1").length, 1);
});

test("old-engine structured and legacy snapshots fall back to top-level notices once without duplicates", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-old", title: "Chat Old", busy: false },
    { id: "chat-legacy", title: "Chat Legacy", busy: false },
  ];
  const oldNotices = [
    {
      id: "old-1",
      chatId: "chat-old",
      createdAt: "2026-12-14T12:00:01.000Z",
      level: "info",
      title: "Old one",
      body: "Old body one",
      operationId: "op-old-1",
    },
    {
      id: "old-2",
      chatId: "chat-old",
      createdAt: "2026-12-14T12:00:02.000Z",
      level: "warning",
      title: "Old two",
      body: "Old body two",
      operationId: "op-old-2",
    },
  ];
  const legacyNotices = [{
    id: "legacy-n",
    chatId: "chat-legacy",
    createdAt: "2026-12-14T12:00:01.000Z",
    level: "error",
    title: "Legacy notice",
    body: "Legacy body",
    operationId: "op-legacy",
  }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    location: "http://localhost/?chat=chat-old",
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-old?limit=30") {
        return jsonResponse({
          summary: { id: "chat-old", title: "Chat Old", busy: false },
          history: {
            entries: [{ type: "message", id: "old-m1", role: "user", text: "old entry" }],
            nextCursor: null,
          },
          notices: oldNotices,
        });
      }
      if (path === "/api/sessions/chat-legacy?limit=30") {
        return jsonResponse({
          summary: { id: "chat-legacy", title: "Chat Legacy", busy: false },
          messages: [{ id: "legacy-m1", role: "user", text: "legacy message" }],
          notices: legacyNotices,
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  await flush();
  const messages = chat.elements.messages;
  assert.equal(chat.elements["chat-title"].textContent, "Chat Old");
  assert.deepEqual(renderedTimeline(messages), [
    "message:old entry",
    "notice:old-1",
    "notice:old-2",
  ], "responses without noticesMerged render top-level notices once in order");
  assert.equal(messages.querySelectorAll(".notice").length, 2);
  const [events] = chat.eventSources;
  events.emit({
    type: "notice",
    chatId: "chat-old",
    noticeId: "old-1",
    level: "info",
    message: "Old one\nOld body one",
  });
  await flush();
  assert.equal(messages.querySelectorAll(".notice").length, 2, "SSE duplicates of old-engine top-level notices are ignored");

  const sessionButtons = () => chat.elements["session-list"].querySelectorAll(".session-item");
  sessionButtons().find((button) => button.textContent === "Chat Legacy").click();
  await flush();
  assert.deepEqual(renderedTimeline(messages), [
    "message:legacy message",
    "notice:legacy-n",
  ], "legacy snapshots without history still render messages and top-level notices once");
  assert.equal(messages.querySelectorAll(".notice").length, 1);
  events.emit({
    type: "notice",
    chatId: "chat-legacy",
    noticeId: "legacy-n",
    level: "error",
    message: "Legacy notice\nLegacy body",
  });
  await flush();
  assert.equal(messages.querySelectorAll(".notice").length, 1, "legacy top-level notices also dedupe SSE by id");

  sessionButtons().find((button) => button.textContent === "Chat Old").click();
  await flush();
  assert.equal(messages.querySelectorAll(".notice").length, 2, "switching back does not duplicate top-level notices");
});

test("stale command responses are ignored after invalidation and resync", { timeout: 20_000 }, async (t) => {
  let releaseFirst;
  const firstGate = new Promise((resolvePromise) => { releaseFirst = resolvePromise; });
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let commandsCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        commandsCalls += 1;
        if (commandsCalls === 1) {
          await firstGate;
          return jsonResponse({ commands: [{ name: "stale-cmd", description: "Stale", source: "extension" }] });
        }
        return jsonResponse({ commands: [{ name: "fresh-cmd", description: "Fresh", source: "extension" }] });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      return undefined;
    },
  });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  chat.elements["prompt-input"].value = "/";
  chat.elements["prompt-input"].dispatchEvent("input");
  await flush();
  assert.equal(commandsCalls, 1);

  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(chat.elements["slash-menu"].hidden, true, "resync invalidates the in-flight commands request");
  releaseFirst();
  await flush();
  assert.equal(commandsCalls, 1, "a stale command response must not trigger a duplicate request");
  assert.equal(chat.elements["slash-menu"].hidden, true, "a stale command response must not populate the palette");
  assert.ok(!chat.elements["slash-menu"].textContent.includes("stale-cmd"));

  chat.elements["prompt-input"].dispatchEvent("input");
  await flush();
  assert.equal(commandsCalls, 2);
  assert.ok(chat.elements["slash-menu"].textContent.includes("fresh-cmd"));
  assert.ok(!chat.elements["slash-menu"].textContent.includes("stale-cmd"));
});

test("failed reconnect resync hides the open slash menu and clears its ARIA state immediately", { timeout: 20_000 }, async (t) => {
  let snapshotFails = false;
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        if (snapshotFails) {
          return jsonResponse({ code: "engine_unavailable", message: "The Pi engine is unavailable" }, false, 502);
        }
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        return jsonResponse({ commands: [{ name: "review", description: "Review changes", source: "extension" }] });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assertSlashMenuOpenAria(input, menu, 0, "open slash menu before resync");

  snapshotFails = true;
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events);
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assertSlashMenuClosedAria(input, menu, "resync snapshot failure");
  assert.equal(menu.querySelectorAll(".slash-item").length, 0, "resync snapshot failure removes stale options");
});

test("live tool events update structured history tool cards instead of duplicating them", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: true },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: true },
          history: {
            entries: [
              { type: "message", id: "u1:0", role: "user", text: "run a tool" },
              {
                type: "tool",
                id: "a1:1",
                toolCallId: "call-live",
                name: "read",
                args: "{\"path\":\"README.md\"}",
                output: "",
                status: "running",
              },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "m2", role: "assistant", text: "from B" }],
          notices: [],
        });
      }
      return undefined;
    },
  });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  let cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dataset.status, "running");
  assert.equal(cards[0].querySelector(".tool-header")?.querySelector("strong")?.textContent, "read");

  const [events] = chat.eventSources;
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-live",
    name: "read",
    status: "done",
    args: "{\"path\":\"README.md\"}",
    output: "file body",
    durationMs: 1200,
  });
  cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 1, "live update must mutate the history card");
  assert.equal(cards[0].dataset.status, "done");
  assert.equal(cards[0].querySelector(".tool-status")?.textContent, "Done · 1.2s");
  assert.equal(cards[0].querySelector(".tool-output")?.querySelector("pre")?.textContent, "file body");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  events.emit({
    type: "tool",
    chatId: "chat-b",
    toolCallId: "call-live",
    name: "bash",
    status: "running",
    args: "ls",
  });
  cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 1, "switching chats clears registered history tool cards");
  assert.equal(cards[0].querySelector(".tool-header")?.querySelector("strong")?.textContent, "bash");
});

test("activity cards start closed in live and history, preserve open state, and close with focus to the summary", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: true }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: true },
          history: {
            entries: [
              { type: "thinking", id: "th-history", text: "history reasoning" },
              {
                type: "tool",
                id: "tool-history",
                toolCallId: "call-history",
                name: "read",
                args: "{\"path\":\"README.md\"}",
                output: "",
                status: "running",
              },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  const historyThinking = chat.elements.messages.querySelector(".thinking-panel");
  const historyTool = chat.elements.messages.querySelector(".tool-card");
  assert.equal(historyThinking.tagName, "details");
  assert.equal(historyThinking.open, false);
  assert.equal(historyTool.tagName, "details");
  assert.equal(historyTool.open, false);
  for (const card of [historyThinking, historyTool]) {
    const close = card.querySelector(".activity-close");
    assert.equal(close.tagName, "button");
    assert.equal(close.type, "button");
    assert.equal(close.textContent, "Close");
    assert.equal(close.title, "Close activity card");
    assert.equal(close.getAttribute("aria-label"), "Close activity card");
  }
  const historyToolOutput = historyTool.querySelector(".tool-output");
  assert.equal(historyToolOutput.hidden, true, "empty tool output is hidden");

  historyTool.open = true;
  const [events] = chat.eventSources;
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-history",
    name: "read",
    status: "done",
    args: "{\"path\":\"README.md\"}",
    output: "file body",
    durationMs: 1500,
  });
  await flush();
  assert.equal(historyTool.open, true, "live updates preserve the chosen open state");
  assert.equal(historyTool.dataset.status, "done");
  assert.equal(historyTool.querySelector(".tool-status").textContent, "Done · 1.5s");
  assert.equal(historyToolOutput.hidden, false);
  assert.equal(historyToolOutput.querySelector("pre").textContent, "file body");

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-history",
    name: "read",
    status: "error",
    args: "{\"path\":\"README.md\"}",
    output: "permission denied",
  });
  await flush();
  assert.equal(historyTool.open, true, "error transitions preserve the open state");
  assert.equal(historyTool.dataset.status, "error");
  assert.equal(historyTool.querySelector(".tool-status").textContent, "Failed");
  assert.equal(historyToolOutput.querySelector("pre").textContent, "permission denied");

  const historySummary = historyTool.querySelector("summary");
  historyTool.querySelector(".activity-close").click();
  assert.equal(historyTool.open, false);
  assert.equal(chat.document.activeElement, historySummary);

  events.emit({ type: "thinking", chatId: "chat-a", text: "live step 1" });
  await flush();
  const thinkingPanels = chat.elements.messages.querySelectorAll(".thinking-panel");
  assert.equal(thinkingPanels.length, 2);
  const liveThinking = thinkingPanels[1];
  assert.equal(liveThinking.open, false, "live thinking starts closed");
  assert.equal(liveThinking.querySelector(".thinking-text").textContent, "live step 1");
  liveThinking.open = true;
  events.emit({ type: "thinking", chatId: "chat-a", text: " then step 2" });
  await flush();
  assert.equal(liveThinking.open, true, "thinking deltas preserve the chosen open state");
  assert.equal(liveThinking.querySelector(".thinking-text").textContent, "live step 1 then step 2");
  const liveSummary = liveThinking.querySelector("summary");
  liveThinking.querySelector(".activity-close").click();
  assert.equal(liveThinking.open, false);
  assert.equal(chat.document.activeElement, liveSummary);

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-live",
    name: "bash",
    status: "running",
    args: "{\"command\":\"ls\"}",
  });
  await flush();
  const liveTools = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(liveTools.length, 2);
  const liveTool = liveTools[1];
  assert.equal(liveTool.open, false, "new live tool cards start closed");
  assert.equal(liveTool.dataset.toolCallId, "call-live");
  assert.equal(liveTool.querySelector(".tool-args").textContent, "{\n  \"command\": \"ls\"\n}");
  liveTool.open = true;
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-live",
    name: "bash",
    status: "done",
    args: "{\"command\":\"ls\"}",
    output: "README.md",
    durationMs: 200,
  });
  await flush();
  assert.equal(liveTool.open, true);
  assert.equal(liveTool.dataset.status, "done");
  assert.equal(liveTool.querySelector(".tool-status").textContent, "Done · 0.2s");
});

test("tool activity cards pretty-print or preserve args safely, truncate long fields, and surface error output", { timeout: 20_000 }, async (t) => {
  const longArg = "a".repeat(720);
  const longOutput = "o".repeat(2100);
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              {
                type: "tool",
                id: "pretty",
                toolCallId: "call-pretty",
                name: "edit",
                args: "{\"path\":\"a.txt\",\"line\":2}",
                output: "",
                status: "done",
              },
              {
                type: "tool",
                id: "raw",
                toolCallId: "call-raw",
                name: "bash",
                args: "not { json",
                output: "ok",
                status: "done",
              },
              {
                type: "tool",
                id: "long",
                toolCallId: "call-long",
                name: "bash",
                args: `{"value":"${longArg}"}`,
                output: longOutput,
                status: "error",
              },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 3);

  const pretty = cards[0];
  assert.equal(pretty.querySelector(".tool-args").textContent, "{\n  \"path\": \"a.txt\",\n  \"line\": 2\n}");
  assert.equal(pretty.querySelector(".tool-output").hidden, true);

  const raw = cards[1];
  assert.equal(raw.querySelector(".tool-args").textContent, "not { json");

  const long = cards[2];
  const longArgs = long.querySelector(".tool-args").textContent;
  assert.equal(longArgs.length, 601);
  assert.ok(longArgs.endsWith("…"));
  assert.equal(long.dataset.status, "error");
  assert.equal(long.querySelector(".tool-status").textContent, "Failed");
  const errorOutput = long.querySelector(".tool-output");
  assert.equal(errorOutput.hidden, false);
  assert.equal(errorOutput.querySelector(".tool-section-label").textContent, "Output");
  const outputText = errorOutput.querySelector("pre").textContent;
  assert.equal(outputText.length, 2001);
  assert.ok(outputText.endsWith("…"));
});

test("upward scrolling near the top auto-loads earlier history once with aria-busy, dedupe, and focus fallback", { timeout: 20_000 }, async (t) => {
  let releaseOlder;
  const olderGate = new Promise((resolvePromise) => { releaseOlder = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "m3", role: "assistant", text: "newest" }],
            nextCursor: "cursor-1",
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a?limit=30&cursor=cursor-1") {
        await olderGate;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "m1", role: "user", text: "oldest" },
              { type: "message", id: "m3", role: "assistant", text: "newest" },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const messages = chat.elements.messages;
  messages.clientHeight = 400;
  messages.scrollHeight = 1000;
  messages.scrollTop = 1000;
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path.includes("cursor=")).length, 0, "initial render does not auto-load");
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path.includes("cursor=")).length, 0, "unchanged programmatic scroll does not auto-load");

  const loadOlder = chat.elements["load-older"];
  loadOlder.focus();
  messages.scrollTop = 10;
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path.includes("cursor=cursor-1")).length, 1);
  assert.equal(loadOlder.getAttribute("aria-busy"), "true");
  assert.equal(messages.getAttribute("aria-busy"), "true");
  assert.equal(loadOlder.disabled, true);

  messages.scrollTop = 4;
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path.includes("cursor=cursor-1")).length, 1, "single-flight load ignores extra scroll events");

  releaseOlder();
  await flush();
  assert.equal(messages.getAttribute("aria-busy"), "false");
  assert.equal(loadOlder.getAttribute("aria-busy"), "false");
  assert.equal(loadOlder.hidden, true);
  const rendered = messages.querySelectorAll(".message").map((element) => element.querySelector(".message-text").textContent);
  assert.deepEqual(rendered, ["oldest", "newest"], "older entries are prepended chronologically and duplicates are skipped");
  assert.equal(chat.document.activeElement, messages, "hiding the focused control moves focus to #messages, never body");
});

test("history prepends preserve the scroll anchor without changing follow or jump state", { timeout: 20_000 }, async (t) => {
  let releaseOlder;
  const olderGate = new Promise((resolvePromise) => { releaseOlder = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "m2", role: "assistant", text: "current" }],
            nextCursor: "cursor-1",
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a?limit=30&cursor=cursor-1") {
        await olderGate;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "m0", role: "user", text: "older one" },
              { type: "message", id: "m1", role: "assistant", text: "older two" },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const messages = chat.elements.messages;
  messages.clientHeight = 40;
  Object.defineProperty(messages, "scrollHeight", {
    configurable: true,
    get() { return messages.children.length * 100; },
  });
  chat.elements["load-older"].click();
  await flush();
  // Detached content shows the jump button before the older page resolves.
  messages.scrollTop = 10;
  messages.dispatchEvent("scroll");
  const [events] = chat.eventSources;
  events.emit({ type: "notice", chatId: "chat-a", message: "new while detached", level: "info" });
  await flush();
  const jump = chat.elements["jump-latest"];
  assert.equal(jump.hidden, false);
  assert.equal(messages.scrollTop, 10, "detached content does not move the viewport");

  messages.scrollTop = 0;
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(jump.hidden, false);
  releaseOlder();
  await flush();
  assert.equal(messages.children.length, 4);
  assert.equal(messages.scrollTop, 200, "prepending adjusts scrollTop by the added height");
  assert.equal(jump.hidden, false, "prepending does not clear unseen content state");
});

test("load earlier failures surface near the control without jump state and clear on retry, resync, or select", { timeout: 20_000 }, async (t) => {
  let releaseOlder;
  const olderGate = new Promise((resolvePromise) => { releaseOlder = resolvePromise; });
  let cursorAttempts = 0;
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "a-current", role: "assistant", text: "current A" }],
            nextCursor: "older-a",
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a?limit=30&cursor=older-a") {
        cursorAttempts += 1;
        if (cursorAttempts === 1) {
          return jsonResponse({ code: "internal_error", message: "older page failed" }, false, 500);
        }
        if (cursorAttempts === 2) {
          return jsonResponse({ code: "internal_error" }, false, 500);
        }
        await olderGate;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "a-older-1", role: "user", text: "older A 1" },
              { type: "message", id: "a-older-2", role: "assistant", text: "older A 2" },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          history: {
            entries: [{ type: "message", id: "b-current", role: "assistant", text: "current B" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  const messages = chat.elements.messages;
  const historyError = chat.elements["history-error"];
  const loadOlder = chat.elements["load-older"];
  const jump = chat.elements["jump-latest"];
  messages.clientHeight = 400;
  messages.scrollHeight = 1000;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(messages.scrollTop, 1000);

  messages.scrollTop = 0;
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(cursorAttempts, 1, "scrolling near the top auto-loads the earlier page");
  assert.equal(historyError.hidden, false);
  assert.equal(historyError.getAttribute("role"), "alert");
  assert.equal(historyError.textContent, "older page failed");
  assert.equal(messages.querySelector(".message-error"), null, "failed earlier loads do not append to messages");
  assert.equal(messages.children.length, 1);
  assert.equal(messages.scrollTop, 0, "failed earlier loads leave the viewport untouched");
  assert.equal(jump.hidden, true, "failed earlier loads do not show jump-latest");
  assert.equal(loadOlder.hidden, false);
  assert.equal(loadOlder.disabled, false);
  assert.equal(loadOlder.getAttribute("aria-busy"), "false");
  assert.equal(messages.getAttribute("aria-busy"), "false");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(historyError.hidden, true, "selecting another chat clears the history error");
  assert.equal(historyError.textContent, "");

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  loadOlder.click();
  await flush();
  assert.equal(cursorAttempts, 2);
  assert.equal(historyError.hidden, false);
  assert.equal(historyError.textContent, "Could not load earlier messages. Try again.");
  assert.equal(messages.querySelector(".message-error"), null);
  assert.equal(jump.hidden, true);
  assert.equal(loadOlder.hidden, false);
  assert.equal(loadOlder.disabled, false);

  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(historyError.hidden, true, "reconnect resync clears the history error");

  const childrenBeforeRetry = messages.children.length;
  loadOlder.click();
  await flush();
  assert.equal(cursorAttempts, 3);
  assert.equal(historyError.hidden, true, "starting a new earlier load clears the previous error");
  assert.equal(loadOlder.disabled, true);
  releaseOlder();
  await flush();
  assert.equal(historyError.hidden, true);
  assert.equal(messages.children.length, childrenBeforeRetry + 2);
  assert.ok(messages.children[0].textContent.includes("older A 1"));
  assert.ok(messages.children[1].textContent.includes("older A 2"));
  assert.equal(loadOlder.hidden, true);
  assert.equal(jump.hidden, true);
});

test("follow-tail pins content at the bottom, detached content shows jump-latest, and manual bottom or click resumes follow", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "m1", role: "assistant", text: "seed" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const messages = chat.elements.messages;
  const jump = chat.elements["jump-latest"];
  messages.clientHeight = 400;
  messages.scrollHeight = 1000;
  messages.scrollTop = 600;
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(jump.hidden, true);

  const [events] = chat.eventSources;
  events.emit({ type: "delta", chatId: "chat-a", text: "streamed answer" });
  await flush();
  assert.equal(messages.scrollTop, 1000, "content arriving at the bottom keeps the viewport pinned");
  assert.equal(jump.hidden, true);

  messages.scrollTop = 100;
  messages.dispatchEvent("scroll");
  await flush();
  assert.equal(jump.hidden, true, "scrolling up without unseen content keeps jump hidden");

  events.emit({ type: "delta", chatId: "chat-a", text: " more" });
  await delay(80);
  await flush();
  assert.equal(messages.scrollTop, 100, "detached streaming content leaves scrollTop untouched");
  assert.equal(jump.hidden, false, "detached streaming content shows jump-latest immediately");

  events.emit({ type: "tool", chatId: "chat-a", toolCallId: "call-1", name: "bash", status: "running", args: "{\"command\":\"ls\"}" });
  await flush();
  assert.equal(messages.scrollTop, 100);
  assert.equal(jump.hidden, false);
  assert.equal(jump.getAttribute("aria-controls"), "messages");

  jump.focus();
  jump.click();
  assert.equal(messages.scrollTop, 1000);
  assert.equal(jump.hidden, true);
  assert.equal(chat.document.activeElement, chat.elements["prompt-input"], "hiding the focused jump button returns focus to the prompt");

  messages.scrollTop = 120;
  messages.dispatchEvent("scroll");
  await flush();
  events.emit({ type: "notice", chatId: "chat-a", message: "another notice", level: "info" });
  await flush();
  assert.equal(messages.scrollTop, 120);
  assert.equal(jump.hidden, false);

  messages.scrollTop = 600;
  messages.dispatchEvent("scroll");
  assert.equal(jump.hidden, true, "manual scroll to the bottom resumes follow and hides jump");
  events.emit({ type: "notice", chatId: "chat-a", message: "after resume", level: "info" });
  await flush();
  assert.equal(messages.scrollTop, 1000, "follow-tail resumes after manual bottom scroll");
  assert.equal(jump.hidden, true);
});

test("reconnect resync resets unseen content, jump-latest, and restores the newest page at the bottom", { timeout: 20_000 }, async (t) => {
  let snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    history: {
      entries: [{ type: "message", id: "m1", role: "user", text: "initial" }],
      nextCursor: "cursor-1",
    },
    notices: [],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const messages = chat.elements.messages;
  messages.clientHeight = 400;
  messages.scrollHeight = 1200;
  messages.scrollTop = 200;
  messages.dispatchEvent("scroll");
  const [events] = chat.eventSources;
  events.emit({ type: "delta", chatId: "chat-a", text: "unseen partial" });
  await flush();
  const jump = chat.elements["jump-latest"];
  assert.equal(jump.hidden, false);

  snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: true },
    history: {
      entries: [
        { type: "message", id: "m1", role: "user", text: "initial" },
        { type: "message", id: "m2", role: "assistant", text: "resynced newest" },
      ],
      nextCursor: null,
    },
    notices: [],
  };
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.ok(messages.textContent.includes("resynced newest"));
  assert.ok(!messages.textContent.includes("unseen partial"));
  assert.equal(jump.hidden, true, "resync clears unseen content and hides jump");
  assert.equal(messages.scrollTop, messages.scrollHeight, "resync restores the newest page at the bottom");
  assert.equal(chat.elements["connection-error"].hidden, true);
  assert.equal(chat.elements["cancel-run"].hidden, false, "busy state and SSE resync semantics are preserved");
});

test("load earlier responses are ignored after switching chats", { timeout: 20_000 }, async (t) => {
  let releaseOlder;
  const olderGate = new Promise((resolvePromise) => { releaseOlder = resolvePromise; });
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "a-current", role: "assistant", text: "current A" }],
            nextCursor: "older-a",
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a?limit=30&cursor=older-a") {
        await olderGate;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "a-older", role: "user", text: "stale older A" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          history: {
            entries: [{ type: "message", id: "b-current", role: "assistant", text: "current B" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  chat.elements["load-older"].click();
  await flush();
  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  releaseOlder();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.ok(chat.elements.messages.textContent.includes("current B"));
  assert.ok(!chat.elements.messages.textContent.includes("stale older A"));
  assert.equal(chat.elements["load-older"].hidden, true);
});

test("mobile drawer sets inert state, traps focus, closes on Escape/backdrop, and restores focus", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    mobile: true,
    matchMedia: true,
  });
  const { elements } = chat;
  assert.equal(elements.sidebar.inert, true);
  assert.equal(elements.sidebar.getAttribute("inert"), "");
  assert.equal(elements.sidebar.getAttribute("aria-hidden"), "true");
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(elements["sidebar-backdrop"].hidden, true);
  assert.equal(elements["sidebar-backdrop"].getAttribute("aria-hidden"), "true");
  assert.equal(elements["chat-panel"].inert, false);
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-expanded"), "false");
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-controls"), "sidebar");
  assert.equal(elements["sidebar-toggle"].title, "Open chat menu");
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-label"), "Open chat menu");

  elements["sidebar-toggle"].focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  assert.equal(elements.sidebar.inert, false);
  assert.equal(elements.sidebar.hasAttribute("inert"), false);
  assert.equal(elements.sidebar.hasAttribute("aria-hidden"), false);
  assert.equal(elements["sidebar-backdrop"].hidden, false);
  assert.equal(elements["sidebar-backdrop"].getAttribute("aria-hidden"), "false");
  assert.equal(elements["chat-panel"].inert, true);
  assert.equal(elements["chat-panel"].getAttribute("inert"), "");
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-expanded"), "true");
  assert.equal(elements["sidebar-toggle"].title, "Close chat menu");
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-label"), "Close chat menu");
  assert.equal(chat.document.activeElement, elements["sidebar-close"]);

  const shiftTab = chat.dispatchDocumentEvent("keydown", { key: "Tab", shiftKey: true });
  assert.equal(shiftTab.defaultPrevented, true);
  assert.equal(chat.document.activeElement, elements["session-filter"]);
  const tabWrap = chat.dispatchDocumentEvent("keydown", { key: "Tab" });
  assert.equal(tabWrap.defaultPrevented, true);
  assert.equal(chat.document.activeElement, elements["sidebar-close"]);
  elements["new-chat"].focus();
  const middleTab = chat.dispatchDocumentEvent("keydown", { key: "Tab" });
  assert.equal(middleTab.defaultPrevented, false);

  const prevented = chat.dispatchDocumentEvent("keydown", { key: "Escape", defaultPrevented: true });
  assert.equal(prevented.defaultPrevented, true);
  assert.equal(elements.sidebar.dataset.open, "true", "prevented Escape leaves the drawer open");

  elements["extension-ui-dialog"].open = true;
  chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(elements.sidebar.dataset.open, "true", "extension dialog Escape does not close the drawer");
  elements["extension-ui-dialog"].open = false;

  const escape = chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(elements.sidebar.inert, true);
  assert.equal(elements.sidebar.getAttribute("aria-hidden"), "true");
  assert.equal(elements["chat-panel"].inert, false);
  assert.equal(elements["chat-panel"].hasAttribute("inert"), false);
  assert.equal(elements["sidebar-backdrop"].hidden, true);
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-expanded"), "false");
  assert.equal(elements["sidebar-toggle"].title, "Open chat menu");
  assert.equal(chat.document.activeElement, elements["sidebar-toggle"]);

  elements["sidebar-toggle"].click();
  elements["sidebar-backdrop"].click();
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(chat.document.activeElement, elements["sidebar-toggle"]);

  elements["sidebar-toggle"].click();
  elements["sidebar-close"].click();
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(chat.document.activeElement, elements["sidebar-toggle"]);
});

test("mobile drawer falls back to sidebar toggle when active element cannot restore focus", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    mobile: true,
    matchMedia: true,
  });
  const { elements, document } = chat;

  document.body.focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  assert.equal(document.activeElement, elements["sidebar-close"]);
  chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(document.activeElement, elements["sidebar-toggle"], "body active element restores to toggle");

  document.documentElement.focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  elements["sidebar-close"].click();
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(document.activeElement, elements["sidebar-toggle"], "documentElement active element restores to toggle");

  const detached = document.createElement("button");
  detached.isConnected = false;
  detached.focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  elements["sidebar-backdrop"].click();
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(document.activeElement, elements["sidebar-toggle"], "detached active element restores to toggle");
});

test("mobile chat selection closes the drawer and restores toggle focus while new chat keeps prompt focus", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    mobile: true,
    matchMedia: true,
    fetch: async (path, init) => {
      if (path === "/api/sessions" && init.method === "POST") {
        return jsonResponse({ session: { id: "chat-new", title: "New chat", busy: false } });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: { id: "chat-new", title: "New chat", busy: false }, messages: [] });
      }
      return undefined;
    },
  });
  const { elements } = chat;
  elements["sidebar-toggle"].focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  elements["session-list"].querySelector(".session-item").click();
  await flush();
  assert.equal(elements["chat-title"].textContent, "Chat A");
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(elements.sidebar.inert, true);
  assert.equal(elements["chat-panel"].inert, false);
  assert.equal(elements["sidebar-backdrop"].hidden, true);
  assert.equal(chat.document.activeElement, elements["sidebar-toggle"]);

  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  elements["new-chat"].click();
  await flush(20);
  assert.equal(elements["chat-title"].textContent, "New chat");
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(elements.sidebar.inert, true);
  assert.equal(chat.document.activeElement, elements["prompt-input"], "new chat prompt focus wins");
});

test("desktop keeps the sidebar in flow and viewport changes sync the drawer", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    mobile: false,
    matchMedia: true,
  });
  const { elements } = chat;
  assert.equal(elements.sidebar.inert, false);
  assert.equal(elements.sidebar.hasAttribute("inert"), false);
  assert.equal(elements.sidebar.hasAttribute("aria-hidden"), false);
  assert.equal(elements["sidebar-backdrop"].hidden, true);
  assert.equal(elements["chat-panel"].inert, false);
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-expanded"), "false");

  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, undefined, "desktop toggle is a no-op");
  assert.equal(elements["sidebar-backdrop"].hidden, true);
  assert.equal(elements["chat-panel"].inert, false);

  chat.setMediaMatches(true);
  assert.equal(elements.sidebar.inert, true);
  assert.equal(elements.sidebar.getAttribute("aria-hidden"), "true");
  assert.equal(elements["chat-panel"].inert, false);
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  assert.equal(elements["chat-panel"].inert, true);

  chat.setMediaMatches(false);
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(elements.sidebar.inert, false);
  assert.equal(elements.sidebar.hasAttribute("aria-hidden"), false);
  assert.equal(elements["sidebar-backdrop"].hidden, true);
  assert.equal(elements["chat-panel"].inert, false);
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-expanded"), "false");
  assert.equal(chat.document.activeElement, elements["prompt-input"], "drawer resize returns focus to a visible control");

  chat.setMediaMatches(true);
  elements["sidebar-toggle"].focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  chat.document.activeElement = document.body;
  chat.setMediaMatches(false);
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(chat.document.activeElement, elements["prompt-input"], "blurred drawer focus returns to a visible control");

  for (const focusTarget of [elements["session-filter"], elements["new-chat"]]) {
    focusTarget.focus();
    chat.setMediaMatches(true);
    assert.equal(elements.sidebar.inert, true);
    assert.equal(elements.sidebar.getAttribute("aria-hidden"), "true");
    assert.equal(chat.document.activeElement, elements["sidebar-toggle"], "desktop-to-mobile resize moves sidebar focus to toggle");
    chat.setMediaMatches(false);
    assert.equal(elements.sidebar.inert, false);
    elements["prompt-input"].focus();
  }

  elements["prompt-input"].focus();
  chat.setMediaMatches(true);
  assert.equal(chat.document.activeElement, elements["prompt-input"], "desktop-to-mobile resize keeps focus outside the sidebar");
});

test("mobile detection falls back to innerWidth resize events and localizes drawer labels", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [],
    locale: "es",
    innerWidth: 390,
  });
  const { elements } = chat;
  assert.equal(elements.sidebar.inert, true);
  assert.equal(elements["sidebar-toggle"].title, "Abrir menú de conversaciones");
  elements["sidebar-toggle"].focus();
  elements["sidebar-toggle"].click();
  assert.equal(elements.sidebar.dataset.open, "true");
  assert.equal(elements["sidebar-toggle"].getAttribute("aria-label"), "Cerrar menú de conversaciones");

  chat.setInnerWidth(1280);
  chat.dispatchWindowEvent("resize");
  assert.equal(elements.sidebar.dataset.open, undefined);
  assert.equal(elements.sidebar.inert, false);
  assert.equal(elements.sidebar.hasAttribute("aria-hidden"), false);
  assert.equal(elements["chat-panel"].inert, false);
  assert.equal(elements["sidebar-toggle"].title, "Abrir menú de conversaciones");
  assert.equal(chat.document.activeElement, elements["prompt-input"], "innerWidth resize returns focus to a visible control");

  chat.setInnerWidth(767);
  chat.dispatchWindowEvent("resize");
  assert.equal(elements.sidebar.inert, true);
  assert.equal(elements.sidebar.getAttribute("aria-hidden"), "true");
  chat.setInnerWidth(768);
  chat.dispatchWindowEvent("resize");
  assert.equal(elements.sidebar.inert, false);
});

test("live message events filter tool roles and assistant placeholder-only text while legacy snapshots keep tool bubbles", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [
            { id: "legacy-u", role: "user", text: "legacy hello" },
            { id: "legacy-tool", role: "tool", text: "legacy tool output" },
          ],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-tool").length, 1);
  assert.ok(chat.elements.messages.textContent.includes("legacy tool output"));

  const [events] = chat.eventSources;
  events.emit({ type: "message", chatId: "chat-a", message: { id: "t", role: "tool", text: "live tool raw" } });
  events.emit({ type: "message", chatId: "chat-a", message: { id: "p1", role: "assistant", text: "[tool: read]" } });
  events.emit({ type: "message", chatId: "chat-a", message: { id: "p2", role: "assistant", text: "[tool: read]\n[tool: bash]" } });
  events.emit({ type: "message", chatId: "chat-a", message: { id: "blank", role: "user", text: "   " } });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-tool").length, 1, "live tool-role messages are ignored");
  assert.ok(!chat.elements.messages.textContent.includes("live tool raw"));
  assert.ok(!chat.elements.messages.textContent.includes("[tool: bash]"));

  events.emit({ type: "message", chatId: "chat-a", message: { id: "u", role: "user", text: "live user" } });
  events.emit({ type: "message", chatId: "chat-a", message: { id: "a1", role: "assistant", text: "working\n[tool: read]" } });
  events.emit({ type: "message", chatId: "chat-a", message: { id: "a2", role: "assistant", text: "final answer" } });
  await flush();
  const texts = chat.elements.messages.querySelectorAll(".message").map((element) => element.querySelector(".message-text").textContent);
  assert.ok(texts.includes("live user"));
  assert.ok(texts.some((text) => text.includes("working") && text.includes("[tool: read]")));
  assert.ok(texts.includes("final answer"));
});

test("tool card arguments are preserved across empty live updates and resync without duplicate cards", { timeout: 20_000 }, async (t) => {
  const makeSnapshot = (status, output, args) => ({
    summary: { id: "chat-a", title: "Chat A", busy: true },
    history: {
      entries: [
        { type: "message", id: "u1:0", role: "user", text: "run" },
        {
          type: "tool",
          id: "a1:1",
          toolCallId: "call-live",
          name: "read",
          args,
          output,
          status,
        },
      ],
      nextCursor: null,
    },
    notices: [],
  });
  let snapshot = makeSnapshot("running", "", "{\"path\":\"README.md\"}");
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: true }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const [events] = chat.eventSources;
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-live",
    name: "read",
    status: "done",
    args: "",
    output: "file body",
    durationMs: 500,
  });
  await flush();
  let cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].querySelector(".tool-args").textContent, "{\n  \"path\": \"README.md\"\n}");
  assert.equal(cards[0].dataset.status, "done");
  assert.equal(cards[0].querySelector(".tool-status").textContent, "Done · 0.5s");
  assert.equal(cards[0].querySelector(".tool-output").querySelector("pre").textContent, "file body");

  snapshot = makeSnapshot("done", "file body", "{\"path\":\"README.md\"}");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 1, "resync re-renders one card per tool call id");
  assert.equal(cards[0].querySelector(".tool-args").textContent, "{\n  \"path\": \"README.md\"\n}");

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-live",
    name: "read",
    status: "error",
    args: "{\"path\":\"NEXT.md\"}",
    output: "denied",
  });
  await flush();
  cards = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(cards.length, 1, "later live updates mutate instead of duplicating");
  assert.equal(cards[0].dataset.status, "error");
  assert.equal(cards[0].querySelector(".tool-args").textContent, "{\n  \"path\": \"NEXT.md\"\n}");
  assert.equal(cards[0].querySelector(".tool-output").querySelector("pre").textContent, "denied");
});

test("mobile Enter inserts a newline without submitting, grows the textarea, and the send button still submits", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let promptBody;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    mobile: true,
    matchMedia: true,
    innerWidth: 390,
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        return jsonResponse({ commands: SLASH_COMMANDS });
      }
      if (path === "/api/sessions/chat-a/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  const promptRequests = () => chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.focus();
  input.value = "line one";
  const enter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, false, "mobile Enter leaves the default newline behavior");
  await flush();
  assert.equal(promptRequests(), 0);

  input.value = "line one\nline two";
  input.scrollHeight = 120;
  input.dispatchEvent("input");
  assert.equal(input.style.height, "120px", "the existing auto-grow handler runs after the newline input event");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(menu.hidden, false);
  const slashEnter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(slashEnter.defaultPrevented, true, "mobile slash-menu Enter still selects a command");
  assert.equal(input.value, "/pi-kit ");
  assert.equal(menu.hidden, true);
  assert.equal(promptRequests(), 0, "mobile slash-menu Enter must not submit");

  input.value = "send this";
  assert.equal(chat.elements["send-prompt"].hidden, false);
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptRequests(), 1);
  assert.equal(promptBody.text, "send this");
});

test("desktop Enter submits while Shift+Enter and IME composition do not", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const bodies = [];
  const fetchChat = async (path, init) => {
    if (path === "/api/sessions/chat-a?limit=30") {
      return jsonResponse({ summary: sessions[0], messages: [] });
    }
    if (path === "/api/sessions/chat-a/prompt") {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ accepted: true });
    }
    return undefined;
  };
  const chat = await mountChat(t, { sessions, locale: "en", fetch: fetchChat });
  const input = chat.elements["prompt-input"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "desktop draft";
  const shiftEnter = input.dispatchEvent("keydown", { key: "Enter", shiftKey: true });
  assert.equal(shiftEnter.defaultPrevented, false);
  const composingEnter = input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(composingEnter.defaultPrevented, false);
  const imeKeyCode = input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(imeKeyCode.defaultPrevented, false);
  await flush();
  assert.equal(bodies.length, 0);

  const enter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, true);
  await flush();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].text, "desktop draft");
});

test("IME composition takes precedence over open slash-menu handling while closed-menu composition is ignored", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") {
        return jsonResponse({ commands: SLASH_COMMANDS });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  const optionElements = () => menu.querySelectorAll(".slash-item");
  const promptRequests = () => chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(menu.hidden, false);
  const initialOptions = optionElements();
  assert.equal(initialOptions.length, 14);
  assert.equal(initialOptions[0].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 0, "IME initial palette");
  const initialActiveId = input.getAttribute("aria-activedescendant");

  for (const [label, event] of [
    ["composing ArrowDown", { key: "ArrowDown", isComposing: true }],
    ["keyCode 229 ArrowUp", { key: "ArrowUp", keyCode: 229 }],
    ["composing Escape", { key: "Escape", isComposing: true }],
    ["keyCode 229 Tab", { key: "Tab", keyCode: 229 }],
    ["composing Enter", { key: "Enter", isComposing: true }],
    ["keyCode 229 Enter", { key: "Enter", keyCode: 229 }],
  ]) {
    const result = input.dispatchEvent("keydown", event);
    assert.equal(result.defaultPrevented, false, `${label} is left to the IME`);
    assert.equal(input.value, "/", `${label} does not insert a command`);
    assert.equal(menu.hidden, false, `${label} does not hide the menu`);
    assert.equal(menu.children.length, 14, `${label} keeps the menu open`);
    assert.equal(optionElements()[0].getAttribute("aria-selected"), "true", `${label} does not move selection`);
    assert.equal(input.getAttribute("aria-activedescendant"), initialActiveId, `${label} keeps the active descendant`);
  }
  assert.equal(promptRequests(), 0, "composing slash-menu keys must not submit");

  const arrow = input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(arrow.defaultPrevented, true, "non-composing ArrowDown still navigates the menu");
  assert.equal(optionElements()[1].getAttribute("aria-selected"), "true");
  assertSlashMenuOpenAria(input, menu, 1, "non-composing ArrowDown");
  const plainEscape = input.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(plainEscape.defaultPrevented, true, "non-composing Escape still hides the menu");
  assertSlashMenuClosedAria(input, menu, "non-composing Escape");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(menu.hidden, false);
  assertSlashMenuOpenAria(input, menu, 0, "reopened after Escape");
  const enter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, true, "non-composing Enter still selects an open slash option");
  assert.equal(input.value, "/pi-kit ");
  assertSlashMenuClosedAria(input, menu, "non-composing Enter choose");
  assert.equal(promptRequests(), 0, "open slash-menu selection must not submit");

  input.value = "composition draft";
  const closedComposing = input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(closedComposing.defaultPrevented, false, "closed-menu composing Enter is ignored");
  const closedKeyCode = input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(closedKeyCode.defaultPrevented, false, "closed-menu keyCode 229 Enter is ignored");
  const closedEnter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(closedEnter.defaultPrevented, true, "closed-menu plain Enter submits");
  await flush();
  assert.equal(promptRequests(), 1);
});

test("coarse pointer forces mobile newline Enter behavior on wide viewports", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    matchMedia: true,
    mobile: false,
    innerWidth: 1280,
    pointerCoarse: true,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const enter = chat.elements["prompt-input"].dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, false);
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length, 0);
});

test("mobile Enter falls back to innerWidth and maxTouchPoints when matchMedia is unavailable", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    innerWidth: 390,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const enter = chat.elements["prompt-input"].dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, false);
});

test("mobile Enter uses maxTouchPoints only when width is unknown", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    maxTouchPoints: 5,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const enter = chat.elements["prompt-input"].dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, false);
});
test("optimistic send renders, clears, locks double submit, and reconciles in place before the prompt response settles", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        await promptGate;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  const menu = chat.elements["slash-menu"];
  const composerError = chat.elements["composer-error"];
  menu.hidden = false;
  composerError.hidden = false;
  composerError.textContent = "old error";
  input.value = "Optimistic hello";
  input.style.height = "44px";
  chat.elements["prompt-form"].requestSubmit();

  assert.equal(promptCalls, 1, "prompt POST starts immediately");
  assert.equal(input.value, "");
  assert.equal(input.style.height, "auto");
  assert.equal(menu.hidden, true);
  assert.equal(composerError.hidden, true);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  assert.equal(chat.elements["send-prompt"].hidden, true);
  assert.equal(chat.elements["cancel-run"].hidden, false);
  const optimistic = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(optimistic.length, 1);
  const optimisticNode = optimistic[0];
  assert.equal(optimisticNode.dataset.pending, "true");
  assert.equal(optimisticNode.getAttribute("aria-busy"), "true");
  assert.equal(optimisticNode.querySelector(".message-text").textContent, "Optimistic hello");
  assert.equal(optimisticNode.querySelector(".message-pending-label").textContent, "Sending message…");

  chat.elements["prompt-form"].requestSubmit();
  input.dispatchEvent("keydown", { key: "Enter" });
  await flush();
  assert.equal(promptCalls, 1, "rapid duplicate submits are locked while pending");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);

  const [events] = chat.eventSources;
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "u-1", role: "user", text: "Optimistic  hello" },
  });
  await flush();
  const reconciled = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(reconciled.length, 1, "SSE reconciles without duplicating");
  assert.equal(reconciled[0], optimisticNode, "the existing optimistic node is reused in place");
  assert.equal(reconciled[0].dataset.messageId, "u-1");
  assert.equal(reconciled[0].dataset.pending, undefined);
  assert.equal(reconciled[0].getAttribute("aria-busy"), null);
  assert.equal(reconciled[0].classList.contains("message-pending"), false);
  assert.equal(reconciled[0].querySelector(".message-text").textContent, "Optimistic  hello");
  assert.equal(reconciled[0].querySelector(".message-pending-label"), null);

  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "u-1", role: "user", text: "Optimistic  hello" },
  });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1, "duplicate SSE user messages are deduped");

  releasePrompt();
  await flush();
  assert.equal(promptCalls, 1);
  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);

  input.value = "second message";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "the pending lock releases after settlement");
});

test("SSE user message arriving after an accepted prompt response reconciles the optimistic bubble", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        return jsonResponse({ accepted: true, disposition: "queued" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "Queued message";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  const pending = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].dataset.pending, "true");
  assert.equal(pending[0].dataset.messageId.startsWith("pending-user-"), true);

  const [events] = chat.eventSources;
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "u-queued", role: "user", text: "Queued message" },
  });
  await flush();
  const reconciled = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0], pending[0]);
  assert.equal(reconciled[0].dataset.messageId, "u-queued");
  assert.equal(reconciled[0].dataset.pending, undefined);
});

test("handled prompt disposition removes the optimistic bubble while keeping notices and extension UI", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate;
        return jsonResponse({ accepted: true, disposition: "handled" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "/pi-kit doctor";
  chat.elements["prompt-form"].requestSubmit();
  const [events] = chat.eventSources;
  const uiSource = chat.eventSources.find((source) => source.url === "/api/sessions/chat-a/ui-events");
  assert.ok(uiSource);
  uiSource.emit({
    type: "ui_request",
    chatId: "chat-a",
    request: { id: "handled-select", method: "select", title: "Keep me", options: ["Yes"] },
  });
  events.emit({
    type: "notice",
    chatId: "chat-a",
    message: "handled notice",
    level: "info",
    noticeId: "handled-notice-1",
  });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
  assert.equal(chat.elements["extension-ui-dialog"].open, true);
  assert.ok(chat.elements.messages.querySelector(".notice") !== null);

  releasePrompt();
  await flush(20);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, "handled removes the optimistic bubble");
  assert.ok(chat.elements.messages.textContent.includes("handled notice"), "notices remain");
  assert.equal(chat.elements["extension-ui-dialog"].open, true, "extension UI remains open");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
});

test("deterministic prompt failures roll back the optimistic bubble, restore untouched drafts, focus, and classify localized errors", { timeout: 30_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const failures = [
    { status: 409, code: "chat_busy", expected: "This chat already has an active run. Wait for it to finish or stop it.", resync: true },
    { status: 400, code: "empty_prompt", expected: "Write a message or attach a file." },
    { status: 400, code: "invalid_prompt", expected: "Could not send this message. Check the text and attachments and try again." },
    { status: 413, code: "prompt_too_long", expected: "Message exceeds 32,000 characters." },
    { status: 413, code: "too_many_attachments", expected: "At most 10 attachments." },
    { status: 413, code: "attachment_too_large", expected: "An attachment exceeds 10 MiB." },
    { status: 413, code: "attachments_too_large", expected: "Attachments exceed 25 MiB total." },
    { status: 400, code: "invalid_attachment", expected: "One or more attachments are invalid." },
    { status: 404, code: "chat_not_found", expected: "Chat not found. It may have been deleted." },
  ];
  let promptCalls = 0;
  let failureIndex = 0;
  let snapshotCalls = 0;
  let sessionListCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "GET") {
        sessionListCalls += 1;
        return jsonResponse({ sessions });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { ...sessions[0], busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        const failure = failures[failureIndex];
        failureIndex += 1;
        return jsonResponse({ code: failure.code, message: "server detail" }, false, failure.status);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  const error = chat.elements["composer-error"];
  for (const [index, failure] of failures.entries()) {
    const draft = `failed draft ${index}`;
    input.value = draft;
    input.dispatchEvent("input");
    const promptBefore = promptCalls;
    const snapshotBefore = snapshotCalls;
    const listBefore = sessionListCalls;
    const focusBefore = input.focusCount;
    chat.elements["prompt-form"].requestSubmit();
    await flush(20);
    assert.equal(promptCalls, promptBefore + 1, `${failure.code}: one attempt, no automatic retry`);
    assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, `${failure.code}: optimistic bubble rolled back`);
    assert.equal(input.value, draft, `${failure.code}: untouched draft restored`);
    assert.equal(error.hidden, false, `${failure.code}: error shown`);
    assert.equal(error.getAttribute("role"), "alert");
    assert.equal(error.textContent, failure.expected, `${failure.code}: localized classification`);
    assert.ok(input.focusCount > focusBefore, `${failure.code}: prompt focused`);
    assert.equal(chat.elements["chat-status"].dataset.busy, "false", `${failure.code}: busy clears after deterministic rejection`);
    if (failure.resync === true) {
      assert.ok(sessionListCalls > listBefore, "chat_busy refreshes the session list");
      assert.ok(snapshotCalls > snapshotBefore, "chat_busy refreshes the chat snapshot");
    }
  }
});

test("deterministic failure restores attached files only when the composer is untouched", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  const file = new File(["restore me"], "restore.txt", { type: "text/plain" });
  chat.elements["file-input"].files = [file];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  input.value = "restore draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(input.value, "");
  assert.equal(chat.elements.attachments.children.length, 0);
  releasePrompt();
  await flush(20);
  assert.equal(input.value, "restore draft");
  assert.equal(chat.elements.attachments.children.length, 1);
  assert.ok(chat.elements.attachments.textContent.includes("restore.txt"));
  assert.equal(chat.elements["composer-error"].hidden, false);
});

test("deterministic failure does not overwrite a composer edited while the send was pending", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "original draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  input.value = "new typing";
  input.dispatchEvent("input");
  releasePrompt();
  await flush(20);
  assert.equal(input.value, "new typing", "edited composer draft is not overwritten");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
});

test("uncertain network failure preserves and marks the pending bubble until snapshot reconciliation without retrying", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releaseSnapshot;
  const snapshotGate = new Promise((resolvePromise) => { releaseSnapshot = resolvePromise; });
  let promptCalls = 0;
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) return jsonResponse({ summary: sessions[0], messages: [] });
        await snapshotGate;
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "uncertain draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 1, "uncertain failures are never retried automatically");
  assert.equal(snapshotCalls, 2, "basic snapshot refresh starts");
  const pending = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(pending.length, 1, "optimistic bubble stays pending");
  assert.equal(pending[0].dataset.pending, "true");
  assert.equal(pending[0].dataset.uncertain, "true");
  assert.equal(input.value, "uncertain draft", "draft is restored while reconciliation is pending");
  assert.equal(chat.elements["composer-error"].textContent, "Could not reach the server. The message may still be delivered; check the conversation before retrying.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "true", "busy is not blindly cleared while unresolved");

  releaseSnapshot();
  await flush(20);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, "snapshot proves the message was not delivered and removes the ghost");
  assert.equal(input.value, "uncertain draft", "draft remains available");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(promptCalls, 1);
});

test("prompt timeout aborts safely, restores the draft, and reconciles a delivered snapshot message", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releaseSnapshot;
  const snapshotGate = new Promise((resolvePromise) => { releaseSnapshot = resolvePromise; });
  let promptCalls = 0;
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { ...sessions[0], busy: false }, messages: [] });
        }
        await snapshotGate;
        return jsonResponse({
          summary: { ...sessions[0], busy: false },
          messages: [{ id: "u-timeout", role: "user", text: "timeout draft\n\nAttached file: /uploads/note.txt" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        return await new Promise(() => {});
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_TIMEOUT_MS__ = 25;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "timeout draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await delay(60);
  await flush(20);
  assert.equal(promptCalls, 1);
  const pending = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].dataset.uncertain, "true");
  assert.equal(input.value, "timeout draft");
  assert.equal(chat.elements["composer-error"].textContent, "Sending timed out. The message may still be delivered; check the conversation before retrying.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");

  releaseSnapshot();
  await flush(20);
  const reconciled = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].dataset.messageId, "u-timeout");
  assert.equal(reconciled[0].dataset.uncertain, undefined);
  assert.equal(reconciled[0].querySelector(".message-text").textContent, "timeout draft\n\nAttached file: /uploads/note.txt");
  assert.equal(input.value, "", "draft clears once the snapshot confirms delivery");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(promptCalls, 1);
});

test("non-JSON responses never surface raw SyntaxError and are classified per outcome", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let mode = 502;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        return {
          ok: false,
          status: mode,
          text: async () => "<html>gateway failure</html>",
          json: async () => { throw new SyntaxError("Unexpected token <"); },
        };
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "uncertain non-json";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 1);
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "The send status is uncertain. Check the conversation before retrying.");
  assert.equal(chat.elements["composer-error"].textContent.includes("SyntaxError"), false);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(input.value, "uncertain non-json");

  mode = 400;
  input.value = "deterministic non-json";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 2);
  assert.equal(chat.elements["composer-error"].textContent, "Could not send this message. Check the text and attachments and try again.");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(input.value, "deterministic non-json");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("new-chat creation is single-flight across submit, new-chat, and slash-command session creation", { timeout: 20_000 }, async (t) => {
  let releaseCreate;
  const createGate = new Promise((resolvePromise) => { releaseCreate = resolvePromise; });
  let createCalls = 0;
  const promptBodies = [];
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "POST") {
        createCalls += 1;
        await createGate;
        return jsonResponse({ session: { id: "chat-new", title: "New chat", busy: false } });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: [] });
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: { id: "chat-new", title: "New chat", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "landing prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  assert.equal(createCalls, 1);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1, "optimistic bubble renders on landing before create resolves");
  assert.equal(chat.elements.messages.querySelector(".message-text").textContent, "landing prompt");
  assert.equal(input.value, "");

  chat.elements["new-chat"].click();
  chat.elements["new-chat"].click();
  input.value = "/";
  input.dispatchEvent("input");
  assert.equal(createCalls, 1, "all chat creation callers share one POST");

  releaseCreate();
  await flush(30);
  assert.equal(createCalls, 1);
  assert.equal(promptBodies.length, 1);
  assert.equal(promptBodies[0].text, "landing prompt");
  assert.ok(chat.locationStub.href.includes("chat=chat-new"));
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1, "the optimistic bubble is restored on the created chat");
  assert.equal(users[0].querySelector(".message-text").textContent, "landing prompt");
  assert.equal(input.value, "/", "new typing after submit is preserved");
});

test("late failure from a pending chat never mutates another selected chat", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  let releaseA;
  const aGate = new Promise((resolvePromise) => { releaseA = resolvePromise; });
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: sessions[1],
          messages: [{ id: "b-1", role: "assistant", text: "from B" }],
        });
      }
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        await aGate;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      return undefined;
    },
  });
  const buttons = chat.elements["session-list"].querySelectorAll(".session-item");
  buttons[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "A draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  buttons[1].click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  input.value = "B typing";
  input.dispatchEvent("input");
  releaseA();
  await flush(20);
  assert.equal(promptCalls, 1);
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.ok(chat.elements.messages.textContent.includes("from B"));
  assert.ok(!chat.elements.messages.textContent.includes("A draft"));
  assert.equal(input.value, "B typing");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("late handled response from another chat does not clear the selected chat busy state", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: true },
  ];
  let releaseA;
  const aGate = new Promise((resolvePromise) => { releaseA = resolvePromise; });
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: sessions[1], messages: [] });
      }
      if (path === "/api/sessions/chat-a/prompt") {
        await aGate;
        return jsonResponse({ accepted: true, disposition: "handled" });
      }
      return undefined;
    },
  });
  const buttons = chat.elements["session-list"].querySelectorAll(".session-item");
  buttons[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "A prompt";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  buttons[1].click();
  await flush();
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  releaseA();
  await flush(20);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true", "B busy state is untouched");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(chat.elements["composer-error"].hidden, true);
});

test("cancel guards in-flight and repeated requests and waits for SSE busy state", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  let releaseCancel;
  const cancelGate = new Promise((resolvePromise) => { releaseCancel = resolvePromise; });
  let cancelCalls = 0;
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) return jsonResponse({ summary: sessions[0], messages: [] });
        return jsonResponse({
          summary: { ...sessions[0], busy: false },
          messages: [{ id: "u-cancel", role: "user", text: "cancel me" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      if (path === "/api/sessions/chat-a/cancel") {
        cancelCalls += 1;
        await cancelGate;
        return jsonResponse({ cancelled: true });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "cancel me";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  const cancelButton = chat.elements["cancel-run"];
  cancelButton.click();
  cancelButton.click();
  assert.equal(cancelCalls, 1, "repeated cancel clicks are guarded");
  assert.equal(cancelButton.disabled, true);
  assert.equal(cancelButton.getAttribute("aria-busy"), "true");
  releaseCancel();
  await flush(20);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true", "cancel response does not blindly clear busy");
  assert.equal(chat.elements["cancel-run"].hidden, false);
  releasePrompt();
  await flush(20);

  const [events] = chat.eventSources;
  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush(30);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(cancelButton.disabled, false);
  assert.equal(cancelButton.getAttribute("aria-busy"), null);
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1);
  assert.equal(users[0].dataset.messageId, "u-cancel");
  assert.equal(users[0].dataset.pending, undefined);
});

test("openEventStream ignores malformed JSON and malformed event payloads without throwing", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const [events] = chat.eventSources;
  assert.equal(typeof events.onmessage, "function");
  assert.doesNotThrow(() => {
    events.onmessage({ data: "{not valid json" });
    events.onmessage({ data: "null" });
    events.onmessage({ data: JSON.stringify({ type: "message", chatId: "chat-a" }) });
    events.onmessage({ data: JSON.stringify({ type: "message", chatId: "chat-a", message: null }) });
    events.onmessage({ data: JSON.stringify({ type: "status", chatId: "chat-a", busy: "yes" }) });
    events.onmessage({ data: JSON.stringify({ type: "tool", chatId: "chat-a" }) });
  });
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "after-malformed", role: "user", text: "valid event still works" },
  });
  await flush();
  assert.ok(chat.elements.messages.textContent.includes("valid event still works"));
});

test("attachment prompt reconciliation updates the optimistic bubble with canonical attachment lines in place", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  let promptBody;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptBody = JSON.parse(init.body);
        await promptGate;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  const file = new File(["attachment"], "notes.txt", { type: "text/plain" });
  chat.elements["file-input"].files = [file];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  input.value = "See attachment";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  assert.equal(chat.elements.attachments.children.length, 0);
  const optimistic = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(optimistic.length, 1);
  assert.equal(optimistic[0].querySelector(".message-text").textContent, "See attachment");
  assert.equal(promptBody.attachments.length, 1);
  assert.equal(promptBody.attachments[0].name, "notes.txt");

  const [events] = chat.eventSources;
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: {
      id: "u-attachment",
      role: "user",
      text: "See attachment\n\nAttached file: /home/user/uploads/chat-a/1-notes.txt",
    },
  });
  await flush();
  const reconciled = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(reconciled.length, 1, "canonical attachment message reuses the optimistic node");
  assert.equal(reconciled[0], optimistic[0]);
  assert.equal(reconciled[0].dataset.messageId, "u-attachment");
  assert.equal(reconciled[0].dataset.pending, undefined);
  assert.equal(
    reconciled[0].querySelector(".message-text").textContent,
    "See attachment\n\nAttached file: /home/user/uploads/chat-a/1-notes.txt",
  );
  releasePrompt();
  await flush();
});

test("uncertain prompt confirmed by a live SSE user message clears the restored draft and uncertainty error", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let releaseSnapshot;
  const snapshotGate = new Promise((resolvePromise) => { releaseSnapshot = resolvePromise; });
  let promptCalls = 0;
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) return jsonResponse({ summary: sessions[0], messages: [] });
        await snapshotGate;
        return jsonResponse({
          summary: sessions[0],
          messages: [{ id: "u-confirm", role: "user", text: "uncertain then live" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "uncertain then live";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 1);
  assert.equal(snapshotCalls, 2, "snapshot reconciliation is in flight");
  assert.equal(input.value, "uncertain then live");
  assert.equal(chat.elements["composer-error"].hidden, false);

  const [events] = chat.eventSources;
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "live-confirm", role: "user", text: "uncertain then live" },
  });
  await flush();
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1);
  assert.equal(users[0].dataset.messageId, "live-confirm");
  assert.equal(users[0].dataset.uncertain, undefined);
  assert.equal(input.value, "", "confirmed live delivery clears the restored draft");
  assert.equal(chat.elements["composer-error"].hidden, true, "confirmed live delivery clears the uncertainty error");

  releaseSnapshot();
  await flush(20);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("snapshot reconciliation ignores older identical or prefix user messages already rendered before the send", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let promptCalls = 0;
  const snapshot = {
    summary: sessions[0],
    messages: [
      { id: "old-exact", role: "user", text: "same text" },
      { id: "old-prefix", role: "user", text: "prefix message with details" },
    ],
  };
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "same text";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 1);
  let users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 2, "older identical message does not duplicate the optimistic bubble");
  assert.equal(users[0].dataset.messageId, "old-exact");
  assert.equal(users[1].dataset.messageId, "old-prefix");
  assert.equal(input.value, "same text", "older identical message does not confirm the uncertain send");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  input.value = "prefix message";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 2);
  users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 2, "older prefix message does not duplicate the optimistic bubble");
  assert.equal(users[0].dataset.messageId, "old-exact");
  assert.equal(users[1].dataset.messageId, "old-prefix");
  assert.equal(input.value, "prefix message", "older prefix message does not confirm the uncertain send");
  assert.equal(chat.elements["composer-error"].hidden, false);
});

test("snapshot reconciliation ignores older attachment-only messages already rendered before the send", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let promptCalls = 0;
  const snapshot = {
    summary: sessions[0],
    messages: [{ id: "old-file", role: "user", text: "older attachment-only message" }],
  };
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const file = new File(["attachment"], "note.txt", { type: "text/plain" });
  chat.elements["file-input"].files = [file];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  chat.elements["prompt-form"].requestSubmit();
  await flush(20);
  assert.equal(promptCalls, 1);
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1, "older attachment-only message does not duplicate the optimistic bubble");
  assert.equal(users[0].dataset.messageId, "old-file");
  assert.equal(users[0].querySelector(".message-text").textContent, "older attachment-only message");
  assert.equal(chat.elements.attachments.children.length, 1, "attachment draft is restored");
  assert.equal(chat.elements.attachments.children[0].querySelector(".attachment-name").textContent, "note.txt");
  assert.equal(chat.elements["composer-error"].hidden, false);
});

test("uncertain new-chat creation failure releases the landing lock, restores the draft, and resyncs sessions", { timeout: 20_000 }, async (t) => {
  let createAttempts = 0;
  let sessionListCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "POST") {
        createAttempts += 1;
        if (createAttempts === 1) {
          return {
            ok: false,
            status: 500,
            text: async () => "<html>gateway failure</html>",
            json: async () => ({}),
          };
        }
        return jsonResponse({ session: { id: "chat-new", title: "New chat", busy: false } });
      }
      if (path === "/api/sessions") {
        sessionListCalls += 1;
        return jsonResponse({ sessions: [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: { id: "chat-new", title: "New chat", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        promptCalls += 1;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "retry landing";
  input.dispatchEvent("input");
  const sessionListsBefore = sessionListCalls;
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(createAttempts, 1);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, "failed create removes the optimistic bubble");
  assert.equal(input.value, "retry landing", "draft is restored");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "The send status is uncertain. Check the conversation before retrying.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false", "landing busy state is released");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.ok(sessionListCalls > sessionListsBefore, "session list is resynced after uncertain create failure");

  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(createAttempts, 2, "pending lock is released for a retry");
  assert.equal(promptCalls, 1, "retry sends the prompt once");
});

test("new-chat send re-arms busy after selection while the prompt is in flight and clears on uncertain failure", { timeout: 20_000 }, async (t) => {
  let releasePrompt;
  const promptGate = new Promise((resolvePromise) => { releasePrompt = resolvePromise; });
  let createCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "POST") {
        createCalls += 1;
        return jsonResponse({ session: { id: "chat-new", title: "New chat", busy: false } });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: [] });
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: { id: "chat-new", title: "New chat", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        promptCalls += 1;
        await promptGate;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "new chat prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(createCalls, 1);
  assert.equal(promptCalls, 1);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true", "busy stays armed while prompt POST is in flight");
  assert.equal(chat.elements["send-prompt"].hidden, true);
  assert.equal(chat.elements["cancel-run"].hidden, false);
  const pending = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].dataset.pending, "true");
  assert.equal(input.value, "");

  releasePrompt();
  await flush(30);
  assert.equal(promptCalls, 1);
  assert.equal(input.value, "new chat prompt", "draft is restored after uncertain failure");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "Could not reach the server. The message may still be delivered; check the conversation before retrying.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, "ghost is removed once the snapshot proves no delivery");
});

test("snapshot reconciliation does not duplicate a later live SSE user message with a different id", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: sessions[0], history: { entries: [], nextCursor: null }, notices: [] });
        }
        return jsonResponse({
          summary: sessions[0],
          history: {
            entries: [{ type: "message", id: "u-snap:0", role: "user", text: "uncertain live dedupe" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "uncertain live dedupe";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(promptCalls, 1);
  let users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1);
  assert.equal(users[0].dataset.messageId, "u-snap:0");
  assert.equal(users[0].dataset.uncertain, undefined);
  assert.equal(input.value, "");
  assert.equal(chat.elements["composer-error"].hidden, true);

  const [events] = chat.eventSources;
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "live-7", role: "user", text: "uncertain live dedupe" },
  });
  await flush();
  users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1, "live SSE echo of the snapshot-reconciled message reuses it instead of duplicating");
  assert.equal(users[0].dataset.messageId, "live-7");
  assert.equal(input.value, "");

  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "live-8", role: "user", text: "uncertain live dedupe" },
  });
  await flush();
  users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 2, "a later distinct identical user message is still rendered");
  assert.equal(users[1].dataset.messageId, "live-8");
});

test("SSE tool events ignore malformed optional output and duration fields", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const [events] = chat.eventSources;
  assert.doesNotThrow(() => {
    events.emit({
      type: "tool",
      chatId: "chat-a",
      toolCallId: "call-bad",
      name: "read",
      status: "done",
      args: "{}",
      output: { secret: "no" },
      durationMs: "slow",
    });
  });
  await flush();
  let card = chat.elements.messages.querySelector(".tool-card");
  assert.ok(card);
  assert.equal(card.querySelector(".tool-status").textContent, "Done");
  const outputSection = card.querySelector(".tool-output");
  assert.equal(outputSection.hidden, true, "non-string output is ignored instead of reaching the card");
  assert.equal(outputSection.querySelector("pre").textContent, "");
  assert.ok(!chat.elements.messages.textContent.includes("[object Object]"));

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-bad",
    name: "read",
    status: "done",
    args: "",
    output: "safe output",
    durationMs: 1500,
  });
  await flush();
  card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.querySelector(".tool-status").textContent, "Done · 1.5s");
  assert.equal(card.querySelector(".tool-output").hidden, false);
  assert.equal(card.querySelector(".tool-output").querySelector("pre").textContent, "safe output");
});
