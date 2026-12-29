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

function matchesSelector(element, selector) {
  if (selector.startsWith("#")) return element.id === selector.slice(1);
  if (selector.startsWith(".")) return element.className.split(/\s+/).includes(selector.slice(1));
  if (/^[a-z0-9]+$/i.test(selector)) return element.tagName === selector.toLowerCase();
  throw new Error(`Unsupported selector: ${selector}`);
}

class FakeElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = tagName.toLowerCase();
    this._document = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.id = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.type = "";
    this.href = "";
    this.target = "";
    this.rel = "";
    this.dateTime = "";
    this.text = "";
  }

  get classList() {
    const element = this;
    return {
      add(name) {
        const names = new Set(element.className.split(/\s+/).filter(Boolean));
        names.add(name);
        element.className = [...names].join(" ");
      },
      remove(name) {
        const names = new Set(element.className.split(/\s+/).filter(Boolean));
        names.delete(name);
        element.className = [...names].join(" ");
      },
      contains(name) {
        return element.className.split(/\s+/).includes(name);
      },
    };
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
      if (node.parentNode !== null) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }

  prepend(...nodes) {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      if (node.parentNode !== null) node.remove();
      node.parentNode = this;
      this.children.unshift(node);
    }
  }

  insertBefore(node, reference) {
    if (node.parentNode !== null) node.remove();
    node.parentNode = this;
    if (reference === null || reference === undefined) {
      this.children.push(node);
      return node;
    }
    const index = this.children.indexOf(reference);
    if (index < 0) {
      this.children.push(node);
      return node;
    }
    this.children.splice(index, 0, node);
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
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
    if (this.disabled) return;
    this.dispatchEvent("click");
  }

  focus() {
    if (this._document !== null) this._document.activeElement = this;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector, out = []) {
    for (const child of this.children) {
      if (matchesSelector(child, selector)) out.push(child);
      child.querySelectorAll(selector, out);
    }
    return out;
  }
}

function record(id, createdAt, overrides = {}) {
  return {
    id,
    createdAt,
    level: overrides.level ?? "info",
    source: overrides.source ?? "chat",
    title: overrides.title ?? `Notification ${id}`,
    body: overrides.body ?? `Body ${id}`,
    ref: overrides.ref ?? null,
    readAt: overrides.readAt ?? null,
  };
}

function page(notifications, unreadCount, nextCursor = null) {
  return { notifications, unreadCount, nextCursor };
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

const ELEMENT_TAGS = {
  "notifications-list": "section",
  "level-filter": "select",
  "unread-filter": "input",
  "mark-all-read": "button",
  "refresh-notifications": "button",
  "load-more-notifications": "button",
  "notifications-status": "p",
  "notifications-error": "p",
  "notifications-unread-count": "p",
  "mark-all-scope": "p",
};

async function mountNotifications(t, options = {}) {
  const elements = {};
  for (const [id, tag] of Object.entries(ELEMENT_TAGS)) {
    const element = new FakeElement(tag);
    element.setAttribute("id", id);
    elements[id] = element;
  }
  elements["unread-filter"].type = "checkbox";
  elements["load-more-notifications"].type = "button";
  elements["load-more-notifications"].hidden = true;
  elements["load-more-notifications"].setAttribute("aria-busy", "false");
  elements["notifications-error"].hidden = true;
  elements["mark-all-read"].type = "button";
  elements["refresh-notifications"].type = "button";

  const documentListeners = new Map();
  const document = {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    activeElement: null,
    visibilityState: "visible",
    addEventListener(type, listener) {
      const list = documentListeners.get(type) ?? [];
      list.push(listener);
      documentListeners.set(type, list);
    },
    dispatchEvent(type, event = {}) {
      const prepared = { defaultPrevented: false, preventDefault() {}, ...event };
      for (const listener of documentListeners.get(type) ?? []) listener(prepared);
      return prepared;
    },
    querySelector(selector) {
      if (!selector.startsWith("#")) throw new Error(`Unsupported document selector: ${selector}`);
      return elements[selector.slice(1)] ?? null;
    },
    createElement(tag) {
      return new FakeElement(tag, document);
    },
  };
  document.documentElement._document = document;
  document.body._document = document;
  document.documentElement.lang = options.locale === "es" ? "es" : "en";
  for (const element of Object.values(elements)) element._document = document;

  const windowListeners = new Map();
  const windowStub = {
    addEventListener(type, listener) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
  };

  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (callback, delay = 0) => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { callback, at: now + Number(delay) });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const advance = async (ms) => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (next === null || timer.at < next.timer.at)) next = { id, timer };
      }
      if (next === null) break;
      timers.delete(next.id);
      now = next.timer.at;
      next.timer.callback();
      await flush();
    }
    now = target;
    await flush();
  };

  const fetchCalls = [];
  const fetchStub = async (path, init = {}) => {
    const method = init.method ?? "GET";
    fetchCalls.push({ path, method });
    if (options.fetch !== undefined) {
      const response = await options.fetch(path, init, fetchCalls);
      if (response !== undefined) return response;
    }
    return jsonResponse(page([], 0, null));
  };

  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  globalThis.document = document;
  globalThis.window = windowStub;
  globalThis.fetch = fetchStub;
  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  t.after(() => {
    globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
    globalThis.fetch = previous.fetch;
    globalThis.setTimeout = previous.setTimeout;
    globalThis.clearTimeout = previous.clearTimeout;
  });

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  await jiti.import(resolve("web/scripts/notifications.ts"));
  await flush();

  return {
    elements,
    document,
    windowStub,
    fetchCalls,
    advance,
    timers,
    setVisibility(state) {
      document.visibilityState = state;
      document.dispatchEvent("visibilitychange");
    },
    dispatchWindowEvent(type) {
      for (const listener of windowListeners.get(type) ?? []) listener({});
    },
    cards() {
      return elements["notifications-list"].children.filter((child) => child.classList.contains("notification-card"));
    },
    card(id) {
      return this.cards().find((card) => card.dataset.notificationId === id) ?? null;
    },
    stateNode() {
      return elements["notifications-list"].children.find((child) => child.classList.contains("notification-state")) ?? null;
    },
    cardButton(card) {
      return card.children
        .flatMap((child) => child.classList.contains("notification-actions") ? child.children : [])
        .find((child) => child.tagName === "button") ?? null;
    },
  };
}

test("notification filters compose unread and level queries and ignore stale first-page responses", async (t) => {
  const gate = deferred();
  const env = await mountNotifications(t, {
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") {
        return jsonResponse(page([record("a", "2026-12-14T12:00:03.000Z")], 3, null));
      }
      if (path === "/api/notifications?level=warning&limit=50") {
        await gate.promise;
        return jsonResponse(page([record("stale", "2026-12-14T12:00:01.000Z", { level: "warning" })], 3, null));
      }
      if (path === "/api/notifications?level=warning&unread=1&limit=50") {
        return jsonResponse(page([], 3, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  assert.equal(env.fetchCalls[0].path, "/api/notifications?limit=50");
  assert.equal(env.cards().length, 1);

  env.elements["level-filter"].value = "warning";
  env.elements["level-filter"].dispatchEvent("change");
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?level=warning&limit=50");

  env.elements["unread-filter"].checked = true;
  env.elements["unread-filter"].dispatchEvent("change");
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?level=warning&unread=1&limit=50");
  assert.equal(env.cards().length, 0);
  assert.equal(env.stateNode()?.textContent, "No notifications match these filters.");
  assert.equal(env.elements["mark-all-read"].textContent, "Mark filtered as read");
  assert.match(env.elements["mark-all-scope"].textContent, /active level and unread filters/);
  assert.equal(env.elements["notifications-error"].hidden, true);

  gate.resolve();
  await flush();
  assert.equal(env.cards().length, 0, "stale filtered response must be ignored");
  assert.equal(env.stateNode()?.textContent, "No notifications match these filters.");
});

test("load more appends only unseen records, updates cursor, and hides at exhaustion", async (t) => {
  const first = record("a", "2026-12-14T12:00:05.000Z");
  const second = record("b", "2026-12-14T12:00:04.000Z");
  const third = record("c", "2026-12-14T12:00:03.000Z");
  const fourth = record("d", "2026-12-14T12:00:02.000Z");
  let loadGate = null;
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page([first, second], 4, "cursor-1"));
      if (path === "/api/notifications?limit=50&cursor=cursor-1") {
        if (loadGate !== null) await loadGate.promise;
        return jsonResponse(page([second, third], 4, "cursor-2"));
      }
      if (path === "/api/notifications?limit=50&cursor=cursor-2") {
        return jsonResponse(page([fourth], 4, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });

  const loadMore = env.elements["load-more-notifications"];
  assert.equal(loadMore.hidden, false);
  assert.equal(loadMore.disabled, false);
  assert.equal(loadMore.getAttribute("aria-busy"), "false");
  assert.equal(loadMore.textContent, "Load more notifications");

  loadGate = deferred();
  loadMore.click();
  await flush();
  assert.equal(loadMore.disabled, true);
  assert.equal(loadMore.getAttribute("aria-busy"), "true");
  assert.equal(loadMore.textContent, "Loading more notifications…");
  loadGate.resolve();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b", "c"]);
  assert.equal(loadMore.disabled, false);
  assert.equal(loadMore.getAttribute("aria-busy"), "false");
  assert.equal(loadMore.hidden, false);

  loadGate = null;
  loadMore.click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b", "c", "d"]);
  assert.equal(loadMore.hidden, true);
  assert.equal(loadMore.disabled, true);
});

test("load-more errors are non-destructive and retryable; stale loads are ignored", async (t) => {
  let failing = true;
  const staleGate = deferred();
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") {
        return jsonResponse(page([record("a", "2026-12-14T12:00:05.000Z")], 2, "cursor-1"));
      }
      if (path === "/api/notifications?limit=50&cursor=cursor-1") {
        if (failing) throw new Error("network down");
        return jsonResponse(page([record("b", "2026-12-14T12:00:04.000Z")], 2, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  const loadMore = env.elements["load-more-notifications"];
  loadMore.click();
  await flush();
  assert.equal(env.cards().length, 1);
  assert.equal(env.elements["notifications-error"].hidden, false);
  assert.equal(env.elements["notifications-error"].textContent, "Could not load more notifications. Try again.");
  assert.equal(loadMore.hidden, false);
  assert.equal(loadMore.disabled, false);
  assert.equal(loadMore.getAttribute("aria-busy"), "false");

  failing = false;
  loadMore.click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b"]);
  assert.equal(env.elements["notifications-error"].hidden, true);
  assert.equal(loadMore.hidden, true);

  const env2 = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page([record("a", "2026-12-14T12:00:05.000Z")], 2, "cursor-1"));
      if (path === "/api/notifications?limit=50&cursor=cursor-1") {
        await staleGate.promise;
        return jsonResponse(page([record("late", "2026-12-14T12:00:04.000Z")], 2, null));
      }
      if (path === "/api/notifications?level=error&limit=50") {
        return jsonResponse(page([record("error-only", "2026-12-14T12:00:00.000Z", { level: "error" })], 2, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  env2.elements["load-more-notifications"].click();
  await flush();
  env2.elements["level-filter"].value = "error";
  env2.elements["level-filter"].dispatchEvent("change");
  await flush();
  staleGate.resolve();
  await flush();
  assert.deepEqual(env2.cards().map((card) => card.dataset.notificationId), ["error-only"]);
  assert.equal(env2.elements["load-more-notifications"].hidden, true);
});

test("live polling merges new and updated records, preserves older pages and cursor, and reuses keyed cards", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:04.000Z");
  const c = record("c", "2026-12-14T12:00:03.000Z");
  const d = record("d", "2026-12-14T12:00:06.000Z");
  const e = record("e", "2026-12-14T12:00:01.000Z");
  let pollCount = 0;
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") {
        pollCount += 1;
        if (pollCount === 1) return jsonResponse(page([a, b], 2, "cursor-1"));
        return jsonResponse(page([d, a, { ...b, readAt: "2026-12-14T12:01:00.000Z" }], 2, "cursor-first"));
      }
      if (path === "/api/notifications?limit=50&cursor=cursor-1") {
        return jsonResponse(page([c], 2, "cursor-2"));
      }
      if (path === "/api/notifications?limit=50&cursor=cursor-2") {
        return jsonResponse(page([e], 2, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  env.elements["load-more-notifications"].click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b", "c"]);
  const nodeA = env.card("a");
  const nodeB = env.card("b");
  const nodeC = env.card("c");
  const loadMore = env.elements["load-more-notifications"];
  assert.equal(loadMore.hidden, false);

  await env.advance(5000);
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["d", "a", "b", "c"]);
  assert.equal(env.card("a"), nodeA, "unchanged card nodes are reused");
  assert.equal(env.card("b"), nodeB);
  assert.equal(env.card("c"), nodeC);
  assert.equal(env.card("b").dataset.read, "true");
  assert.equal(env.card("b").querySelector(".notification-state").textContent, "Read");
  assert.equal(env.cardButton(env.card("a")) !== null, true);
  assert.equal(env.cardButton(env.card("b")), null);
  assert.equal(env.elements["notifications-unread-count"].textContent, "2 unread");
  assert.equal(loadMore.hidden, false, "older page cursor state is preserved");

  loadMore.click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["d", "a", "b", "c", "e"]);
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-2");
});

test("polling adopts the polled nextCursor when only the first page is loaded", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:06.000Z");
  const c = record("c", "2026-12-14T12:00:04.000Z");
  let firstPageCalls = 0;
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") {
        firstPageCalls += 1;
        if (firstPageCalls === 1) return jsonResponse(page([a], 1, null));
        return jsonResponse(page([b, a], 2, "cursor-new"));
      }
      if (path === "/api/notifications?limit=50&cursor=cursor-new") {
        return jsonResponse(page([c], 2, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  const loadMore = env.elements["load-more-notifications"];
  assert.equal(loadMore.hidden, true);

  env.elements["refresh-notifications"].click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["b", "a"]);
  assert.equal(loadMore.hidden, false, "polled nextCursor becomes the active cursor");
  assert.equal(loadMore.disabled, false);

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-new");
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["b", "a", "c"]);
  assert.equal(loadMore.hidden, true);
});

test("polling adopts a new cursor when all pages were exhausted and a gap of new records appears", async (t) => {
  const oldRecords = Array.from({ length: 55 }, (_, index) => record(
    `old-${index}`,
    new Date(Date.UTC(2026, 11, 14, 12, 0, 55 - index)).toISOString(),
  ));
  const newRecords = Array.from({ length: 105 }, (_, index) => record(
    `new-${index}`,
    new Date(Date.UTC(2026, 11, 14, 13, 0, 105 - index)).toISOString(),
  ));
  const idsOf = (items) => items.map((item) => item.id);
  let dataset = oldRecords;
  const serverPage = (cursor) => {
    const offset = cursor === null ? 0 : Number(cursor.replace("cursor-", ""));
    const slice = dataset.slice(offset, offset + 50);
    const nextOffset = offset + slice.length;
    const next = nextOffset < dataset.length ? `cursor-${nextOffset}` : null;
    return page(slice, dataset.length, next);
  };
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      const url = new URL(`https://example.test${path}`);
      if (url.pathname !== "/api/notifications") throw new Error(`Unexpected path ${path}`);
      return jsonResponse(serverPage(url.searchParams.get("cursor")));
    },
  });
  const loadMore = env.elements["load-more-notifications"];
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), idsOf(oldRecords.slice(0, 50)));
  assert.equal(loadMore.hidden, false);
  loadMore.click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), idsOf(oldRecords));
  assert.equal(loadMore.hidden, true, "initial pages are fully exhausted");

  dataset = [...newRecords, ...oldRecords];
  await env.advance(5000);
  const afterPoll = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(afterPoll.length, 105, "poll merges the new first page with preserved older records");
  assert.equal(new Set(afterPoll).size, afterPoll.length, "poll merge introduces no duplicates");
  assert.deepEqual(
    afterPoll,
    idsOf([...newRecords.slice(0, 50), ...oldRecords]),
    "poll merge keeps newest-first order across new and preserved older records",
  );
  assert.equal(loadMore.hidden, false, "new first-page nextCursor reopens load-more");
  assert.equal(loadMore.disabled, false);
  assert.equal(loadMore.getAttribute("aria-busy"), "false");

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-50");
  let ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 155);
  assert.equal(new Set(ids).size, ids.length, "first gap page introduces no duplicates");
  assert.deepEqual(
    ids,
    idsOf([...newRecords.slice(0, 100), ...oldRecords]),
    "first gap page merges into sorted position before preserved older records",
  );
  assert.equal(loadMore.hidden, false, "gap cursor keeps advancing");

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-100");
  ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 160);
  assert.equal(new Set(ids).size, ids.length, "overlapping gap page dedupes preserved older records");
  assert.deepEqual(
    ids,
    idsOf([...newRecords, ...oldRecords]),
    "overlapping gap page completes the newest-first merged order",
  );
  assert.equal(loadMore.hidden, false, "gap cursor keeps advancing until exhaustion");

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-150");
  ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 160);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, idsOf([...newRecords, ...oldRecords]));
  assert.equal(loadMore.hidden, true, "load-more hides once the gap cursor reaches null");
  assert.equal(loadMore.disabled, true);

  await env.advance(5000);
  ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 160);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    ids,
    idsOf([...newRecords, ...oldRecords]),
    "later poll preserves the full newest-first order",
  );
});

test("polling reconciles the first-page cursor when a gap spans multiple loaded pages", async (t) => {
  const oldRecords = Array.from({ length: 120 }, (_, index) => record(
    `old-${index}`,
    new Date(Date.UTC(2026, 11, 14, 12, 0, 120 - index)).toISOString(),
  ));
  const newRecords = Array.from({ length: 105 }, (_, index) => record(
    `new-${index}`,
    new Date(Date.UTC(2026, 11, 14, 13, 0, 105 - index)).toISOString(),
  ));
  const idsOf = (items) => items.map((item) => item.id);
  let dataset = oldRecords;
  const serverPage = (cursor) => {
    const offset = cursor === null ? 0 : Number(cursor.replace("cursor-", ""));
    const slice = dataset.slice(offset, offset + 50);
    const nextOffset = offset + slice.length;
    const next = nextOffset < dataset.length ? `cursor-${nextOffset}` : null;
    return page(slice, dataset.length, next);
  };
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      const url = new URL(`https://example.test${path}`);
      if (url.pathname !== "/api/notifications") throw new Error(`Unexpected path ${path}`);
      return jsonResponse(serverPage(url.searchParams.get("cursor")));
    },
  });
  const loadMore = env.elements["load-more-notifications"];
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), idsOf(oldRecords.slice(0, 50)));
  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-50");
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), idsOf(oldRecords.slice(0, 100)));
  assert.equal(loadMore.hidden, false);

  dataset = [...newRecords, ...oldRecords];
  await env.advance(5000);
  assert.deepEqual(
    env.cards().map((card) => card.dataset.notificationId),
    idsOf([...newRecords.slice(0, 50), ...oldRecords.slice(0, 100)]),
    "poll with no overlap preserves loaded older pages and replaces the cursor with the gap start",
  );
  assert.equal(loadMore.hidden, false);

  loadMore.click();
  await flush();
  assert.equal(
    env.fetchCalls.at(-1).path,
    "/api/notifications?limit=50&cursor=cursor-50",
    "load-more starts at the polled first-page cursor, not the stale loaded-page cursor",
  );
  let ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 200);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, idsOf([...newRecords.slice(0, 100), ...oldRecords.slice(0, 100)]));
  assert.equal(loadMore.hidden, false);

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-100");
  ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 205);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, idsOf([...newRecords, ...oldRecords.slice(0, 100)]));
  assert.equal(loadMore.hidden, false);

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-150");
  ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 205);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, idsOf([...newRecords, ...oldRecords.slice(0, 100)]));
  assert.equal(loadMore.hidden, false);

  loadMore.click();
  await flush();
  assert.equal(env.fetchCalls.at(-1).path, "/api/notifications?limit=50&cursor=cursor-200");
  ids = env.cards().map((card) => card.dataset.notificationId);
  assert.equal(ids.length, 225);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, idsOf([...newRecords, ...oldRecords]));
  assert.equal(loadMore.hidden, true);
  assert.equal(loadMore.disabled, true);
});

test("polling clears cursor and stale older cards when unread results shrink below the page limit", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:04.000Z");
  const c = record("c", "2026-12-14T12:00:03.000Z");
  const d = record("d", "2026-12-14T12:00:02.000Z");
  let firstUnreadCalls = 0;
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page([], 0, null));
      if (path === "/api/notifications?unread=1&limit=50") {
        firstUnreadCalls += 1;
        if (firstUnreadCalls === 1) return jsonResponse(page([a, b], 4, "cursor-1"));
        return jsonResponse(page([a], 1, null));
      }
      if (path === "/api/notifications?unread=1&limit=50&cursor=cursor-1") {
        return jsonResponse(page([c, d], 4, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  env.elements["unread-filter"].checked = true;
  env.elements["unread-filter"].dispatchEvent("change");
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b"]);
  const loadMore = env.elements["load-more-notifications"];
  assert.equal(loadMore.hidden, false);
  loadMore.click();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b", "c", "d"]);
  assert.equal(loadMore.hidden, true);
  assert.equal(env.elements["notifications-unread-count"].textContent, "4 unread");

  await env.advance(5000);
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a"]);
  assert.equal(env.card("b"), null, "stale loaded older cards are removed");
  assert.equal(env.elements["notifications-unread-count"].textContent, "1 unread");
  assert.equal(loadMore.hidden, true, "null nextCursor hides load-more");
  assert.equal(loadMore.disabled, true);
});

test("polling replaces a full first page with no cursor and drops loaded older pages", async (t) => {
  const initial = Array.from({ length: 50 }, (_, index) => record(
    `initial-${index}`,
    new Date(Date.UTC(2026, 11, 14, 12, 0, 50 - index)).toISOString(),
  ));
  const replaced = Array.from({ length: 50 }, (_, index) => record(
    `replaced-${index}`,
    new Date(Date.UTC(2026, 11, 14, 13, 0, 50 - index)).toISOString(),
  ));
  let firstPageCalls = 0;
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") {
        firstPageCalls += 1;
        if (firstPageCalls === 1) return jsonResponse(page(initial, 51, "cursor-1"));
        return jsonResponse(page(replaced, 50, null));
      }
      if (path === "/api/notifications?limit=50&cursor=cursor-1") {
        return jsonResponse(page([record("older", "2026-12-14T11:00:00.000Z")], 51, null));
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  const loadMore = env.elements["load-more-notifications"];
  loadMore.click();
  await flush();
  assert.equal(env.cards().length, 51);
  assert.equal(env.card("older") !== null, true);

  env.elements["refresh-notifications"].click();
  await flush();
  assert.deepEqual(
    env.cards().map((card) => card.dataset.notificationId),
    replaced.map((item) => item.id),
    "full page with nextCursor null replaces loaded records exactly",
  );
  assert.equal(env.card("initial-0"), null);
  assert.equal(env.card("older"), null);
  assert.equal(loadMore.hidden, true);
});

test("polling is recursive single-flight, immediate on focus and visibility, and non-destructive on errors", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:06.000Z");
  let firstPageCalls = 0;
  let pollGate = null;
  let failNextPoll = false;
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path !== "/api/notifications?limit=50") throw new Error(`Unexpected path ${path}`);
      firstPageCalls += 1;
      if (firstPageCalls === 1) return jsonResponse(page([a], 1, null));
      if (pollGate !== null) await pollGate.promise;
      if (failNextPoll) {
        failNextPoll = false;
        throw new Error("offline");
      }
      return jsonResponse(page([b, a], 2, null));
    },
  });
  assert.equal(firstPageCalls, 1);

  pollGate = deferred();
  env.dispatchWindowEvent("focus");
  await flush();
  assert.equal(firstPageCalls, 2, "focus syncs immediately");
  await env.advance(15000);
  assert.equal(firstPageCalls, 2, "recursive timer does not overlap an in-flight poll");
  pollGate.resolve();
  pollGate = null;
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["b", "a"]);

  await env.advance(5000);
  assert.equal(firstPageCalls, 3, "next poll is scheduled after the previous one settles");

  env.setVisibility("hidden");
  await env.advance(15000);
  assert.equal(firstPageCalls, 3, "hidden pages do not poll");

  failNextPoll = true;
  env.setVisibility("visible");
  await flush();
  assert.equal(firstPageCalls, 4, "returning visible syncs immediately");
  assert.equal(env.cards().length, 2, "poll errors retain cards");
  assert.equal(env.elements["notifications-error"].hidden, false);
  assert.equal(env.elements["notifications-error"].textContent, "Could not load notifications.");

  await env.advance(5000);
  assert.equal(firstPageCalls, 5);
  assert.equal(env.elements["notifications-error"].hidden, true);
});

test("mark one updates in place, moves focus off the removed action, and uses response counts", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:04.000Z");
  const env = await mountNotifications(t, {
    fetch: async (path, init) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page([a, b], 2, null));
      if (path === "/api/notifications/a/read" && init.method === "POST") {
        return jsonResponse({ notification: { ...a, readAt: "2026-12-14T12:01:00.000Z" }, unreadCount: 1 });
      }
      throw new Error(`Unexpected request ${init.method ?? "GET"} ${path}`);
    },
  });
  const cardA = env.card("a");
  const button = env.cardButton(cardA);
  assert.ok(button);
  button.focus();
  button.click();
  await flush();
  assert.equal(env.card("a"), cardA, "read update keeps the same card node");
  assert.equal(env.card("a").dataset.read, "true");
  assert.equal(env.card("a").querySelector(".notification-state").textContent, "Read");
  assert.equal(env.cardButton(env.card("a")), null);
  assert.equal(env.elements["notifications-unread-count"].textContent, "1 unread");
  assert.equal(env.elements["notifications-status"].textContent, "1 unread notifications");
  assert.equal(env.document.activeElement, cardA, "focus moves to the card when its action disappears");
  assert.equal(env.elements["notifications-error"].hidden, true);
});

test("mark one under unread filter removes the card and discards stale in-flight polls", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:04.000Z");
  const pollGate = deferred();
  const readGate = deferred();
  let pollCalls = 0;
  const env = await mountNotifications(t, {
    fetch: async (path, init) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page([a, b], 2, null));
      if (path === "/api/notifications?unread=1&limit=50") {
        pollCalls += 1;
        if (pollCalls === 1) return jsonResponse(page([a, b], 2, null));
        await pollGate.promise;
        return jsonResponse(page([a, b], 2, null));
      }
      if (path === "/api/notifications/a/read" && init.method === "POST") {
        await readGate.promise;
        return jsonResponse({ notification: { ...a, readAt: "2026-12-14T12:01:00.000Z" }, unreadCount: 1 });
      }
      throw new Error(`Unexpected request ${init.method ?? "GET"} ${path}`);
    },
  });
  env.elements["unread-filter"].checked = true;
  env.elements["unread-filter"].dispatchEvent("change");
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b"]);
  const cardA = env.card("a");
  const cardB = env.card("b");
  const buttonA = env.cardButton(cardA);
  buttonA.focus();

  env.dispatchWindowEvent("focus");
  await flush();
  assert.equal(pollCalls, 2);

  buttonA.click();
  await flush();
  pollGate.resolve();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["a", "b"], "stale poll is discarded");

  readGate.resolve();
  await flush();
  assert.deepEqual(env.cards().map((card) => card.dataset.notificationId), ["b"]);
  assert.equal(env.card("b"), cardB);
  assert.equal(env.elements["notifications-unread-count"].textContent, "1 unread");
  const active = env.document.activeElement;
  assert.ok(active === cardB || active === env.elements["notifications-list"], "focus remains inside the notification list");
});

test("filtered mark-all sends active filters, updates labels/hints, reloads first page, and is repeatable", async (t) => {
  const warning = record("w1", "2026-12-14T12:00:05.000Z", { level: "warning" });
  let reloadCount = 0;
  const env = await mountNotifications(t, {
    fetch: async (path, init) => {
      if (init.method === "POST") {
        if (path !== "/api/notifications/read-all?level=warning&unread=1") {
          throw new Error(`Unexpected read-all path ${path}`);
        }
        reloadCount += 1;
        return jsonResponse({ updated: reloadCount === 1 ? 1 : 0, unreadCount: 3 });
      }
      if (path === "/api/notifications?limit=50") return jsonResponse(page([warning], 4, null));
      if (path === "/api/notifications?level=warning&unread=1&limit=50") {
        return jsonResponse(page(reloadCount === 0 ? [warning] : [], 3, null));
      }
      throw new Error(`Unexpected request ${path}`);
    },
  });
  assert.equal(env.elements["mark-all-read"].textContent, "Mark all as read");
  env.elements["level-filter"].value = "warning";
  env.elements["level-filter"].dispatchEvent("change");
  await flush();
  env.elements["unread-filter"].checked = true;
  env.elements["unread-filter"].dispatchEvent("change");
  await flush();
  assert.equal(env.elements["mark-all-read"].textContent, "Mark filtered as read");
  assert.match(env.elements["mark-all-scope"].textContent, /Marks only unread notifications matching the active level and unread filters/);

  env.elements["mark-all-read"].click();
  await flush();
  const post = env.fetchCalls.find((call) => call.method === "POST");
  assert.equal(post.path, "/api/notifications/read-all?level=warning&unread=1");
  const reload = env.fetchCalls.filter((call) => call.method === "GET").at(-1);
  assert.equal(reload.path, "/api/notifications?level=warning&unread=1&limit=50");
  assert.equal(env.cards().length, 0);
  assert.equal(env.stateNode()?.textContent, "No notifications match these filters.");
  assert.equal(env.elements["notifications-unread-count"].textContent, "3 unread");

  env.elements["mark-all-read"].click();
  await flush();
  const posts = env.fetchCalls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(posts[1].path, "/api/notifications/read-all?level=warning&unread=1");
});

test("mark-all updates unread UI before a failing first-page reload", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  const b = record("b", "2026-12-14T12:00:04.000Z");
  let firstPageCalls = 0;
  const env = await mountNotifications(t, {
    fetch: async (path, init) => {
      if (path === "/api/notifications?limit=50") {
        firstPageCalls += 1;
        if (firstPageCalls === 1) return jsonResponse(page([a, b], 2, null));
        throw new Error("reload failed");
      }
      if (path === "/api/notifications/read-all" && init.method === "POST") {
        return jsonResponse({ updated: 2, unreadCount: 0 });
      }
      throw new Error(`Unexpected request ${init.method ?? "GET"} ${path}`);
    },
  });
  assert.equal(env.elements["notifications-unread-count"].textContent, "2 unread");
  assert.equal(env.elements["mark-all-read"].disabled, false);

  env.elements["mark-all-read"].click();
  await flush();
  assert.equal(firstPageCalls, 2, "mark-all reloads the first page after the mutation");
  assert.equal(env.fetchCalls.find((call) => call.method === "POST").path, "/api/notifications/read-all");
  assert.equal(env.elements["notifications-unread-count"].textContent, "0 unread");
  assert.equal(env.elements["notifications-status"].textContent, "0 unread notifications");
  assert.equal(env.elements["mark-all-read"].disabled, true);
  assert.equal(env.elements["notifications-error"].hidden, false);
  assert.equal(env.elements["notifications-error"].textContent, "Could not load notifications.");
});

test("global mark-all sends no filter query and disables at zero unread", async (t) => {
  const a = record("a", "2026-12-14T12:00:05.000Z");
  let marked = false;
  const env = await mountNotifications(t, {
    fetch: async (path, init) => {
      if (path === "/api/notifications?limit=50") {
        return jsonResponse(page(marked ? [{ ...a, readAt: "2026-12-14T12:01:00.000Z" }] : [a], marked ? 0 : 1, null));
      }
      if (path === "/api/notifications/read-all" && init.method === "POST") {
        marked = true;
        return jsonResponse({ updated: 1, unreadCount: 0 });
      }
      throw new Error(`Unexpected request ${init.method ?? "GET"} ${path}`);
    },
  });
  assert.equal(env.elements["mark-all-read"].textContent, "Mark all as read");
  assert.match(env.elements["mark-all-scope"].textContent, /Marks all unread notifications/);
  env.elements["mark-all-read"].click();
  await flush();
  assert.equal(env.fetchCalls.find((call) => call.method === "POST").path, "/api/notifications/read-all");
  assert.equal(env.cards().length, 1);
  assert.equal(env.card("a").dataset.read, "true");
  assert.equal(env.elements["notifications-unread-count"].textContent, "0 unread");
  assert.equal(env.elements["mark-all-read"].disabled, true);
});

test("empty states localize unfiltered and filtered views in Spanish", async (t) => {
  const env = await mountNotifications(t, {
    locale: "es",
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page([], 0, null));
      if (path === "/api/notifications?level=error&limit=50") return jsonResponse(page([], 0, null));
      throw new Error(`Unexpected path ${path}`);
    },
  });
  assert.equal(env.stateNode()?.textContent, "No hay notificaciones.");
  assert.equal(env.elements["notifications-unread-count"].textContent, "0 sin leer");
  assert.equal(env.elements["mark-all-read"].textContent, "Marcar todas como leídas");
  assert.equal(env.elements["mark-all-read"].disabled, true);
  assert.equal(env.elements["load-more-notifications"].hidden, true);

  env.elements["level-filter"].value = "error";
  env.elements["level-filter"].dispatchEvent("change");
  await flush();
  assert.equal(env.stateNode()?.textContent, "No hay notificaciones que coincidan con estos filtros.");
  assert.equal(env.elements["mark-all-read"].textContent, "Marcar filtradas como leídas");
  assert.match(env.elements["mark-all-scope"].textContent, /filtros activos/);
});

test("notification cards expose source identity while keeping level and read state independent", async (t) => {
  const rows = [
    record("job", "2026-12-14T12:00:09.000Z", { source: "job", level: "info" }),
    record("cron", "2026-12-14T12:00:08.000Z", { source: " CRON ", level: "error" }),
    record("dream", "2026-12-14T12:00:07.000Z", { source: "dream", level: "warning" }),
    record("update", "2026-12-14T12:00:06.000Z", { source: "update", level: "info" }),
    record("memory", "2026-12-14T12:00:05.000Z", { source: "memory", level: "info" }),
    record("backup", "2026-12-14T12:00:04.000Z", { source: "backup", level: "info" }),
    record("retention", "2026-12-14T12:00:03.000Z", { source: "retention", level: "info" }),
    record("orchestrator", "2026-12-14T12:00:02.000Z", { source: "orchestrator", level: "warning" }),
    record("engine", "2026-12-14T12:00:01.000Z", { source: "engine", level: "info" }),
    record("unknown", "2026-12-14T12:00:00.000Z", { source: "mystery", level: "info" }),
    record("blank", "2026-12-14T11:59:59.000Z", { source: "", level: "error" }),
  ];
  const env = await mountNotifications(t, {
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") return jsonResponse(page(rows, 11, null));
      throw new Error(`Unexpected path ${path}`);
    },
  });

  const expected = {
    job: "job",
    cron: "cron",
    dream: "dream",
    update: "update",
    memory: "memory",
    backup: "backup",
    retention: "retention",
    orchestrator: "orchestrator",
    engine: "engine",
    unknown: "mystery",
    blank: "unknown",
  };
  for (const [id, source] of Object.entries(expected)) {
    const card = env.card(id);
    assert.ok(card, `card ${id} exists`);
    assert.equal(card.dataset.source, source);
    assert.equal(card.dataset.read, "false");
    const sourceLabel = card.querySelector(".notification-source");
    assert.equal(sourceLabel.textContent, source);
    assert.equal(sourceLabel.getAttribute("aria-label"), `Source: ${source}`);
    assert.equal(sourceLabel.dataset.source, source);
    const levelLabel = card.querySelector(".notification-level");
    assert.equal(levelLabel.textContent, rows.find((row) => row.id === id).level === "info"
      ? "Info"
      : rows.find((row) => row.id === id).level === "warning" ? "Warning" : "Error");
    assert.equal(card.querySelector(".notification-state").textContent, "Unread");
  }
  assert.equal(env.card("job").dataset.level, "info");
  assert.equal(env.card("cron").dataset.level, "error");
  assert.equal(env.card("dream").dataset.level, "warning");
  assert.equal(env.card("orchestrator").dataset.level, "warning");
});

test("notification client avoids innerHTML and keeps safe reference handling", async () => {
  const { readFileSync } = await import("node:fs");
  const scriptText = readFileSync(resolve("web/scripts/notifications.ts"), "utf8");
  assert.doesNotMatch(scriptText, /innerHTML/);
  assert.match(scriptText, /classifyNotificationRef/);
  assert.match(scriptText, /noopener noreferrer/);
});

test("notifications HTTP error codes are preserved and mapped to localized messages", async (t) => {
  const env = await mountNotifications(t, {
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/notifications?limit=50") {
        return jsonResponse({ code: "unauthorized", message: "Unauthorized" }, false, 401);
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  assert.equal(env.elements["notifications-error"].hidden, false);
  assert.equal(
    env.elements["notifications-error"].textContent,
    "Your session is no longer valid. Sign in again.",
  );
  assert.equal(env.elements["notifications-error"].textContent.includes("Unauthorized"), false);

  const actionEnv = await mountNotifications(t, {
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/notifications?limit=50") {
        return jsonResponse(page([record("a", "2026-12-14T12:00:00.000Z")], 1, null));
      }
      if (path === "/api/notifications/a/read" && init.method === "POST") {
        return jsonResponse({ code: "internal_error", message: "<html>boom</html>" }, false, 500);
      }
      throw new Error(`Unexpected request ${init.method ?? "GET"} ${path}`);
    },
  });
  const button = actionEnv.cardButton(actionEnv.card("a"));
  assert.ok(button);
  button.click();
  await flush();
  assert.equal(actionEnv.elements["notifications-error"].hidden, false);
  assert.equal(
    actionEnv.elements["notifications-error"].textContent,
    "Something went wrong on the server. Try again.",
  );
  assert.equal(actionEnv.elements["notifications-error"].textContent.includes("Html"), false);
});
