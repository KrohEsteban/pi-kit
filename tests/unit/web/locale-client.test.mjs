import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.listeners = new Map();
    this.name = "";
    this.type = "";
    this.value = "";
  }

  append(child) {
    child.parentNode = this;
    this.children.push(child);
  }

  addEventListener(type, listener, options) {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const entries = this.listeners.get(type) ?? [];
    entries.push({ listener, capture });
    this.listeners.set(type, entries);
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (matchesSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested !== null) return nested;
    }
    return null;
  }

  dispatchEvent(event) {
    const path = [];
    for (let node = this; node !== null; node = node.parentNode) path.push(node);
    event.target ??= this;
    for (let index = path.length - 1; index >= 0; index -= 1) {
      for (const entry of path[index].listeners.get(event.type) ?? []) {
        if (entry.capture) entry.listener(event);
      }
    }
    for (const node of path) {
      for (const entry of node.listeners.get(event.type) ?? []) {
        if (!entry.capture) entry.listener(event);
      }
    }
  }
}

function matchesSelector(element, selector) {
  if (selector === 'input[name="return_to"]') return element.tagName === "input" && element.name === "return_to";
  if (selector === "[data-locale-select]") return Object.hasOwn(element.dataset, "localeSelect");
  throw new Error(`Unsupported selector: ${selector}`);
}

test("locale client clears the submitting guard on invalid and requestSubmit throw paths", async (t) => {
  const form = new FakeElement("form");
  const select = new FakeElement("select");
  select.dataset.localeSelect = "";
  const returnInput = new FakeElement("input");
  returnInput.name = "return_to";
  returnInput.type = "hidden";
  form.append(select);
  form.append(returnInput);

  const forms = [form];
  const windowListeners = new Map();
  const fakeDocument = {
    querySelectorAll(selector) {
      assert.equal(selector, "[data-locale-form]");
      return forms;
    },
    createElement(tagName) {
      return new FakeElement(tagName);
    },
  };
  const fakeWindow = {
    location: { pathname: "/login", search: "?error=1", hash: "#token" },
    addEventListener(type, listener) {
      const entries = windowListeners.get(type) ?? [];
      entries.push(listener);
      windowListeners.set(type, entries);
    },
  };
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.document = fakeDocument;
  globalThis.window = fakeWindow;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  let requestSubmitCalls = 0;
  let mode = "invalid";
  form.requestSubmit = () => {
    requestSubmitCalls += 1;
    if (mode === "invalid") {
      select.dispatchEvent({ type: "invalid" });
      return;
    }
    if (mode === "throw") throw new Error("requestSubmit failed");
    form.dispatchEvent({ type: "submit" });
  };

  await jiti.import(resolve("web/scripts/locale.ts"));

  assert.equal(returnInput.value, "/login?error=1#token");

  select.value = "en";
  select.dispatchEvent({ type: "change" });
  assert.equal(requestSubmitCalls, 1);
  assert.equal(form.dataset.submitting, undefined, "invalid event must clear the submitting guard");

  mode = "throw";
  select.value = "es";
  select.dispatchEvent({ type: "change" });
  assert.equal(requestSubmitCalls, 2);
  assert.equal(form.dataset.submitting, undefined, "requestSubmit throw must clear the submitting guard");

  mode = "submit";
  select.dispatchEvent({ type: "change" });
  assert.equal(requestSubmitCalls, 3);
  assert.equal(form.dataset.submitting, "true");

  select.dispatchEvent({ type: "change" });
  assert.equal(requestSubmitCalls, 3, "single-submit guard must block duplicate submissions");
});
