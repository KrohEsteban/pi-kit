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
    this.text = "";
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

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(type, event = {}) {
    const prepared = { preventDefault() {}, ...event };
    for (const listener of this.listeners.get(type) ?? []) listener(prepared);
  }

  click() {
    this.dispatchEvent("click");
  }

  focus() {}

  requestSubmit() {
    this.dispatchEvent("submit");
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (matchesSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested !== null) return nested;
    }
    return null;
  }
}

const ELEMENT_TAGS = {
  "session-list": "nav",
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
};

async function mountChat(t, options = {}) {
  const elements = {};
  for (const [id, tag] of Object.entries(ELEMENT_TAGS)) {
    const element = new FakeElement(tag);
    element.setAttribute("id", id);
    elements[id] = element;
  }
  elements["cancel-run"].hidden = true;
  elements["composer-error"].hidden = true;
  elements["composer-error"].setAttribute("role", "alert");
  elements["composer-error"].classList.add("form-error");
  elements["connection-error"].hidden = true;
  elements["connection-error"].setAttribute("role", "alert");
  elements["connection-error"].classList.add("form-error");
  elements.attachments.hidden = true;
  elements["slash-menu"].hidden = true;

  const document = {
    documentElement: { lang: options.locale === "es" ? "es" : "en" },
    querySelector(selector) {
      if (!selector.startsWith("#")) throw new Error(`Unsupported document selector: ${selector}`);
      return elements[selector.slice(1)] ?? null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    createElementNS(_namespace, tag) {
      return new FakeElement(tag);
    },
  };

  const fetchCalls = [];
  const fetchStub = async (path, init = {}) => {
    fetchCalls.push({ path, method: init.method ?? "GET", body: init.body });
    if (options.fetch !== undefined) {
      const response = await options.fetch(path, init);
      if (response !== undefined) return response;
    }
    if (path === "/api/sessions") return jsonResponse({ sessions: options.sessions ?? [] });
    if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
    if (path.endsWith("/prompt")) return jsonResponse({ accepted: true });
    if (path.endsWith("/cancel")) return jsonResponse({ cancelled: true });
    const id = path.split("/").pop();
    return jsonResponse({ summary: { id, title: "Chat", busy: false }, messages: [] });
  };

  const eventSources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      eventSources.push(this);
    }

    emit(data) {
      if (this.onmessage !== null) this.onmessage({ data: JSON.stringify(data) });
    }

    fail() {
      if (this.onerror !== null) this.onerror({});
    }
  }

  const previous = {
    document: globalThis.document,
    EventSource: globalThis.EventSource,
    fetch: globalThis.fetch,
  };
  globalThis.document = document;
  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = fetchStub;
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.EventSource = previous.EventSource;
    globalThis.fetch = previous.fetch;
  });

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  await jiti.import(resolve("web/scripts/chat.ts"));
  await flush();
  return { elements, fetchCalls, eventSources };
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
      if (path === "/api/sessions/chat-a") {
        await firstGate;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: true },
          messages: [{ id: "m1", role: "assistant", text: "from A" }],
        });
      }
      if (path === "/api/sessions/chat-b") {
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

  const buttons = chat.elements["session-list"].children.filter((child) => child.tagName === "button");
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
      if (path === "/api/sessions/chat-a") {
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

  chat.elements["session-list"].children.find((child) => child.tagName === "button").click();
  await flush();
  const file = new File(["hello"], "note.txt", { type: "text/plain" });
  chat.elements["file-input"].files = [file];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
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
      if (path === "/api/sessions/chat-a") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  chat.elements["session-list"].children.find((child) => child.tagName === "button").click();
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
  const snapshotCallsBefore = chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a").length;
  events.fail();
  assert.equal(chat.elements["connection-error"].hidden, false);
  assert.equal(chat.elements["connection-error"].getAttribute("role"), "alert");
  assert.match(chat.elements["connection-error"].textContent, /Connection to the Pi engine was lost/);

  events.emit({ type: "ready" });
  await flush();
  const snapshotCallsAfter = chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a").length;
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
  assert.equal(chat.elements["connection-error"].hidden, false);
  assert.match(chat.elements["connection-error"].textContent, /Connection to the Pi engine was lost/);
  assert.equal(chat.elements["session-list"].children.length, 0);

  engineUp = true;
  events.emit({ type: "ready" });
  await flush();
  assert.equal(chat.elements["connection-error"].hidden, true);
  assert.ok(chat.elements["session-list"].textContent.includes("Chat A"));
});
