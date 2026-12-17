import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

async function flush(times = 12) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
  }
}

function jsonResponse(body, ok = true, status = ok ? 200 : 400) {
  return { ok, status, json: async () => body };
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toLowerCase();
    this.children = [];
    this.listeners = new Map();
    this.attributes = {};
    this.className = "";
    this.hidden = false;
    this.childrenText = "";
  }

  get textContent() {
    return this.childrenText + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.childrenText = String(value);
    this.children = [];
  }

  get childElementCount() {
    return this.children.length;
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = [...nodes];
    this.childrenText = "";
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
}

function taskSummary(overrides = {}) {
  return {
    id: "task-1",
    title: "First task",
    project: "demo",
    kind: "local",
    source: "local",
    requiresPublish: false,
    issueNumber: null,
    issueUrl: null,
    phase: null,
    branch: null,
    prNumber: null,
    prUrl: null,
    status: "awaiting_approval",
    createdAt: "2026-12-16T20:00:00.000Z",
    updatedAt: "2026-12-16T20:00:00.000Z",
    error: null,
    ...overrides,
  };
}

async function mountTasks(t) {
  const list = new FakeElement("section");
  const connectionError = new FakeElement("p");
  connectionError.hidden = true;
  connectionError.setAttribute("role", "alert");
  const elements = new Map([
    ["tasks-list", list],
    ["connection-error", connectionError],
  ]);
  const document = {
    documentElement: { lang: "en" },
    querySelector(selector) {
      if (!selector.startsWith("#")) throw new Error(`Unsupported selector: ${selector}`);
      return elements.get(selector.slice(1)) ?? null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
  };

  const state = { tasks: [taskSummary()] };
  const fetchCalls = [];
  const fetchStub = async (path, init = {}) => {
    fetchCalls.push({ path, method: init.method ?? "GET" });
    if (path === "/api/tasks") return jsonResponse({ tasks: state.tasks });
    if (path === "/api/events") return jsonResponse({});
    return jsonResponse({ ok: true });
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
    window: globalThis.window,
    setInterval: globalThis.setInterval,
  };
  globalThis.document = document;
  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = fetchStub;
  globalThis.window = { alert() {}, prompt: () => null };
  globalThis.setInterval = () => 0;
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.EventSource = previous.EventSource;
    globalThis.fetch = previous.fetch;
    globalThis.window = previous.window;
    globalThis.setInterval = previous.setInterval;
  });

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  await jiti.import(resolve("web/scripts/tasks.ts"));
  await flush();
  return { state, list, connectionError, fetchCalls, eventSources };
}

test("tasks page shows a connection error and refreshes automatically on SSE reconnect", { timeout: 20_000 }, async (t) => {
  const view = await mountTasks(t);
  const [events] = view.eventSources;
  assert.ok(view.list.textContent.includes("First task"));
  assert.equal(view.fetchCalls.filter((call) => call.path === "/api/tasks").length, 1);

  events.emit({ type: "ready" });
  await flush();
  assert.equal(view.fetchCalls.filter((call) => call.path === "/api/tasks").length, 1);

  view.state.tasks = [
    taskSummary(),
    taskSummary({ id: "task-2", title: "Second task", status: "ready" }),
  ];
  events.fail();
  assert.equal(view.connectionError.hidden, false);
  assert.equal(view.connectionError.getAttribute("role"), "alert");
  assert.match(view.connectionError.textContent, /Connection to the Pi engine was lost/);

  events.emit({ type: "ready" });
  await flush();
  assert.equal(view.connectionError.hidden, true);
  assert.equal(view.fetchCalls.filter((call) => call.path === "/api/tasks").length, 2);
  assert.ok(view.list.textContent.includes("Second task"));
});
