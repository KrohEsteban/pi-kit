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
  const text = JSON.stringify(body);
  return {
    ok,
    status,
    text: async () => text,
    json: async () => body,
  };
}

function textResponse(text, ok, status) {
  return {
    ok,
    status,
    text: async () => text,
    json: async () => {
      throw new SyntaxError("Unexpected token in JSON");
    },
  };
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
  const attributeMatch = /^([a-z0-9]*)\[name="([^"]+)"\]$/.exec(selector);
  if (attributeMatch !== null) {
    const [, tag, name] = attributeMatch;
    return (tag === "" || element.tagName === tag) && element.getAttribute("name") === name;
  }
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
    this.style = {
      setProperty(name, value) {
        this[name] = String(value);
      },
      getPropertyValue(name) {
        return typeof this[name] === "string" ? this[name] : "";
      },
      removeProperty(name) {
        delete this[name];
      },
    };
    this.capturedPointers = new Set();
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
    this.selectionStart = 0;
    this.selectionEnd = 0;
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

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  setPointerCapture(pointerId) {
    this.capturedPointers.add(pointerId);
  }

  releasePointerCapture(pointerId) {
    this.capturedPointers.delete(pointerId);
  }

  hasPointerCapture(pointerId) {
    return this.capturedPointers.has(pointerId);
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

function makeAttachmentFile(name, options = {}) {
  const payload = Buffer.from(options.text ?? "payload");
  const size = options.size ?? payload.byteLength;
  const arrayBuffer = options.arrayBuffer ?? (async () => {
    const copy = new Uint8Array(payload);
    return copy.buffer;
  });
  return {
    name,
    type: options.type ?? "text/plain",
    size,
    arrayBuffer,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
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

function paletteActiveOption(results, input) {
  const activeId = input.getAttribute("aria-activedescendant");
  if (activeId === null) return null;
  return results.querySelectorAll(".slash-item").find((option) => option.getAttribute("id") === activeId) ?? null;
}

function assertPaletteOpenAria(input, overlay, results, expectedIndex, message) {
  const options = results.querySelectorAll(".slash-item");
  assert.equal(overlay.hidden, false, `${message}: palette is visible`);
  assert.equal(input.getAttribute("aria-expanded"), "true", `${message}: expanded`);
  const ids = options.map((option) => option.getAttribute("id"));
  assert.ok(
    ids.every((id) => typeof id === "string" && id.startsWith("command-palette-option-")),
    `${message}: option ids derive from the palette namespace`,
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
  assert.equal(paletteActiveOption(results, input), options[expectedIndex], `${message}: activedescendant resolves`);
}

function assertPaletteClosedAria(input, overlay, results, message) {
  assert.equal(overlay.hidden, true, `${message}: palette is hidden`);
  assert.equal(input.getAttribute("aria-expanded"), "false", `${message}: collapsed`);
  assert.equal(input.getAttribute("aria-activedescendant"), null, `${message}: no stale activedescendant`);
  assert.equal(results.querySelectorAll(".slash-item").length, 0, `${message}: options cleared`);
}

function paletteOf(chat) {
  return {
    overlay: chat.elements["command-palette-overlay"],
    dialog: chat.elements["command-palette"],
    input: chat.elements["command-palette-input"],
    close: chat.elements["command-palette-close"],
    results: chat.elements["command-palette-results"],
    foot: chat.elements["command-palette-foot"],
    openButton: chat.elements["command-palette-open"],
  };
}

function paletteOptions(chat) {
  return paletteOf(chat).results.querySelectorAll(".slash-item");
}

function optionByLabel(chat, label) {
  return paletteOptions(chat).find((option) => option.querySelector(".slash-name")?.textContent === label) ?? null;
}

function openPaletteWithSlash(chat, value = "/") {
  const prompt = chat.elements["prompt-input"];
  prompt.value = value;
  prompt.dispatchEvent("input");
}

const ELEMENT_TAGS = {
  "session-list": "nav",
  "session-filter": "input",
  "session-load-more": "button",
  messages: "section",
  "chat-title": "h2",
  "chat-status": "p",
  "chat-status-text": "span",
  "context-usage": "p",
  "prompt-form": "form",
  "prompt-input": "textarea",
  "new-chat": "button",
  "cancel-run": "button",
  "send-prompt": "button",
  "file-input": "input",
  attachments: "div",
  "locale-form": "form",
  "locale-switch": "select",
  "command-palette-open": "button",
  "command-palette-overlay": "div",
  "command-palette": "div",
  "command-palette-input": "input",
  "command-palette-close": "button",
  "command-palette-results": "div",
  "command-palette-foot": "p",
  "rename-chat-dialog": "dialog",
  "rename-chat-form": "form",
  "rename-chat-input": "input",
  "rename-chat-error": "p",
  "rename-chat-cancel": "button",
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
  "logout-form": "form",
  "app-shell": "div",
  "artifacts-toggle": "button",
  "artifacts-panel": "aside",
  "artifacts-back": "button",
  "artifact-upload-input": "input",
  "artifacts-status": "p",
  "artifacts-error": "p",
  "artifacts-list": "div",
  "artifact-preview": "section",
  "tasks-toggle": "button",
  "chat-panel-toggle": "button",
  "chat-side-panels": "div",
  "chat-panel-resizer": "div",
  "chat-panel-tabs": "nav",
  "tasks-panel": "aside",
  "tasks-back": "button",
  "tasks-status": "p",
  "tasks-error": "p",
  "tasks-list": "div",
  "task-detail-empty": "p",
  "task-detail-error": "p",
  "task-detail-content": "div",
  "task-detail-title": "h3",
  "task-metadata": "dl",
  "task-links": "div",
  "task-action-ready": "button",
  "task-action-resolve": "button",
  "task-action-delete": "button",
  "task-action-message": "p",
  "task-brief-heading": "h3",
  "task-brief": "div",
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
  elements["context-usage"].hidden = true;
  elements["context-usage"].dataset.state = "unknown";
  elements["context-usage"].setAttribute("role", "status");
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
  elements["prompt-input"].setAttribute("aria-controls", "command-palette");
  elements["prompt-input"].setAttribute("aria-haspopup", "dialog");
  elements["prompt-input"].setAttribute("aria-expanded", "false");
  elements["command-palette-open"].type = "button";
  elements["command-palette-open"].setAttribute("aria-label", options.locale === "es" ? "Comandos" : "Commands");
  elements["command-palette-open"].setAttribute("aria-controls", "command-palette");
  elements["command-palette-open"].setAttribute("aria-expanded", "false");
  elements["command-palette-overlay"].hidden = true;
  elements["command-palette"].setAttribute("role", "dialog");
  elements["command-palette"].setAttribute("aria-modal", "true");
  elements["command-palette"].setAttribute("aria-label", options.locale === "es" ? "Paleta de comandos: comandos, sesiones y acciones" : "Command palette: commands, sessions, and actions");
  elements["command-palette-input"].setAttribute("role", "combobox");
  elements["command-palette-input"].setAttribute("aria-expanded", "false");
  elements["command-palette-input"].setAttribute("aria-controls", "command-palette-results");
  elements["command-palette-input"].setAttribute("aria-autocomplete", "list");
  elements["command-palette-input"].setAttribute("aria-label", options.locale === "es" ? "Buscar sesiones, comandos o acciones" : "Search sessions, commands or actions");
  elements["command-palette-close"].type = "button";
  elements["command-palette-close"].setAttribute("aria-label", options.locale === "es" ? "Cerrar" : "Close");
  elements["command-palette-results"].setAttribute("role", "listbox");
  elements["command-palette-results"].setAttribute("aria-label", options.locale === "es" ? "Paleta de comandos: comandos, sesiones y acciones" : "Command palette: commands, sessions, and actions");
  elements["locale-switch"].value = options.locale === "es" ? "es" : "en";
  const localeReturnInput = new FakeElement("input");
  localeReturnInput.type = "hidden";
  localeReturnInput.setAttribute("name", "return_to");
  localeReturnInput.value = options.localeReturnTo ?? "/";
  elements["locale-form"].append(localeReturnInput);
  elements["rename-chat-dialog"].setAttribute("aria-labelledby", "rename-chat-title");
  elements["rename-chat-input"].type = "text";
  elements["rename-chat-error"].hidden = true;
  elements["rename-chat-error"].setAttribute("role", "alert");
  elements["rename-chat-cancel"].type = "button";
  elements["extension-ui-dialog"].setAttribute("aria-labelledby", "extension-ui-title");
  elements["artifacts-toggle"].type = "button";
  elements["artifacts-toggle"].hidden = true;
  elements["artifacts-toggle"].setAttribute("aria-controls", "artifacts-panel");
  elements["artifacts-toggle"].setAttribute("aria-expanded", "false");
  elements["artifacts-panel"].hidden = true;
  elements["artifacts-panel"].setAttribute("aria-label", options.locale === "es" ? "Archivos de la conversación" : "Chat files");
  elements["artifacts-back"].type = "button";
  elements["artifact-upload-input"].type = "file";
  elements["artifacts-status"].hidden = true;
  elements["artifacts-status"].setAttribute("role", "status");
  elements["artifacts-error"].hidden = true;
  elements["artifacts-error"].setAttribute("role", "alert");
  elements["artifacts-error"].classList.add("form-error");
  elements["tasks-toggle"].type = "button";
  elements["tasks-toggle"].hidden = true;
  elements["tasks-toggle"].setAttribute("aria-controls", "tasks-panel");
  elements["tasks-toggle"].setAttribute("aria-expanded", "false");
  elements["chat-panel-toggle"].type = "button";
  elements["chat-panel-toggle"].hidden = true;
  elements["chat-panel-toggle"].setAttribute("aria-expanded", "false");
  elements["chat-panel-tabs"].hidden = true;
  elements["chat-panel-resizer"].hidden = true;
  elements["chat-panel-resizer"].setAttribute("role", "separator");
  elements["chat-panel-resizer"].setAttribute("aria-orientation", "vertical");
  elements["chat-panel-resizer"].setAttribute("aria-label", options.locale === "es" ? "Redimensionar el panel lateral de la conversación" : "Resize chat side panel");
  elements["chat-panel-resizer"].setAttribute("aria-valuemin", "300");
  elements["chat-panel-resizer"].setAttribute("aria-valuemax", "900");
  elements["chat-panel-resizer"].setAttribute("aria-valuenow", "400");
  elements["chat-panel-resizer"].setAttribute("tabindex", "0");
  for (const panel of ["files", "tasks"]) {
    const tab = new FakeElement("button");
    tab.type = "button";
    tab.dataset.chatPanelTab = panel;
    tab.setAttribute("aria-selected", "false");
    elements["chat-panel-tabs"].append(tab);
  }
  elements["tasks-panel"].hidden = true;
  elements["tasks-panel"].setAttribute("aria-label", options.locale === "es" ? "Tareas de la conversación" : "Chat tasks");
  elements["tasks-back"].type = "button";
  elements["tasks-status"].hidden = true;
  elements["tasks-status"].setAttribute("role", "status");
  elements["tasks-error"].hidden = true;
  elements["tasks-error"].setAttribute("role", "alert");
  elements["tasks-error"].classList.add("form-error");
  elements["task-detail-empty"].textContent = options.locale === "es"
    ? "Elegí una tarea para ver su detalle y su brief."
    : "Select a task to see its details and brief.";
  elements["task-detail-error"].hidden = true;
  elements["task-detail-error"].setAttribute("role", "alert");
  elements["task-detail-error"].classList.add("form-error");
  elements["task-detail-content"].hidden = true;
  elements["task-action-ready"].type = "button";
  elements["task-action-ready"].hidden = true;
  elements["task-action-resolve"].type = "button";
  elements["task-action-resolve"].hidden = true;
  elements["task-action-delete"].type = "button";
  elements["task-action-message"].hidden = true;
  elements["task-action-message"].setAttribute("role", "status");
  elements["task-brief-heading"].textContent = options.locale === "es" ? "Brief congelado" : "Frozen brief";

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
    if (path.startsWith("/api/artifacts/")) return jsonResponse({ artifacts: [] });
    if (path.startsWith("/api/tasks/")) return jsonResponse({ tasks: [] });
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

    emitRaw(data) {
      if (this.onmessage !== null) this.onmessage({ data });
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
  const originalCreateElement = document.createElement.bind(document);
  document.createElement = (tag) => {
    const element = originalCreateElement(tag);
    const originalAddEventListener = element.addEventListener.bind(element);
    element.addEventListener = (type, listener) => {
      originalAddEventListener(type, listener);
      if (type !== "click" || !element.className.split(/\s+/).includes("inline-confirm-confirm")) return;
      queueMicrotask(() => {
        if (element.disabled) return;
        let box = element;
        while (box !== null && box !== undefined && !box.classList.contains("inline-confirm")) {
          box = box.parentNode;
        }
        const message = box?.querySelector(".inline-confirm-message")?.textContent ?? "";
        confirmCalls.push(message);
        if (options.autoConfirmInline === false) return;
        const decision = typeof options.confirm === "function"
          ? Boolean(options.confirm(message))
          : options.confirm !== false;
        if (decision) element.click();
        else box?.querySelector(".inline-confirm-cancel")?.click();
      });
    };
    return element;
  };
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
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
  };
  globalThis.document = document;
  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = fetchStub;
  globalThis.window = windowStub;
  if (options.storage !== undefined) {
    windowStub.localStorage = options.storage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: options.storage,
    });
  }
  if (typeof options.maxTouchPoints === "number" || options.clipboard !== undefined) {
    const navigatorStub = {};
    if (typeof options.maxTouchPoints === "number") navigatorStub.maxTouchPoints = options.maxTouchPoints;
    if (options.clipboard !== undefined) navigatorStub.clipboard = options.clipboard;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: navigatorStub,
    });
  }
  t.after(() => {
    locationStub.href = "http://localhost/";
    for (const listener of windowListeners.get("popstate") ?? []) listener({});
    globalThis.document = previous.document;
    globalThis.EventSource = previous.EventSource;
    globalThis.fetch = previous.fetch;
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
    if (previous.navigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", previous.navigator);
    if (previous.localStorage === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", previous.localStorage);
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

  openPaletteWithSlash(chat);
  await flush();
  const palette = paletteOf(chat).results.textContent;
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
  const roles = collectElements(chat.elements.messages, (element) => element.classList.contains("message-role"));
  assert.deepEqual(roles.map((element) => element.textContent), ["You", "Pi", "Tool"]);
  assert.ok(roles.every((element) => element.classList.contains("sr-only")), "role labels stay accessible but visually hidden");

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
  const roles = collectElements(chat.elements.messages, (element) => element.classList.contains("message-role"));
  assert.deepEqual(roles.map((element) => element.textContent), ["Vos", "Pi", "Herramienta"]);
  assert.ok(roles.every((element) => element.classList.contains("sr-only")), "role labels stay accessible but visually hidden");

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

for (const locale of ["es", "en"]) {
  test(`chat client formats decimals with the ${locale} locale for context tokens, tool durations, and artifact sizes`, { timeout: 20_000 }, async (t) => {
    const snapshot = {
      summary: { id: "chat-a", title: "Chat A", busy: false },
      messages: [],
      context: { tokens: 1_500_000, contextWindow: 2_000_000, percent: 75 },
    };
    const chat = await mountChat(t, {
      sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
      locale,
      fetch: async (path) => {
        if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
        if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
        if (path === "/api/artifacts/chat-a") {
          return jsonResponse({
            artifacts: [
              { name: "small.md", size: 1536, mtimeMs: 1000, kind: "markdown" },
              { name: "large.txt", size: 1_572_864, mtimeMs: 1001, kind: "text" },
              { name: "tiny.txt", size: 17, mtimeMs: 1002, kind: "text" },
            ],
          });
        }
        return undefined;
      },
    });
    chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
    await flush(20);
    assert.equal(
      chat.elements["context-usage"].textContent,
      locale === "es" ? "Contexto 75% · 1,5M/2M" : "Context 75% · 1.5M/2M",
    );

    const [events] = chat.eventSources;
    events.emit({
      type: "tool",
      chatId: "chat-a",
      toolCallId: "tool-decimal",
      name: "bash",
      status: "done",
      args: "ls",
      output: "ok",
      durationMs: 1200,
    });
    await flush();
    const card = chat.elements.messages.querySelector(".tool-card");
    assert.equal(
      card.querySelector(".tool-status")?.textContent,
      locale === "es" ? "Listo · 1,2s" : "Done · 1.2s",
    );

    chat.elements["artifacts-toggle"].click();
    await flush(20);
    const artifactLabels = chat.elements["artifacts-list"].querySelectorAll(".artifact-meta")
      .map((element) => element.textContent);
    const decimal = locale === "es" ? "," : ".";
    assert.ok(artifactLabels.some((text) => text.startsWith(`1${decimal}5 KiB`)), `localized KiB for ${locale}`);
    assert.ok(artifactLabels.some((text) => text.startsWith(`1${decimal}5 MiB`)), `localized MiB for ${locale}`);
    assert.ok(artifactLabels.some((text) => text.startsWith("17 B")), "small byte sizes stay integers");
  });
}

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

test("clipboard paste attaches files and items only from the prompt input", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const input = chat.elements["prompt-input"];
  const fileInput = chat.elements["file-input"];
  const first = makeAttachmentFile("", { type: "image/png", text: "first" });
  const itemOnly = makeAttachmentFile("item.png", { type: "image/png", text: "item" });

  const textPaste = input.dispatchEvent("paste", {
    clipboardData: { files: [], items: [{ kind: "string", getAsFile: () => first }] },
  });
  assert.equal(textPaste.defaultPrevented, false, "non-file paste leaves browser text handling intact");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 0);

  const filePaste = input.dispatchEvent("paste", {
    clipboardData: {
      files: [first],
      items: [{ kind: "file", getAsFile: () => itemOnly }],
    },
  });
  assert.equal(filePaste.defaultPrevented, true, "file paste is intercepted");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  assert.equal(chat.elements.attachments.children[0].children[0].textContent, "pasted-image-1.png");

  const itemPaste = input.dispatchEvent("paste", {
    clipboardData: {
      files: [],
      items: [
        { kind: "file", getAsFile: () => null },
        { kind: "file", getAsFile: () => itemOnly },
      ],
    },
  });
  assert.equal(itemPaste.defaultPrevented, true);
  await flush();
  assert.equal(chat.elements.attachments.children.length, 2);
  assert.equal(chat.elements.attachments.children[1].children[0].textContent, "item.png");

  const otherScope = fileInput.dispatchEvent("paste", {
    clipboardData: { files: [itemOnly], items: [] },
  });
  assert.equal(otherScope.defaultPrevented, false, "paste handling is scoped to the prompt input");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 2);
});

test("attachment ingestion preserves order, isolates empty and failed reads, and makes names unique", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const input = chat.elements["file-input"];
  const empty = makeAttachmentFile("zero.txt", { size: 0, text: "" });
  const first = makeAttachmentFile("same.txt", { text: "one" });
  const duplicate = makeAttachmentFile("same.txt", { text: "two" });
  const broken = makeAttachmentFile("broken.txt", {
    arrayBuffer: async () => { throw new Error("read failed"); },
  });
  input.files = [empty, first, broken, duplicate];
  input.dispatchEvent("change");
  await flush(20);

  const names = chat.elements.attachments.children.map((chip) => chip.children[0].textContent);
  assert.deepEqual(names, ["same.txt", "same-2.txt"]);
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "\"zero.txt\" is empty.");
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");

  while (chat.elements.attachments.children.length > 0) {
    chat.elements.attachments.children[0].children[1].click();
  }
  const onlyBroken = makeAttachmentFile("missing.txt", {
    arrayBuffer: async () => { throw new Error("read failed"); },
  });
  const good = makeAttachmentFile("kept.txt", { text: "kept" });
  input.files = [onlyBroken, good];
  input.dispatchEvent("change");
  await flush(20);
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["kept.txt"],
  );
  assert.equal(chat.elements["composer-error"].textContent, "Could not read \"missing.txt\".");
});

test("queued attachment batches respect count, per-file, and total budgets", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const input = chat.elements["file-input"];
  const gate = deferred();
  const slowBatch = Array.from({ length: 6 }, (_, index) => makeAttachmentFile(`slow-${index}.txt`, {
    arrayBuffer: async () => {
      await gate.promise;
      return new ArrayBuffer(1);
    },
  }));
  input.files = slowBatch;
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true");
  assert.equal(chat.elements.attachments.children.length, 0);

  const secondBatch = Array.from({ length: 6 }, (_, index) => makeAttachmentFile(`fast-${index}.txt`));
  input.files = secondBatch;
  input.dispatchEvent("change");
  gate.resolve();
  await flush(40);
  const names = chat.elements.attachments.children.map((chip) => chip.children[0].textContent);
  assert.equal(names.length, 10);
  assert.deepEqual(names.slice(0, 6), ["slow-0.txt", "slow-1.txt", "slow-2.txt", "slow-3.txt", "slow-4.txt", "slow-5.txt"]);
  assert.deepEqual(names.slice(6), ["fast-0.txt", "fast-1.txt", "fast-2.txt", "fast-3.txt"]);
  assert.equal(chat.elements["composer-error"].textContent, "At most 10 attachments.");
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");

  while (chat.elements.attachments.children.length > 0) {
    chat.elements.attachments.children[0].children[1].click();
  }
  const eightMiB = (name) => makeAttachmentFile(name, { size: 8 * 1024 * 1024, text: "x" });
  input.files = [eightMiB("a.bin"), eightMiB("b.bin"), eightMiB("c.bin")];
  input.dispatchEvent("change");
  await flush();
  input.files = [eightMiB("d.bin"), makeAttachmentFile("more.bin", { size: 1 })];
  input.dispatchEvent("change");
  await flush(20);
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["a.bin", "b.bin", "c.bin"],
  );
  assert.equal(chat.elements["composer-error"].textContent, "Attachments exceed 25 MiB total.");
});

test("submitting drains slow attachment reads once and snapshots the prompt", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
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
  const input = chat.elements["file-input"];
  const slow = makeAttachmentFile("slow.txt", {
    text: "slow content",
    arrayBuffer: async () => {
      await gate.promise;
      return new TextEncoder().encode("slow content").buffer;
    },
  });
  input.files = [slow];
  input.dispatchEvent("change");
  chat.elements["prompt-input"].value = "hello";
  chat.elements["prompt-form"].requestSubmit();
  chat.elements["prompt-form"].requestSubmit();
  const pending = chat.elements.messages.querySelector(".message-pending");
  assert.ok(pending !== null, "optimistic bubble renders before attachment drain");
  assert.ok(pending.querySelector(".message-text").textContent.includes("hello"));
  assert.equal(chat.elements["prompt-input"].value, "");
  await flush();
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length,
    0,
    "submit waits for attachment ingestion",
  );
  gate.resolve();
  await flush(30);
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length,
    1,
    "duplicate submits during draining are ignored",
  );
  const pendingAfterDrain = chat.elements.messages.querySelector(".message-pending");
  assert.ok(pendingAfterDrain.querySelector(".message-text").textContent.includes("slow.txt"));
  assert.equal(promptBody.text, "hello");
  assert.equal(promptBody.attachments.length, 1);
  assert.equal(promptBody.attachments[0].name, "slow.txt");
  assert.equal(promptBody.attachments[0].mimeType, "text/plain");
  assert.equal(promptBody.attachments[0].data, Buffer.from("slow content").toString("base64"));
  assert.equal(chat.elements.attachments.children.length, 0);
});

test("busy chats ignore paste, drop, and input attachment ingestion", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-busy", title: "Busy Chat", busy: true }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-busy?limit=30") {
        return jsonResponse({ summary: { id: "chat-busy", title: "Busy Chat", busy: true }, messages: [] });
      }
      if (path === "/api/sessions/chat-busy/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chat.elements["file-input"].disabled, true);
  const file = makeAttachmentFile("ignored.txt");

  const paste = chat.elements["prompt-input"].dispatchEvent("paste", {
    clipboardData: { files: [file], items: [] },
  });
  assert.equal(paste.defaultPrevented, true);
  const drop = chat.elements["prompt-form"].dispatchEvent("drop", {
    dataTransfer: { files: [file] },
  });
  assert.equal(drop.defaultPrevented, true);
  assert.equal(chat.elements["prompt-form"].classList.contains("dragging"), false);
  const input = chat.elements["file-input"];
  input.value = "ignored.txt";
  input.files = [file];
  input.dispatchEvent("change");
  assert.equal(input.value, "");
  await flush(20);
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements["composer-error"].hidden, true);
});

test("switching chats keeps attachment ingestion state per chat and restores it on return", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
    ],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const rows = chat.elements["session-list"].querySelectorAll(".session-item");
  rows[0].click();
  await flush();
  const stale = makeAttachmentFile("stale.txt", {
    arrayBuffer: async () => {
      await gate.promise;
      return new ArrayBuffer(1);
    },
  });
  const input = chat.elements["file-input"];
  input.files = [stale];
  input.dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");
  assert.equal(chat.elements.attachments.children.length, 0);

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true", "chat A keeps its in-flight ingestion");
  gate.resolve();
  await flush(20);
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["stale.txt"],
  );
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(chat.elements.attachments.children.length, 0);
  input.files = [makeAttachmentFile("fresh.txt")];
  input.dispatchEvent("change");
  await flush();
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["fresh.txt"],
  );
});

test("attachment chips remove by reference, restore focus, and label the targeted file", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, { sessions: [] });
  const input = chat.elements["file-input"];
  input.files = [
    makeAttachmentFile("first.txt"),
    makeAttachmentFile("second.txt"),
    makeAttachmentFile("third.txt"),
  ];
  input.dispatchEvent("change");
  await flush();

  let chips = chat.elements.attachments.children;
  assert.equal(chips.length, 3);
  const middleRemove = chips[1].children[1];
  assert.equal(middleRemove.getAttribute("aria-label"), "Remove attachment second.txt");
  assert.equal(middleRemove.title, "Remove attachment second.txt");
  middleRemove.click();
  await flush();
  chips = chat.elements.attachments.children;
  assert.deepEqual(chips.map((chip) => chip.children[0].textContent), ["first.txt", "third.txt"]);
  assert.equal(chat.document.activeElement, chips[1].children[1], "focus moves to the next remove control");

  chips[0].children[1].click();
  await flush();
  chips = chat.elements.attachments.children;
  assert.deepEqual(chips.map((chip) => chip.children[0].textContent), ["third.txt"]);
  assert.equal(chat.document.activeElement, chips[0].children[1]);

  chips[0].children[1].click();
  await flush();
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements.attachments.hidden, true);
  assert.equal(chat.document.activeElement, chat.elements["prompt-input"]);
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
  const copyButton = assistant.querySelector("button.code-copy");
  assert.ok(copyButton);
  assert.equal(copyButton.getAttribute("type"), "button");
  assert.equal(copyButton.textContent, "Copy");
  assert.equal(copyButton.getAttribute("aria-label"), "Copy");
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

async function mountAssistantMarkdownChat(t, markdown, options = {}) {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [{ id: "assistant-markdown", role: "assistant", text: markdown }],
  };
  const chat = await mountChat(t, {
    ...options,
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
  return { chat, assistant };
}

test("Markdown code copy controls copy raw code with transient feedback and ignore clipboard failures", { timeout: 20_000 }, async (t) => {
  const rawCode = ["const a = 1 < 2;", "console.log(`value: ${a}`);"].join("\n");
  const markdown = ["```ts", rawCode, "```"].join("\n");
  const writes = [];
  let rejectWrite = false;
  const { assistant } = await mountAssistantMarkdownChat(t, markdown, {
    locale: "en",
    clipboard: {
      writeText: async (text) => {
        writes.push(text);
        if (rejectWrite) throw new Error("clipboard denied");
      },
    },
  });
  const block = assistant.querySelector(".code-block");
  assert.ok(block);
  assert.equal(block.querySelector("pre")?.textContent, rawCode);
  const copy = assistant.querySelector("button.code-copy");
  assert.ok(copy);
  assert.equal(copy.getAttribute("type"), "button");
  assert.equal(copy.textContent, "Copy");
  assert.equal(copy.getAttribute("aria-label"), "Copy");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  copy.click();
  await flush();
  assert.deepEqual(writes, [rawCode], "clipboard receives exactly the raw code text");
  assert.equal(copy.textContent, "Copied");
  assert.equal(copy.getAttribute("aria-label"), "Copied");
  t.mock.timers.tick(1399);
  await flush();
  assert.equal(copy.textContent, "Copied");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(copy.textContent, "Copy");
  assert.equal(copy.getAttribute("aria-label"), "Copy");

  rejectWrite = true;
  copy.click();
  await flush();
  assert.equal(writes.length, 2);
  assert.equal(copy.textContent, "Copy", "clipboard rejection leaves the label unchanged");
  assert.equal(copy.getAttribute("aria-label"), "Copy");

  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  copy.click();
  await flush();
  assert.equal(writes.length, 2, "missing clipboard API is a no-op without throwing");
  assert.equal(copy.textContent, "Copy");

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => { writes.push(text); } } },
  });
  rejectWrite = false;
  copy.click();
  await flush();
  assert.equal(copy.textContent, "Copied");
  copy.remove();
  t.mock.timers.tick(1400);
  await flush();
  assert.equal(copy.textContent, "Copied", "detached control skips feedback cleanup");
});

test("Markdown code copy controls use localized labels from the page locale", { timeout: 20_000 }, async (t) => {
  const markdown = ["```js", "let n = 1;", "```"].join("\n");
  const writes = [];
  const { assistant } = await mountAssistantMarkdownChat(t, markdown, {
    locale: "es",
    clipboard: { writeText: async (text) => { writes.push(text); } },
  });
  const copy = assistant.querySelector("button.code-copy");
  assert.ok(copy);
  assert.equal(copy.textContent, "Copiar");
  assert.equal(copy.getAttribute("aria-label"), "Copiar");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  copy.click();
  await flush();
  assert.deepEqual(writes, ["let n = 1;"]);
  assert.equal(copy.textContent, "Copiado");
  t.mock.timers.tick(1400);
  await flush();
  assert.equal(copy.textContent, "Copiar");
});

test("rendered text excludes copy controls using browser-like childNodes without .text", async () => {
  const { textWithoutCopyControls } = await createJiti(import.meta.url).import(resolve("web/lib/markdown.ts"));
  const textNode = (value) => ({ nodeType: 3, textContent: value });
  const elementNode = (tagName, className, childNodes) => ({
    nodeType: 1,
    tagName,
    className: className ?? "",
    children: childNodes.filter((child) => typeof child.tagName === "string"),
    childNodes,
    textContent: childNodes.map((child) => child.textContent).join(""),
  });

  const userMessage = elementNode("DIV", "message-text", [textNode("live follow-up")]);
  assert.equal(textWithoutCopyControls(userMessage), "live follow-up");

  const copyButton = elementNode("BUTTON", "code-copy", [textNode("Copy")]);
  const language = elementNode("SPAN", "code-lang", [textNode("ts")]);
  const header = elementNode("DIV", "code-header", [language, copyButton]);
  const code = elementNode("CODE", "", [textNode("const x = 1;")]);
  const pre = elementNode("PRE", "", [code]);
  const codeBlock = elementNode("DIV", "code-block", [header, pre]);
  const paragraph = elementNode("P", "", [textNode("live "), textNode("follow-up")]);
  const assistantMessage = elementNode("DIV", "message-text", [paragraph, codeBlock]);
  const assistantText = textWithoutCopyControls(assistantMessage);
  assert.equal(assistantText, ["live follow-up", "ts", "const x = 1;"].join(""));
  assert.ok(!assistantText.includes("Copy"));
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

test("commands load lazily when the palette opens with per-chat caching, in-flight dedupe, and retry after failure", { timeout: 20_000 }, async (t) => {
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
  const palette = paletteOf(chat);
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "initial palette");

  const input = chat.elements["prompt-input"];
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(chatACommandsCalls, 1, "typing slash triggers the first lazy commands request");
  assert.equal(palette.overlay.hidden, false, "the palette opens on slash input");
  assert.equal(palette.input.value, "/", "the palette receives the slash query");
  assert.equal(input.value, "", "the composer draft clears the slash safely");
  assert.equal(chat.document.activeElement, palette.input, "palette search receives focus");
  assert.ok(!palette.results.textContent.includes("cmd-a"), "failed commands do not render");

  palette.input.value = "/";
  palette.input.dispatchEvent("input");
  await flush();
  assert.equal(chatACommandsCalls, 2, "commands failures are not cached and retry is allowed");
  assert.ok(palette.results.textContent.includes("cmd-a"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "retried commands");

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(chatBCommandsCalls, 0, "switching chats must not eagerly fetch commands");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "chat switch");
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(chatBCommandsCalls, 1);
  assert.ok(palette.results.textContent.includes("cmd-b"));
  assert.ok(!palette.results.textContent.includes("cmd-a"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "chat B commands");

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(chatACommandsCalls, 2, "cached commands are reused per chat");
  assert.ok(palette.results.textContent.includes("cmd-a"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "cached chat A commands");
  assert.equal(chatBCommandsCalls, 1);
});

test("command palette renders grouped Pi commands, pi-kit catalog, client actions, session and action groups with filtering and ranking", { timeout: 20_000 }, async (t) => {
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
      if (path.startsWith("/api/sessions?q=")) {
        return jsonResponse({ sessions: [{ id: "chat-search", title: "Search Result", busy: false }], nextCursor: null });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(commandCalls, 0, "selecting a chat does not request commands");

  chat.dispatchDocumentEvent("keydown", { key: "k", ctrlKey: true });
  await flush();
  assert.equal(commandCalls, 1, "Ctrl+K opens the palette and loads commands lazily");
  assert.equal(palette.overlay.hidden, false);
  assert.equal(palette.input.value, "");
  const groups = palette.results.querySelectorAll(".palette-group-label").map((node) => node.textContent);
  assert.ok(groups.includes("Sessions"));
  assert.ok(groups.includes("Commands"));
  assert.ok(groups.includes("Actions"));
  assert.ok(palette.results.textContent.includes("Chat A"));
  assert.ok(palette.results.textContent.includes("New chat"));
  assert.ok(palette.results.textContent.includes("Clear draft and attachments"));
  assert.ok(palette.results.textContent.includes("Open notifications"));
  assert.ok(palette.results.textContent.includes("Open operations"));
  assert.ok(palette.results.textContent.includes("Compact context"));
  const options = paletteOptions(chat);
  const labels = options.map((option) => option.querySelector(".slash-name").textContent);
  for (const label of [
    "/pi-kit", "/pi-kit-status", "/skill:testing",
    "/pi-kit status", "/pi-kit doctor", "/pi-kit memory status",
    "/pi-kit dream", "/pi-kit backup", "/pi-kit start", "/pi-kit stop",
    "/pi-kit restart", "/pi-kit update", "/nuevo", "/idioma", "/limpiar",
  ]) {
    assert.ok(labels.includes(label), `palette should list ${label}`);
  }
  assert.ok(!labels.includes("/pi-kit rotate-secrets"), "host-only rotate-secrets stays hidden");
  assert.ok(!labels.includes("/pi-kit service install"), "host-oriented service install stays hidden");
  const optionText = palette.results.textContent;
  assert.match(optionText, /\[--recover-lock\]/);
  assert.match(optionText, /\[path\]/);
  assert.match(optionText, /\[--tunnel\]/);
  const sourceCounts = options.reduce((counts, option) => {
    const source = option.querySelector(".slash-source").textContent;
    counts[source] = (counts[source] ?? 0) + 1;
    return counts;
  }, {});
  assert.equal(sourceCounts.extension, 1);
  assert.equal(sourceCounts.prompt, 1);
  assert.equal(sourceCounts.skill, 12);
  assert.equal(sourceCounts["pi-kit"], 9);
  assert.equal(sourceCounts.web, 3);

  palette.input.value = "/skill:";
  palette.input.dispatchEvent("input");
  await flush();
  const skillOptions = paletteOptions(chat);
  assert.equal(skillOptions.length, 12);
  assert.ok(skillOptions.every((option) => option.querySelector(".slash-source").textContent === "skill"));

  palette.input.value = "/testing";
  palette.input.dispatchEvent("input");
  await flush();
  assert.deepEqual(
    paletteOptions(chat).map((option) => option.querySelector(".slash-name").textContent),
    ["/skill:testing", "/skill:quality-gates"],
    "bare skill-name match ranks before description matches",
  );

  palette.input.value = "/";
  palette.input.dispatchEvent("input");
  await flush();
  assert.equal(paletteOptions(chat).length, 26, "14 Pi commands + 9 pi-kit catalog + 3 client slash actions");
  assert.equal(commandCalls, 1, "reopening or filtering reuses cached commands");

  palette.input.value = "plain prompt";
  palette.input.dispatchEvent("input");
  await delay(120);
  assert.equal(
    chat.fetchCalls.filter((call) => call.path.startsWith("/api/sessions?")).length,
    0,
    "palette session search is debounced",
  );
  await delay(140);
  await flush();
  assert.ok(palette.results.textContent.includes("Send message to current chat"));
  assert.ok(palette.results.textContent.includes("plain prompt"));
  assert.ok(palette.results.textContent.includes("Search Result"), "server /api/sessions search results feed the Sessions group");
  assert.equal(chat.fetchCalls.filter((call) => call.path.startsWith("/api/sessions?")).length, 1, "plain search uses debounced /api/sessions search");
  assert.equal(commandCalls, 1);
});

test("command palette supports button/Ctrl+K/slash triggers, filtering, keyboard navigation, Escape/overlay/close, focus trap and return, and missing scrollIntoView", { timeout: 20_000 }, async (t) => {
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
  const palette = paletteOf(chat);
  const input = chat.elements["prompt-input"];
  const promptRequests = () => chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  input.focus();
  const opened = chat.dispatchDocumentEvent("keydown", { key: "K", metaKey: true });
  assert.equal(opened.defaultPrevented, true);
  await flush();
  assert.equal(palette.overlay.hidden, false);
  assert.equal(palette.input.value, "");
  assert.equal(chat.document.activeElement, palette.input);
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "Ctrl+K palette");

  const shiftTab = chat.dispatchDocumentEvent("keydown", { key: "Tab", shiftKey: true });
  assert.equal(shiftTab.defaultPrevented, true);
  assert.equal(chat.document.activeElement, palette.close, "Shift+Tab wraps from palette input to the close button");
  const tab = chat.dispatchDocumentEvent("keydown", { key: "Tab" });
  assert.equal(tab.defaultPrevented, true);
  assert.equal(chat.document.activeElement, palette.input, "Tab wraps from close button back to palette input");

  const escape = chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "document Escape");
  assert.equal(chat.document.activeElement, input, "closing returns focus to the opener");

  palette.openButton.focus();
  palette.openButton.click();
  await flush();
  assert.equal(palette.overlay.hidden, false);
  assert.equal(palette.input.value, "/", "the composer slash button opens command mode");
  assert.equal(chat.document.activeElement, palette.input);
  palette.close.click();
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "close button");
  assert.equal(chat.document.activeElement, palette.openButton, "close button returns focus to the slash button");

  palette.openButton.click();
  await flush();
  palette.overlay.dispatchEvent("click", { target: palette.overlay });
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "overlay click");
  assert.equal(chat.document.activeElement, palette.openButton);

  input.focus();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(input.value, "");
  assert.equal(palette.input.value, "/");
  assert.equal(palette.overlay.hidden, false);
  const down = palette.input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(down.defaultPrevented, true);
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 1, "ArrowDown navigation");
  palette.input.dispatchEvent("keydown", { key: "End" });
  const last = paletteOptions(chat).at(-1);
  assert.equal(last.getAttribute("aria-selected"), "true");
  palette.input.dispatchEvent("keydown", { key: "Home" });
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "Home navigation");
  for (const option of paletteOptions(chat)) option.scrollIntoView = undefined;
  palette.input.dispatchEvent("keydown", { key: "ArrowDown" });
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 1, "ArrowDown without scrollIntoView");
  palette.input.value = "/pi-kit-status";
  palette.input.dispatchEvent("input");
  await flush();
  const statusOption = optionByLabel(chat, "/pi-kit-status");
  assert.ok(statusOption);
  statusOption.click();
  assert.equal(input.value, "/pi-kit-status ");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "click insert");
  assert.equal(chat.document.activeElement, input);
  assert.equal(promptRequests(), 0, "inserting a command fills the composer without submitting");
});

test("command palette insert vs execute semantics preserve drafts, insert lifecycle commands, and send safe /pi-kit subcommands directly", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const promptBodies = [];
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
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true, disposition: "handled" });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  const input = chat.elements["prompt-input"];
  const promptRequests = () => chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  input.value = "my draft";
  input.dispatchEvent("input");
  palette.openButton.click();
  await flush();
  palette.input.value = "/pi-kit start";
  palette.input.dispatchEvent("input");
  await flush();
  const startOption = optionByLabel(chat, "/pi-kit start");
  assert.ok(startOption);
  startOption.click();
  assert.equal(input.value, "my draft /pi-kit start ", "palette insert preserves an existing composer draft");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "insert lifecycle command");
  assert.equal(promptRequests(), 0);
  input.value = "/pi-kit start --tunnel";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptBodies.length, 1);
  assert.equal(promptBodies[0].text, "/pi-kit start --tunnel");

  input.value = "keep draft";
  input.dispatchEvent("input");
  palette.openButton.click();
  await flush();
  palette.input.value = "/pi-kit dream";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "/pi-kit dream").click();
  assert.equal(input.value, "keep draft /pi-kit dream ");
  assert.equal(promptRequests(), 1, "dream only inserts until the operator submits flags");

  input.value = "keep draft";
  input.dispatchEvent("input");
  for (const command of ["/pi-kit status", "/pi-kit doctor", "/pi-kit memory status"]) {
    palette.openButton.click();
    await flush();
    palette.input.value = command;
    palette.input.dispatchEvent("input");
    await flush();
    const option = optionByLabel(chat, command);
    assert.ok(option, `catalog entry ${command}`);
    option.click();
    await flush();
    assertPaletteClosedAria(palette.input, palette.overlay, palette.results, `execute ${command}`);
    assert.equal(chat.document.activeElement, input, `${command} returns focus to the composer`);
  }
  await flush();
  assert.deepEqual(
    promptBodies.slice(1).map((body) => body.text),
    ["/pi-kit status", "/pi-kit doctor", "/pi-kit memory status"],
  );
  assert.equal(input.value, "keep draft", "direct palette commands preserve the composer draft");

  palette.openButton.click();
  await flush();
  palette.input.value = "hello via palette";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Send message to current chat").click();
  await flush();
  assert.equal(promptBodies.at(-1).text, "hello via palette");
  assert.equal(input.value, "keep draft", "send-message entry preserves the composer draft");
  assert.equal(chat.document.activeElement, input, "send-message returns focus to the composer");

  palette.openButton.click();
  await flush();
  palette.input.value = "/pi-kit-status";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "/pi-kit-status").click();
  assert.equal(input.value, "keep draft /pi-kit-status ", "loaded Pi commands insert text preserving the draft");
  assert.equal(promptBodies.length, 5, "inserting a Pi command never sends a prompt");
});

test("command palette actions clear drafts, switch locale, focus, scroll, navigate, compact, and manage sessions", { timeout: 20_000 }, async (t) => {
  const chatA = { id: "chat-a", title: "Chat A", busy: false };
  const chatB = { id: "chat-b", title: "Chat B", busy: false };
  const chatNew = { id: "chat-new", title: "New chat", busy: false };
  let sessions = [chatA, chatB];
  const promptBodies = [];
  const compactBodies = [];
  const deleteCalls = [];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        sessions = [chatNew, ...sessions];
        return jsonResponse({ session: chatNew });
      }
      if (path === "/api/sessions/chat-a/compact" && method === "POST") {
        compactBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true }, true, 202);
      }
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: chatA, messages: [{ id: "m1", role: "assistant", text: "hello" }] });
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse({ summary: chatB, messages: [] });
      if (path === "/api/sessions/chat-new?limit=30") return jsonResponse({ summary: chatNew, messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path.endsWith("/prompt")) {
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true, disposition: "handled" });
      }
      if (path === "/api/sessions/chat-b" && method === "DELETE") {
        deleteCalls.push(path);
        sessions = sessions.filter((session) => session.id !== "chat-b");
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  const input = chat.elements["prompt-input"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  input.value = "clear me";
  input.dispatchEvent("input");
  chat.elements["file-input"].files = [new File(["x"], "clear.txt", { type: "text/plain" })];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  palette.openButton.click();
  await flush();
  palette.input.value = "clear draft";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Clear draft and attachments").click();
  assert.equal(input.value, "");
  assert.equal(chat.elements.attachments.children.length, 0);

  const localeBefore = chat.elements["locale-switch"].value;
  palette.openButton.click();
  await flush();
  palette.input.value = "change language";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Change language").click();
  assert.notEqual(chat.elements["locale-switch"].value, localeBefore);
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "language action");

  palette.openButton.click();
  await flush();
  palette.input.value = "focus composer";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Focus composer").click();
  assert.equal(chat.document.activeElement, input);

  chat.elements.messages.scrollHeight = 500;
  chat.elements.messages.scrollTop = 0;
  palette.openButton.click();
  await flush();
  palette.input.value = "last message";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Go to last message").click();
  assert.equal(chat.elements.messages.scrollTop, 500);

  palette.openButton.click();
  await flush();
  palette.input.value = "notifications";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Open notifications").click();
  assert.match(chat.locationStub.href, /\/notifications$/);
  chat.locationStub.href = "http://localhost/";
  palette.openButton.click();
  await flush();
  palette.input.value = "operations";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Open operations").click();
  assert.match(chat.locationStub.href, /\/operations$/);
  chat.locationStub.href = "http://localhost/";

  palette.openButton.click();
  await flush();
  palette.input.value = "compact context";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Compact context").click();
  await flush();
  assert.equal(compactBodies.length, 1, "compact action calls the compact route once");
  assert.deepEqual(compactBodies[0], {}, "compact action sends the simple no-instructions body");
  assert.equal(promptBodies.length, 0, "compact action never sends a prompt or /pi-kit compact");
  assert.ok(
    chat.fetchCalls.some((call) => call.method === "POST" && call.path === "/api/sessions/chat-a/compact"),
    "compact action uses the session compact route",
  );
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "compact action");

  palette.openButton.click();
  await flush();
  palette.input.value = "Chat B";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Chat B").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-b");
  assert.equal(chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length, 0);

  palette.openButton.click();
  await flush();
  palette.input.value = "rename";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Rename current conversation").click();
  assert.equal(chat.elements["rename-chat-dialog"].open, true, "palette rename opens the rename dialog");
  assert.equal(chat.elements["rename-chat-input"].value, "Chat B", "rename dialog is prefilled with the current title");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "palette rename closes palette");
  const blockedCtrlK = chat.dispatchDocumentEvent("keydown", { key: "k", ctrlKey: true });
  const blockedMetaK = chat.dispatchDocumentEvent("keydown", { key: "k", metaKey: true });
  await flush();
  assert.equal(blockedCtrlK.defaultPrevented, false, "Ctrl+K is suppressed while the rename dialog is open");
  assert.equal(blockedMetaK.defaultPrevented, false, "Cmd+K is suppressed while the rename dialog is open");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "rename dialog blocks palette shortcuts");
  assert.equal(chat.elements["rename-chat-dialog"].open, true);
  chat.elements["rename-chat-cancel"].click();
  assert.equal(chat.elements["rename-chat-dialog"].open, false);
  assert.equal(chat.document.activeElement, input);

  palette.openButton.click();
  await flush();
  palette.input.value = "delete";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Delete current conversation").click();
  await flush();
  assert.equal(deleteCalls.length, 1);
  assert.equal(chat.confirmCalls.length, 1);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");

  palette.openButton.click();
  await flush();
  palette.input.value = "New chat";
  palette.input.dispatchEvent("input");
  await flush();
  const newChatOption = optionByLabel(chat, "New chat");
  assert.ok(newChatOption);
  newChatOption.click();
  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length, 1);
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
  assert.equal(promptBodies.some((body) => body.text === "New chat"), false);
});

test("palette delete maps 409 chat_busy to the localized alert and keeps the chat", { timeout: 20_000 }, async (t) => {
  const session = { id: "chat-a", title: "Chat A", busy: true };
  let deleteCalls = 0;
  const chat = await mountChat(t, {
    sessions: [session],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: session, messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a" && method === "DELETE") {
        deleteCalls += 1;
        return jsonResponse({ code: "chat_busy", message: "busy" }, false, 409);
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  palette.openButton.click();
  await flush();
  palette.input.value = "delete";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Delete current conversation").click();
  await flush();
  assert.equal(deleteCalls, 1);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.equal(chat.elements["session-error"].hidden, false);
  assert.equal(chat.elements["session-error"].textContent, "Stop the active run before deleting this chat.");
});

test("palette delete opens the mobile drawer and renders a focusable confirmation for a chat outside the loaded page", { timeout: 20_000 }, async (t) => {
  const current = { id: "chat-b", title: "Chat B", busy: false };
  let sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  let deleteCalls = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    mobile: true,
    matchMedia: true,
    location: "http://localhost/?chat=chat-b",
    autoConfirmInline: false,
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse({ summary: current, messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-b" && method === "DELETE") {
        deleteCalls += 1;
        sessions = [];
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      return undefined;
    },
  });
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.equal(chat.elements.sidebar.inert, true, "mobile drawer starts closed and inert");
  const palette = paletteOf(chat);
  palette.openButton.click();
  await flush();
  palette.input.value = "delete";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Delete current conversation").click();
  await flush();
  assert.equal(chat.elements.sidebar.dataset.open, "true", "palette delete opens the hidden mobile drawer");
  assert.equal(chat.elements.sidebar.inert, false);
  const cancel = chat.elements["session-list"].querySelector(".inline-confirm-cancel");
  assert.ok(cancel, "an absent session still renders a visible inline confirmation row");
  assert.equal(chat.document.activeElement, cancel, "focus reaches Cancel in the opened drawer");
  assert.equal(deleteCalls, 0);

  cancel.click();
  await flush();
  assert.equal(chat.elements["session-list"].querySelector(".inline-confirm"), null);
  assert.equal(chat.document.activeElement, chat.elements["new-chat"], "cancel falls back to a visible sidebar trigger");
  assert.equal(deleteCalls, 0);
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");

  const drawerEscape = chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(drawerEscape.defaultPrevented, true);
  assert.equal(chat.elements.sidebar.inert, true, "Escape closes the drawer once no confirmation is open");

  palette.openButton.click();
  await flush();
  palette.input.value = "delete";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Delete current conversation").click();
  await flush();
  const confirm = chat.elements["session-list"].querySelector(".inline-confirm-confirm");
  assert.ok(confirm);
  confirm.click();
  await flush(30);
  assert.equal(deleteCalls, 1);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
});

test("client slash actions submit locally unless a loaded Pi command owns the name", { timeout: 20_000 }, async (t) => {
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  const promptBodies = [];
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: created ? [session] : [] });
      if (path === "/api/sessions/chat-new?limit=30") return jsonResponse({ summary: session, messages: [] });
      if (path === "/api/sessions/chat-new/commands") {
        return jsonResponse({ commands: [{ name: "nuevo", description: "Pi nuevo", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-new/prompt") {
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true, disposition: "handled" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "/nuevo";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(createPosts, 1, "/nuevo creates a conversation explicitly without a prompt");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
  assert.equal(promptBodies.length, 0);
  assert.equal(input.value, "");

  chat.elements["file-input"].files = [new File(["x"], "x.txt", { type: "text/plain" })];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  input.value = "/limpiar";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(input.value, "");
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(promptBodies.length, 0);

  input.value = "/idioma";
  chat.elements["prompt-form"].requestSubmit();
  assert.equal(chat.elements["locale-switch"].value, "es");
  assert.equal(promptBodies.length, 0);

  const palette = paletteOf(chat);
  palette.openButton.click();
  await flush();
  const loadedNuevo = optionByLabel(chat, "/nuevo");
  assert.ok(loadedNuevo, "loaded Pi command still renders");
  assert.equal(loadedNuevo.querySelector(".slash-source").textContent, "extension");
  assert.equal(
    paletteOptions(chat).filter((option) => option.querySelector(".slash-name").textContent === "/nuevo").length,
    1,
    "conflicting client action is not duplicated",
  );
  palette.input.dispatchEvent("keydown", { key: "Escape" });
  input.value = "/nuevo";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptBodies.length, 1, "loaded Pi command still submits through the prompt route");
  assert.equal(promptBodies[0].text, "/nuevo");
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
  const palette = paletteOf(chat);

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandsCalls, 1);

  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(palette.overlay.hidden, true, "resync invalidates the in-flight commands request and closes the palette");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "resync closure");
  releaseFirst();
  await flush();
  assert.equal(commandsCalls, 1, "a stale command response must not trigger a duplicate request");
  assert.ok(!palette.results.textContent.includes("stale-cmd"));
  assert.equal(palette.overlay.hidden, true, "a stale command response must not populate the palette");

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandsCalls, 2);
  assert.ok(palette.results.textContent.includes("fresh-cmd"));
  assert.ok(!palette.results.textContent.includes("stale-cmd"));
});

test("reconnect invalidates all cached chat commands and discards pre-reconnect in-flight responses", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
    { id: "chat-c", title: "Chat C", busy: false },
  ];
  let releaseStaleC;
  const staleCGate = new Promise((resolvePromise) => { releaseStaleC = resolvePromise; });
  const commandCalls = { "chat-a": 0, "chat-b": 0, "chat-c": 0 };
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path.endsWith("?limit=30")) {
        const id = path.split("/").pop().split("?")[0];
        const session = sessions.find((item) => item.id === id);
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path.endsWith("/commands")) {
        const id = path.split("/")[3];
        commandCalls[id] += 1;
        const call = commandCalls[id];
        if (id === "chat-c" && call === 1) {
          await staleCGate;
          return jsonResponse({ commands: [{ name: "stale-c", description: "Stale C", source: "extension" }] });
        }
        const label = `${id}-v${call}`;
        return jsonResponse({ commands: [{ name: label, description: label, source: "extension" }] });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  const row = (title) => chat.elements["session-list"].querySelectorAll(".session-item")
    .find((button) => button.textContent === title);

  row("Chat A").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.ok(palette.results.textContent.includes("chat-a-v1"));
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  row("Chat B").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.ok(palette.results.textContent.includes("chat-b-v1"));
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  row("Chat C").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandCalls["chat-a"], 1, "chat A commands were cached before reconnect");
  assert.equal(commandCalls["chat-b"], 1, "chat B commands were cached before reconnect");
  assert.equal(commandCalls["chat-c"], 1, "chat C commands request is in flight before reconnect");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events);
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(palette.overlay.hidden, true, "reconnect resync closes the open palette");
  releaseStaleC();
  await flush();
  assert.equal(commandCalls["chat-c"], 1, "a stale command response does not trigger a duplicate request");
  assert.ok(!palette.results.textContent.includes("stale-c"));

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandCalls["chat-c"], 2);
  assert.ok(palette.results.textContent.includes("chat-c-v2"));
  assert.ok(!palette.results.textContent.includes("stale-c"), "pre-reconnect in-flight response is discarded");
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  row("Chat B").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandCalls["chat-b"], 2, "cached chat B commands are fetched again after reconnect");
  assert.ok(palette.results.textContent.includes("chat-b-v2"));
  assert.ok(!palette.results.textContent.includes("chat-b-v1"));
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  row("Chat A").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandCalls["chat-a"], 2, "cached chat A commands are fetched again after reconnect");
  assert.ok(palette.results.textContent.includes("chat-a-v2"));
  assert.ok(!palette.results.textContent.includes("chat-a-v1"));
});

test("failed reconnect resync closes the open palette and clears its ARIA state immediately", { timeout: 20_000 }, async (t) => {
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
  const palette = paletteOf(chat);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.ok(palette.results.textContent.includes("review"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "open palette before resync");

  snapshotFails = true;
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events);
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "resync snapshot failure");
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
  assert.equal(historyError.textContent, "Something went wrong on the server. Try again.");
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
  assert.equal(historyError.textContent, "Something went wrong on the server. Try again.");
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
  const palette = paletteOf(chat);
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
  assert.equal(palette.overlay.hidden, false);
  assert.equal(input.value, "line one\nline two", "typing slash preserves the composer draft");
  const slashEnter = palette.input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(slashEnter.defaultPrevented, true, "mobile palette Enter still selects a command");
  assert.equal(input.value, "/pi-kit ");
  assert.equal(palette.overlay.hidden, true);
  assert.equal(promptRequests(), 0, "mobile palette Enter must not submit");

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

test("IME composition takes precedence over palette handling while closed-composer composition is ignored", { timeout: 20_000 }, async (t) => {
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
  const palette = paletteOf(chat);
  const promptRequests = () => chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(palette.overlay.hidden, false);
  assert.equal(input.value, "");
  assert.equal(palette.input.value, "/");
  const initialOptions = paletteOptions(chat);
  assert.equal(initialOptions.length, 26);
  assert.equal(initialOptions[0].getAttribute("aria-selected"), "true");
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "IME initial palette");
  const initialActiveId = palette.input.getAttribute("aria-activedescendant");

  for (const [label, event] of [
    ["composing ArrowDown", { key: "ArrowDown", isComposing: true }],
    ["keyCode 229 ArrowUp", { key: "ArrowUp", keyCode: 229 }],
    ["composing Escape", { key: "Escape", isComposing: true }],
    ["keyCode 229 Tab", { key: "Tab", keyCode: 229 }],
    ["composing Enter", { key: "Enter", isComposing: true }],
    ["keyCode 229 Enter", { key: "Enter", keyCode: 229 }],
  ]) {
    const result = palette.input.dispatchEvent("keydown", event);
    assert.equal(result.defaultPrevented, false, `${label} is left to the IME`);
    assert.equal(palette.input.value, "/", `${label} does not insert a command`);
    assert.equal(palette.overlay.hidden, false, `${label} does not hide the palette`);
    assert.equal(paletteOptions(chat).length, 26, `${label} keeps the palette open`);
    assert.equal(paletteOptions(chat)[0].getAttribute("aria-selected"), "true", `${label} does not move selection`);
    assert.equal(palette.input.getAttribute("aria-activedescendant"), initialActiveId, `${label} keeps the active descendant`);
  }
  assert.equal(promptRequests(), 0, "composing palette keys must not submit");
  const docComposing = chat.dispatchDocumentEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(docComposing.defaultPrevented, false, "document composition events are ignored");
  assert.equal(palette.overlay.hidden, false);
  assert.equal(paletteOptions(chat)[0].getAttribute("aria-selected"), "true");

  const arrow = palette.input.dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(arrow.defaultPrevented, true, "non-composing ArrowDown still navigates the palette");
  assert.equal(paletteOptions(chat)[1].getAttribute("aria-selected"), "true");
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 1, "non-composing ArrowDown");
  const plainEscape = palette.input.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(plainEscape.defaultPrevented, true, "non-composing Escape still closes the palette");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "non-composing Escape");

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(palette.overlay.hidden, false);
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "reopened after Escape");
  const enter = palette.input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, true, "non-composing Enter still selects an open palette option");
  assert.equal(input.value, "/pi-kit ");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "non-composing Enter choose");
  assert.equal(promptRequests(), 0, "palette selection must not submit");

  input.value = "composition draft";
  const closedComposing = input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(closedComposing.defaultPrevented, false, "closed-composer composing Enter is ignored");
  const closedKeyCode = input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(closedKeyCode.defaultPrevented, false, "closed-composer keyCode 229 Enter is ignored");
  const closedEnter = input.dispatchEvent("keydown", { key: "Enter" });
  assert.equal(closedEnter.defaultPrevented, true, "closed-composer plain Enter submits");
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

test("double submit on landing shares one chat creation, snapshot, prompt, and row", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        await gate.promise;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  input.value = "hello twice";
  chat.elements["prompt-form"].requestSubmit();
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(createPosts, 1, "double submit starts one POST /api/sessions");
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length,
    1,
  );

  gate.resolve();
  await flush(30);
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length,
    1,
    "no second chat is created",
  );
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length,
    1,
    "the created chat snapshot is selected once",
  );
  const promptCalls = chat.fetchCalls.filter((call) => (
    call.method === "POST" && call.path === "/api/sessions/chat-new/prompt"
  ));
  assert.equal(promptCalls.length, 1);
  assert.deepEqual(promptBody, { text: "hello twice", attachments: [] });
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(chat.historyCalls.length, 1);
  assert.equal(input.value, "");
});

test("double clicking new chat creates and selects one chat with one focus", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        await gate.promise;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      return undefined;
    },
  });

  chat.elements["new-chat"].click();
  chat.elements["new-chat"].click();
  await flush();
  assert.equal(createPosts, 1, "double click starts one POST /api/sessions");
  gate.resolve();
  await flush(30);
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length,
    1,
  );
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length,
    1,
    "one selection snapshot",
  );
  assert.equal(chat.historyCalls.length, 1, "one URL selection");
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
  assert.equal(chat.elements["prompt-input"].focusCount, 1, "prompt focus happens once");
  assert.equal(chat.elements["messages"].querySelector(".message-error"), null);
});

test("slash on landing opens a local palette and creates no chat until submit", { timeout: 20_000 }, async (t) => {
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  let commandsCalls = 0;
  const promptBodies = [];
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") {
        commandsCalls += 1;
        return jsonResponse({
          commands: [{ name: "pi-kit", description: "Operate the runtime", source: "extension" }],
        });
      }
      if (path === "/api/sessions/chat-new/prompt") {
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  const sessionRows = () => chat.elements["session-list"].querySelectorAll(".session-row");
  input.focus();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(createPosts, 0, "slash on landing makes no POST /api/sessions");
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/commands")).length, 0);
  assert.equal(chat.historyCalls.length, 0, "slash on landing writes no chat URL");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), null);
  assert.equal(sessionRows().length, 0, "slash on landing adds no sidebar row");
  assert.equal(palette.overlay.hidden, false, "the palette opens locally on the landing");
  assert.equal(palette.input.value, "/", "typing slash opens command mode");
  assert.equal(input.value, "", "the composer slash is cleared safely");
  assert.equal(chat.document.activeElement, palette.input);
  const landingLabels = paletteOptions(chat).map((option) => option.querySelector(".slash-name").textContent);
  for (const label of ["/idioma", "/limpiar", "/nuevo", "New chat", "Change language", "Open notifications"]) {
    assert.ok(landingLabels.includes(label), `landing palette should include ${label}`);
  }
  const landingGroups = palette.results.querySelectorAll(".palette-group-label").map((node) => node.textContent);
  assert.ok(landingGroups.includes("Sessions"));
  assert.ok(landingGroups.includes("Commands"));
  assert.ok(landingGroups.includes("Actions"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "landing slash palette");

  const escape = palette.input.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "landing Escape");
  assert.equal(chat.document.activeElement, input);
  assert.equal(createPosts, 0, "Escape on the landing creates no chat");

  input.value = "submit after slash";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(40);
  assert.equal(createPosts, 1, "submit on landing creates exactly one chat");
  assert.equal(chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length, 1);
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length, 1);
  assert.equal(promptBodies.length, 1, "submit sends exactly one prompt");
  assert.deepEqual(promptBodies[0], { text: "submit after slash", attachments: [] });
  assert.equal(sessionRows().length, 1);
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "post-submit landing palette");
  assert.equal(input.value, "");

  input.focus();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandsCalls, 1, "commands load only after a chat exists");
  assert.equal(palette.overlay.hidden, false);
  assert.ok(palette.results.textContent.includes("/pi-kit"));
  assert.ok(palette.results.textContent.includes("/pi-kit status"));
});

test("slash on landing, New chat, and submit share one single-flight creation", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  let commandsCalls = 0;
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        await gate.promise;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") {
        commandsCalls += 1;
        return jsonResponse({
          commands: [{ name: "pi-kit", description: "Operate the runtime", source: "extension" }],
        });
      }
      if (path === "/api/sessions/chat-new/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(createPosts, 0, "slash input on landing starts no creation");
  assert.equal(palette.overlay.hidden, false);
  palette.input.dispatchEvent("keydown", { key: "Escape" });
  chat.elements["new-chat"].click();
  await flush();
  assert.equal(createPosts, 1, "New chat starts the single creation");
  input.value = "race prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(createPosts, 1, "submit joins the in-flight New chat creation");
  gate.resolve();
  await flush(40);

  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length,
    1,
  );
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length, 1);
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "POST" && call.path.endsWith("/prompt")).length,
    1,
  );
  assert.deepEqual(promptBody, { text: "race prompt", attachments: [] });
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
  assert.equal(commandsCalls, 0, "creation alone does not load commands");

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandsCalls, 1, "commands load once after the chat exists");
  assert.equal(palette.overlay.hidden, false);
  assert.ok(palette.results.textContent.includes("pi-kit"));
});

test("failed creation resyncs once, preserves draft and attachments, and retries", { timeout: 20_000 }, async (t) => {
  const session = { id: "chat-new", title: "New chat", busy: false };
  let failed = false;
  let created = false;
  let createPosts = 0;
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        if (!failed) {
          failed = true;
          throw new Error("network down");
        }
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  input.value = "keep draft";
  chat.elements["file-input"].files = [new File(["draft"], "note.txt", { type: "text/plain" })];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  const listGetsBefore = chat.fetchCalls.filter((call) => (
    call.method === "GET" && call.path === "/api/sessions"
  )).length;

  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(createPosts, 1);
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "GET" && call.path === "/api/sessions").length,
    listGetsBefore + 1,
    "a failed creation refreshes the session list exactly once",
  );
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length, 0);
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].getAttribute("role"), "alert");
  assert.equal(chat.elements["composer-error"].textContent, "Could not send the message because the connection failed. Try again.");
  assert.equal(input.value, "keep draft");
  assert.equal(chat.elements.attachments.children.length, 1);

  chat.elements["prompt-form"].requestSubmit();
  await flush(40);
  assert.equal(createPosts, 2, "the retry creates a new chat");
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length,
    1,
  );
  const promptCalls = chat.fetchCalls.filter((call) => (
    call.method === "POST" && call.path === "/api/sessions/chat-new/prompt"
  ));
  assert.equal(promptCalls.length, 1);
  assert.equal(promptBody.text, "keep draft");
  assert.equal(promptBody.attachments.length, 1);
  assert.equal(promptBody.attachments[0].name, "note.txt");
  assert.equal(input.value, "");
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
});

test("invalid creation response on landing submit preserves the draft and retries", { timeout: 20_000 }, async (t) => {
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  let commandsCalls = 0;
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        if (createPosts === 1) return jsonResponse({});
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") {
        commandsCalls += 1;
        return jsonResponse({
          commands: [{ name: "pi-kit", description: "Operate the runtime", source: "extension" }],
        });
      }
      if (path === "/api/sessions/chat-new/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(createPosts, 0, "slash input alone does not create a chat");
  assert.equal(palette.overlay.hidden, false);
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  const listGetsBefore = chat.fetchCalls.filter((call) => (
    call.method === "GET" && call.path === "/api/sessions"
  )).length;
  input.value = "invalid draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(createPosts, 1);
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "GET" && call.path === "/api/sessions").length,
    listGetsBefore + 1,
    "invalid creation response triggers one resync",
  );
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/commands")).length, 0);
  assert.equal(commandsCalls, 0);
  assert.equal(input.value, "invalid draft");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "creation failure palette");
  const error = chat.elements["composer-error"];
  assert.equal(error.hidden, false, "creation failure surfaces an accessible error");
  assert.equal(error.getAttribute("role"), "alert");
  assert.equal(error.textContent, "Something went wrong. Try again.");
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length, 0);

  chat.elements["prompt-form"].requestSubmit();
  await flush(40);
  assert.equal(createPosts, 2, "the retry creates a new chat");
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length,
    1,
  );
  assert.deepEqual(promptBody, { text: "invalid draft", attachments: [] });
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
  assert.equal(input.value, "");
  assert.equal(error.hidden, true);

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(commandsCalls, 1);
  assert.equal(palette.overlay.hidden, false);
  assert.ok(palette.results.textContent.includes("pi-kit"));
});

test("callers sharing a failed creation trigger only one resync and then retry", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const session = { id: "chat-new", title: "New chat", busy: false };
  let createPosts = 0;
  let created = false;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        if (createPosts === 1) {
          await gate.promise;
          throw new Error("shared boom");
        }
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  input.value = "shared draft";
  const listGetsBefore = chat.fetchCalls.filter((call) => (
    call.method === "GET" && call.path === "/api/sessions"
  )).length;
  chat.elements["prompt-form"].requestSubmit();
  chat.elements["new-chat"].click();
  await flush();
  assert.equal(createPosts, 1, "submit and new chat share one POST");
  gate.resolve();
  await flush(30);
  assert.equal(
    chat.fetchCalls.filter((call) => call.method === "GET" && call.path === "/api/sessions").length,
    listGetsBefore + 1,
    "two callers share one resync",
  );
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length, 0);
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "Could not send the message because the connection failed. Try again.");
  assert.equal(input.value, "shared draft");
  const messageErrors = chat.elements["messages"].querySelectorAll(".message-error");
  assert.equal(messageErrors.length, 1);
  assert.equal(messageErrors[0].getAttribute("role"), "alert");

  chat.elements["new-chat"].click();
  await flush(40);
  assert.equal(createPosts, 2, "the guard releases for a retry");
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
});

test("slash on landing with existing chats opens the local palette without creating a session and keeps drafts isolated", { timeout: 20_000 }, async (t) => {
  const chatA = { id: "chat-a", title: "Chat A", busy: true };
  let createPosts = 0;
  let commandsCalls = 0;
  const chat = await mountChat(t, {
    sessions: [chatA],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        return jsonResponse({ session: { id: "chat-new", title: "New chat", busy: false } });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: [chatA] });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: chatA,
          messages: [{ id: "m1", role: "assistant", text: "A history" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") {
        commandsCalls += 1;
        return jsonResponse({ commands: [{ name: "cmd-a", description: "A", source: "extension" }] });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  const sessionRows = () => chat.elements["session-list"].querySelectorAll(".session-row");
  input.focus();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(createPosts, 0, "slash on landing creates no session even with existing chats");
  assert.equal(commandsCalls, 0);
  assert.equal(sessionRows().length, 1, "no extra sidebar row is created");
  assert.equal(palette.overlay.hidden, false);
  assert.equal(palette.input.value, "/");
  assert.equal(input.value, "");
  assert.ok(palette.results.textContent.includes("/nuevo"));
  assert.ok(palette.results.textContent.includes("Chat A"), "landing palette includes loaded sessions");
  assert.ok(palette.results.textContent.includes("Change language"), "landing palette includes Actions");
  assert.ok(palette.results.textContent.includes("New chat"), "landing palette includes New conversation");
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "landing slash with existing chats");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), null);
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-a");
  assert.equal(input.value, "", "the landing slash draft does not leak into another chat");
  assert.equal(palette.overlay.hidden, true);
  assert.equal(commandsCalls, 0);

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(input.value, "", "the cleared landing slash draft stays empty on back navigation");
  assert.equal(createPosts, 0);

  openPaletteWithSlash(chat);
  await flush();
  assert.equal(palette.overlay.hidden, false, "typing slash on landing opens the local palette");
  palette.input.value = "/skill";
  palette.input.dispatchEvent("input");
  await flush();
  assert.equal(createPosts, 0);
  assert.equal(commandsCalls, 0);
  assert.ok(!palette.results.textContent.includes("/skill:"), "landing slash mode never lists chat-scoped Pi commands");
  assert.ok(optionByLabel(chat, "Send message to current chat"), "unmatched slash query still offers Send message");
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  input.value = "landing draft";
  input.dispatchEvent("input");
  chat.locationStub.href = "http://localhost/?chat=chat-a";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.equal(input.value, "", "the landing draft stays isolated on forward navigation");

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(input.value, "landing draft", "the landing draft restores after forward/back navigation");
  assert.equal(createPosts, 0);
  assert.equal(sessionRows().length, 1);
});

test("explicit selection during submit creation sends no prompt and preserves the draft", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chatA = { id: "chat-a", title: "Chat A", busy: true };
  const created = { id: "chat-new", title: "New chat", busy: false };
  let isCreated = false;
  let createPosts = 0;
  let newSnapshots = 0;
  const chat = await mountChat(t, {
    sessions: [chatA],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        await gate.promise;
        isCreated = true;
        return jsonResponse({ session: created });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: isCreated ? [created, chatA] : [chatA] });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: chatA,
          messages: [{ id: "m1", role: "user", text: "A message" }],
        });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        newSnapshots += 1;
        return jsonResponse({ summary: created, messages: [] });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  input.value = "keep this draft";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(createPosts, 1);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");

  gate.resolve();
  await flush(40);
  assert.equal(createPosts, 1);
  assert.equal(newSnapshots, 0);
  assert.equal(chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length, 0);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements["messages"].textContent.includes("A message"));
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  assert.equal(chat.elements["cancel-run"].hidden, false);
  assert.equal(input.value, "", "the landing draft does not leak into the selected chat");
  assert.equal(input.focusCount, 0);
  const rows = chat.elements["session-list"].querySelectorAll(".session-row");
  const rowA = rows.find((row) => row.dataset.sessionId === "chat-a");
  const rowNew = rows.find((row) => row.dataset.sessionId === "chat-new");
  assert.ok(rowA !== undefined && rowNew !== undefined);
  assert.equal(rowA.dataset.active, "true");
  assert.equal(rowNew.dataset.active, "false");

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(input.value, "keep this draft", "the landing draft restores on return");
});

test("failed creation does not clear the busy state of a newer selection", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chatA = { id: "chat-a", title: "Chat A", busy: true };
  let createPosts = 0;
  const chat = await mountChat(t, {
    sessions: [chatA],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        await gate.promise;
        throw new Error("late failure");
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: [chatA] });
      }
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: chatA, messages: [] });
      }
      return undefined;
    },
  });

  const input = chat.elements["prompt-input"];
  input.value = "still here";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(createPosts, 1);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");

  gate.resolve();
  await flush(40);
  assert.equal(chat.elements["composer-error"].hidden, true, "the landing failure does not mutate the selected chat");
  assert.equal(input.value, "", "the landing draft does not overwrite the selected chat");
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  assert.equal(chat.elements["cancel-run"].hidden, false);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(input.value, "still here", "the landing draft survives");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "Could not send the message because the connection failed. Try again.");
});

test("existing chat submit renders an optimistic bubble synchronously, dedupes submits, and reconciles user SSE in place", { timeout: 20_000 }, async (t) => {
  let resolvePrompt;
  const promptGate = new Promise((resolvePromise) => { resolvePrompt = resolvePromise; });
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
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
  const form = chat.elements["prompt-form"];
  input.value = "hello optimistic";
  input.dispatchEvent("input");
  input.style.height = "44px";
  form.requestSubmit();
  form.requestSubmit();

  const pending = chat.elements.messages.querySelector(".message-pending");
  assert.ok(pending !== null, "pending bubble renders synchronously");
  assert.equal(pending.dataset.messageId, "pending-1");
  assert.equal(pending.dataset.pendingId, "pending-1");
  assert.equal(pending.getAttribute("aria-busy"), "true");
  const label = pending.querySelector(".message-pending-label");
  assert.ok(label !== null);
  assert.equal(label.textContent, "Sending…");
  assert.ok(pending.querySelector(".message-text").textContent.includes("hello optimistic"));
  assert.equal(input.value, "");
  assert.equal(input.style.height, "auto");
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements.attachments.hidden, true);
  assert.equal(chat.elements["file-input"].value, "");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements["send-prompt"].hidden, true);
  assert.equal(chat.elements["cancel-run"].hidden, false);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");

  await flush();
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length, 1);
  assert.deepEqual(promptBody, { text: "hello optimistic", attachments: [] });
  resolvePrompt();
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events !== undefined);
  events.emit({ type: "message", chatId: "chat-a", message: { id: "m1", role: "user", text: "hello optimistic" } });
  events.emit({ type: "message", chatId: "chat-a", message: { id: "m1", role: "user", text: "hello optimistic" } });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1, "SSE reconciles in place without duplicates");
  const reconciled = chat.elements.messages.querySelector(".message-user");
  assert.equal(reconciled.dataset.messageId, "m1");
  assert.equal(reconciled.classList.contains("message-pending"), false);
  assert.equal(reconciled.getAttribute("aria-busy"), null);
  assert.equal(reconciled.querySelector(".message-pending-label"), null);

  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
});

test("attachment prompts reconcile in place and ignore SSE for other chats", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptBody = JSON.parse(init.body);
        await gate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  chat.elements["file-input"].files = [new File(["attachment"], "note.txt", { type: "text/plain" })];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "see note";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptBody.attachments.length, 1);
  assert.equal(promptBody.attachments[0].name, "note.txt");
  const pending = chat.elements.messages.querySelector(".message-pending");
  assert.ok(pending.querySelector(".message-text").textContent.includes("note.txt"));

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-b", message: { id: "b1", role: "user", text: "see note" } });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1, "other chat SSE is ignored");

  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "m1", role: "user", text: "see note\n\nAttached file: /uploads/chat-a/note.txt" },
  });
  events.emit({
    type: "message",
    chatId: "chat-a",
    message: { id: "m1", role: "user", text: "see note\n\nAttached file: /uploads/chat-a/note.txt" },
  });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
  const reconciled = chat.elements.messages.querySelector(".message-user");
  assert.equal(reconciled.dataset.messageId, "m1");
  assert.ok(reconciled.querySelector(".message-text").textContent.includes("Attached file:"));
  gate.resolve();
  await flush();
});

test("handled prompt disposition removes the optimistic bubble, releases the lock, and adds no messages", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await gate.promise;
        return jsonResponse({ accepted: true, disposition: "handled" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "slash command";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events !== undefined);
  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-user") !== null, "idle status strips but keeps the pending bubble");
  gate.resolve();
  await flush();
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, "handled response removes the settled bubble");
  assert.equal(chat.elements.messages.querySelectorAll(".message-assistant").length, 0);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(chat.elements["composer-error"].hidden, true);
  input.value = "second prompt";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length,
    2,
    "handled disposition releases the per-chat lock",
  );
});

test("deterministic prompt rejections rollback, restore intact drafts and attachments, and localize errors", { timeout: 20_000 }, async (t) => {
  let currentCase = null;
  let snapshotCalls = 0;
  const cases = [
    {
      text: "invalid",
      respond: () => jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400),
      expected: "The message could not be sent. Check it and try again.",
    },
    {
      text: "empty",
      respond: () => jsonResponse({ code: "empty_prompt", message: "empty" }, false, 400),
      expected: "Write a message or attach a file.",
    },
    {
      text: "missing",
      respond: () => jsonResponse({ code: "chat_not_found", message: "missing" }, false, 404),
      expected: "The conversation no longer exists.",
    },
    {
      text: "notfound",
      respond: () => jsonResponse({ code: "not_found", message: "not found" }, false, 404),
      expected: "Chat not found. It may have been deleted.",
    },
    {
      text: "long prompt",
      respond: () => jsonResponse({ code: "prompt_too_long", message: "long" }, false, 413),
      expected: "The message is too long. Shorten it and try again.",
    },
    {
      text: "attachments",
      respond: () => jsonResponse({ code: "attachments_too_large", message: "too big" }, false, 413),
      expected: "The attachments were rejected. Check their number and size and try again.",
    },
    {
      text: "plain 400",
      respond: () => textResponse("<html>bad request</html>", false, 400),
      expected: "The message could not be sent. Check it and try again.",
    },
    {
      text: "plain 404",
      respond: () => textResponse("missing", false, 404),
      expected: "The conversation no longer exists.",
    },
    {
      text: "plain 413",
      respond: () => textResponse("too large", false, 413),
      expected: "The attachments were rejected. Check their number and size and try again.",
    },
  ];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        JSON.parse(init.body);
        return currentCase.respond();
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  const error = chat.elements["composer-error"];
  for (const item of cases) {
    currentCase = item;
    input.value = item.text;
    input.dispatchEvent("input");
    const promptCallsBefore = chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length;
    const snapshotCallsBefore = snapshotCalls;
    const focusBefore = input.focusCount;
    chat.elements["prompt-form"].requestSubmit();
    assert.ok(chat.elements.messages.querySelector(".message-pending") !== null, `${item.text} renders pending`);
    await flush();
    assert.equal(snapshotCalls, snapshotCallsBefore, `${item.text} does not start a probe`);
    assert.equal(
      chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length - promptCallsBefore,
      1,
      `${item.text} makes one request with no retry`,
    );
    assert.equal(chat.elements.messages.querySelector(".message-pending"), null, `${item.text} removes bubble`);
    assert.equal(input.value, item.text, `${item.text} restores draft`);
    assert.equal(error.hidden, false);
    assert.equal(error.getAttribute("role"), "alert");
    assert.equal(error.textContent, item.expected);
    assert.equal(chat.document.activeElement, input);
    assert.ok(input.focusCount > focusBefore);
    assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  }

  currentCase = {
    text: "with-attachment",
    respond: () => jsonResponse({ code: "attachments_too_large", message: "too big" }, false, 413),
    expected: "The attachments were rejected. Check their number and size and try again.",
  };
  chat.elements["file-input"].files = [new File(["restore me"], "restore.txt", { type: "text/plain" })];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.children.length, 1);
  input.value = "with-attachment";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(input.value, "with-attachment");
  assert.equal(chat.elements.attachments.children.length, 1, "attachments are restored on rejection");
  assert.equal(chat.elements.attachments.children[0].children[0].textContent, "restore.txt");
});

test("Spanish prompt rejection and network errors are localized", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "es",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        const body = JSON.parse(init.body);
        if (body.text === "largo") {
          return jsonResponse({ code: "prompt_too_long", message: "too long" }, false, 413);
        }
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "largo";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "El mensaje es demasiado largo. Acortá el mensaje e intentá de nuevo.");
  input.value = "red";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(chat.elements["composer-error"].textContent, "No se pudo enviar el mensaje porque falló la conexión. Intentá de nuevo.");
  assert.equal(input.value, "red");
});

test("composer edits during a pending prompt are not overwritten by a late rejection", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await gate.promise;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "original";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  input.value = "edited draft";
  input.dispatchEvent("input");
  gate.resolve();
  await flush();
  assert.equal(input.value, "edited draft");
  assert.equal(chat.elements["composer-error"].textContent, "The message could not be sent. Check it and try again.");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("rejection arriving after an idle status still rolls back and restores the draft", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await gate.promise;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "settled then rejected";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events !== undefined);
  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-user") !== null);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  gate.resolve();
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(input.value, "settled then rejected");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "The message could not be sent. Check it and try again.");
  assert.equal(chat.document.activeElement, input);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("late rejection after switching chats releases the old lock without touching the selected chat", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
    ],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "b1", role: "assistant", text: "from B" }],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        const body = JSON.parse(init.body);
        if (body.text === "chat-a prompt" && promptCalls === 1) {
          await gate.promise;
          return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
        }
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "chat-a prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  input.value = "draft B";
  input.dispatchEvent("input");
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(chat.elements.messages.querySelectorAll(".message-assistant").length, 1);
  assert.ok(chat.elements.messages.textContent.includes("from B"));
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  gate.resolve();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.equal(input.value, "draft B");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements.messages.querySelector(".message-error"), null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "chat-a prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "the per-chat lock is released after the late rejection");
});

test("cancel is single-flight, aborts an unconfirmed held prompt POST, and settles after the cancel response", { timeout: 20_000 }, async (t) => {
  const promptSignals = [];
  let promptCalls = 0;
  let cancelCalls = 0;
  let resolveCancel;
  const cancelGate = new Promise((resolvePromise) => { resolveCancel = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        promptSignals.push(init.signal);
        if (promptCalls === 1) return new Promise(() => {});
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
  assert.equal(promptCalls, 1);
  assert.equal(promptSignals[0].aborted, false);
  const cancelButton = chat.elements["cancel-run"];
  cancelButton.click();
  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 1, "double click sends one cancel");
  assert.equal(cancelButton.disabled, true);
  assert.equal(promptSignals[0].aborted, true, "the in-flight prompt request is aborted");
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  resolveCancel();
  await flush();
  assert.equal(cancelCalls, 1);
  assert.equal(cancelButton.disabled, false);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false", "an unconfirmed held POST settles without an idle SSE");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelector(".message-user"), null);
  assert.equal(input.value, "cancel me");
  assert.equal(chat.document.activeElement, input);
  assert.equal(chat.elements["composer-error"].hidden, true);

  input.value = "retry after cancel";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "cancel settles the per-chat lock so the next submit can dispatch");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
});

test("cancel of a confirmed prompt waits for SSE idle and keeps the unreconciled bubble", { timeout: 20_000 }, async (t) => {
  let cancelCalls = 0;
  let resolveCancel;
  const cancelGate = new Promise((resolvePromise) => { resolveCancel = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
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
  input.value = "accepted cancel";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  const cancelButton = chat.elements["cancel-run"];
  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 1);
  assert.equal(cancelButton.disabled, true);
  resolveCancel();
  await flush();
  assert.equal(cancelButton.disabled, false);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  assert.equal(chat.elements["send-prompt"].hidden, true);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null, "confirmed prompt waits for engine idle");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  const pending = chat.elements.messages.querySelector(".message-user");
  assert.ok(pending !== null, "unreconciled optimistic bubble remains after idle");
  assert.equal(pending.classList.contains("message-pending"), false);
  assert.equal(pending.getAttribute("aria-busy"), null);
  assert.equal(pending.querySelector(".message-pending-label"), null);
  assert.equal(input.value, "");
});

test("long optimistic prompts reconcile against the server's truncated live message", { timeout: 20_000 }, async (t) => {
  const longPrompt = "x".repeat(25_000);
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = longPrompt;
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  const truncated = `${longPrompt.slice(0, 20_000)}\n[truncated]`;
  events.emit({ type: "message", chatId: "chat-a", message: { id: "m-long", role: "user", text: truncated } });
  await flush();
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "the truncated live user message reconciles the optimistic bubble in place");
  assert.equal(bubbles[0].dataset.messageId, "m-long");
  assert.equal(bubbles[0].querySelector(".message-text").textContent, truncated);
  assert.equal(bubbles[0].classList.contains("message-pending"), false);

  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "idle settlement leaves no duplicate after the long prompt");
  assert.equal(bubbles[0].dataset.messageId, "m-long");
});

test("attachment-only optimistic prompts reconcile sanitized server attachment names", { timeout: 20_000 }, async (t) => {
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  chat.elements["file-input"].files = [new File(["attachment"], "nota final é.txt", { type: "text/plain" })];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptBody.text, "");
  assert.equal(promptBody.attachments[0].name, "nota final é.txt");
  const pending = chat.elements.messages.querySelector(".message-pending");
  assert.ok(pending !== null);
  assert.ok(pending.querySelector(".message-text").textContent.includes("nota final é.txt"));

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  const serverText = "Attached file: /uploads/chat-a/1700000000000-uuid-0-nota_final_.txt";
  events.emit({ type: "message", chatId: "chat-a", message: { id: "m-file", role: "user", text: serverText } });
  await flush();
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "the sanitized Attached file path reconciles the empty-text attachment bubble");
  assert.equal(bubbles[0].dataset.messageId, "m-file");
  assert.equal(bubbles[0].querySelector(".message-text").textContent, serverText);
  assert.equal(bubbles[0].classList.contains("message-pending"), false);

  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "idle settlement leaves no duplicate attachment bubble");
  assert.equal(bubbles[0].dataset.messageId, "m-file");
});

test("busy:false resync during a slow attachment drain aborts and restores the unconfirmed prompt without dispatching", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const slow = makeAttachmentFile("later.txt", {
    text: "later content",
    arrayBuffer: async () => {
      await gate.promise;
      return new TextEncoder().encode("later content").buffer;
    },
  });
  chat.elements["file-input"].files = [slow];
  chat.elements["file-input"].dispatchEvent("change");
  const input = chat.elements["prompt-input"];
  input.value = "drain safe";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  assert.equal(promptCalls, 0);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.equal(input.value, "drain safe", "resync restores the unconfirmed draft instead of dispatching it");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelector(".message-user"), null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);

  gate.resolve();
  await flush(30);
  assert.equal(promptCalls, 0, "the aborted drain never dispatches the stale prompt POST");
  assert.equal(chat.elements.attachments.children.length, 1);
  assert.equal(chat.elements.attachments.children[0].children[0].textContent, "later.txt");
  assert.equal(input.value, "drain safe");

  input.value = "fresh after resync";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1, "resync releases the per-chat lock for a fresh submit");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
});

test("busy:false resync aborts an unconfirmed in-flight prompt before acceptance and restores its draft", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let promptCalls = 0;
  const promptSignals = [];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        promptSignals.push(init.signal);
        if (promptCalls === 1) return new Promise(() => {});
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "held request";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  assert.equal(promptSignals[0].aborted, false);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.equal(promptSignals[0].aborted, true, "resync aborts the unconfirmed prompt request");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(input.value, "held request");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);

  input.value = "after resync";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "resync releases the lock after aborting the unconfirmed prompt");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
});

test("cancel during attachment drain rolls back the pending bubble and restores the intact composer", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/cancel") return jsonResponse({ cancelled: true });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  const fileInput = chat.elements["file-input"];
  const slow = makeAttachmentFile("slow.txt", {
    text: "slow content",
    arrayBuffer: async () => {
      await gate.promise;
      return new TextEncoder().encode("slow content").buffer;
    },
  });
  fileInput.files = [slow];
  fileInput.dispatchEvent("change");
  input.value = "cancel while draining";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");

  chat.elements["cancel-run"].click();
  await flush();
  assert.equal(
    chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length,
    0,
    "cancel before dispatch sends no prompt request",
  );
  gate.resolve();
  await flush(30);
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-a/prompt").length, 0);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelector(".message-user"), null, "the never-dispatched optimistic bubble is removed");
  assert.equal(input.value, "cancel while draining");
  assert.equal(chat.elements.attachments.children.length, 1, "late attachments return to the restored composer");
  assert.equal(chat.elements.attachments.children[0].children[0].textContent, "slow.txt");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(chat.document.activeElement, input);
});

test("busy:false reconnect resync settles stale pending prompts and releases the per-chat lock", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: snapshotCalls > 1
              ? [{ type: "message", id: "m1", role: "user", text: "first prompt" }]
              : [],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        JSON.parse(init.body);
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "first prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");

  const [events] = chat.eventSources;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2, "reconnect resync reloads the selected chat");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);

  input.value = "second prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "busy:false snapshot releases the stale per-chat lock");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
});

test("cancel failures release the guard and api reports localized generic network and non-JSON errors", { timeout: 20_000 }, async (t) => {
  let cancelCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") return new Promise(() => {});
      if (path === "/api/sessions/chat-a/cancel") {
        cancelCalls += 1;
        if (cancelCalls === 1) throw new TypeError("Failed to fetch");
        return textResponse("<html>gateway error</html>", false, 502);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "cancel fails";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  const cancelButton = chat.elements["cancel-run"];
  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 1);
  assert.equal(cancelButton.disabled, false, "failed cancel releases the guard");
  const errors = chat.elements.messages.querySelectorAll(".message-error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].textContent, "Could not connect to the server. Try again.");
  assert.equal(errors[0].getAttribute("role"), "alert");

  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 2, "cancel can be retried after failure");
  assert.equal(cancelButton.disabled, false);
  const nextErrors = chat.elements.messages.querySelectorAll(".message-error");
  assert.equal(nextErrors.length, 2);
  assert.equal(nextErrors[1].textContent, "Something went wrong. Try again.");
});

test("prompt request timeout aborts, rolls back, and shows the localized prompt timeout error", { timeout: 20_000 }, async (t) => {
  let promptSignal = null;
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptSignal = init.signal;
        return new Promise(() => {});
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const input = chat.elements["prompt-input"];
  input.value = "too slow";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(promptSignal !== null);
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(promptSignal.aborted, true);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(input.value, "too slow");
  assert.equal(chat.elements["composer-error"].textContent, "Sending the message took too long. Try again.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(snapshotCalls, 1, "a prompt timeout rolls back without starting a snapshot probe");
});

test("SSE tool events ignore invalid output and duration values while malformed JSON is skipped", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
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
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "running",
    args: "ls",
    output: "initial",
  });
  let card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.querySelector(".tool-output").querySelector("pre").textContent, "initial");

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "done",
    args: "",
    output: 123,
    durationMs: -5,
  });
  await flush();
  card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.querySelector(".tool-output").querySelector("pre").textContent, "initial");
  assert.equal(card.querySelector(".tool-status").textContent, "Done");

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "done",
    args: "",
    output: null,
    durationMs: Number.POSITIVE_INFINITY,
  });
  await flush();
  card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.querySelector(".tool-output").querySelector("pre").textContent, "initial");
  assert.equal(card.querySelector(".tool-status").textContent, "Done");

  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "tool-1",
    name: "bash",
    status: "done",
    args: "",
    output: "next",
    durationMs: 1500,
  });
  await flush();
  card = chat.elements.messages.querySelector(".tool-card");
  assert.equal(card.querySelector(".tool-output").querySelector("pre").textContent, "next");
  assert.equal(card.querySelector(".tool-status").textContent, "Done · 1.5s");

  events.emitRaw("{not valid json");
  events.emit({ type: "delta", chatId: "chat-a", text: "valid after malformed" });
  await flush();
  assert.ok(chat.elements.messages.textContent.includes("valid after malformed"));
});

test("busy snapshot that already includes the user prompt adopts its node for live SSE reconciliation", { timeout: 20_000 }, async (t) => {
  const promptGate = deferred();
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: true },
          history: {
            entries: [{ type: "message", id: "entry-1:0", role: "user", text: "snapshot prompt" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "snapshot prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.equal(chat.elements["chat-status"].dataset.busy, "true");
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "snapshot message replaces the optimistic node without duplication");
  assert.equal(bubbles[0].dataset.messageId, "entry-1:0");
  assert.equal(bubbles[0].classList.contains("message-pending"), false);

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-1", role: "user", text: "snapshot prompt" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "live SSE reuses the adopted snapshot node");
  assert.equal(bubbles[0].dataset.messageId, "live-1");
  assert.equal(bubbles[0].querySelector(".message-text").textContent, "snapshot prompt");
  assert.equal(bubbles[0].classList.contains("message-pending"), false);

  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].dataset.messageId, "live-1");
  promptGate.resolve();
  await flush();
});

test("busy:false snapshot that includes the prompt settles it but still reconciles later live SSE in place", { timeout: 20_000 }, async (t) => {
  const promptGate = deferred();
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "entry-2:0", role: "user", text: "settled snapshot prompt" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) {
          await promptGate.promise;
          return jsonResponse({ accepted: true, disposition: "started" });
        }
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "settled snapshot prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].dataset.messageId, "entry-2:0");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-2", role: "user", text: "settled snapshot prompt" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "late live SSE adopts the settled canonical snapshot node");
  assert.equal(bubbles[0].dataset.messageId, "live-2");
  assert.equal(bubbles[0].querySelector(".message-text").textContent, "settled snapshot prompt");

  input.value = "next prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "snapshot settlement released the chat lock");
  promptGate.resolve();
  await flush();
});

test("busy snapshot without the prompt reattaches the pending overlay and reconciles live SSE once", { timeout: 20_000 }, async (t) => {
  const promptGate = deferred();
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: snapshotCalls > 1 },
          messages: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "pending without snapshot";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  let pending = chat.elements.messages.querySelectorAll(".message-pending");
  assert.equal(pending.length, 1, "the pending overlay is reinserted exactly once");
  assert.equal(pending[0].dataset.pendingId, "pending-1");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-3", role: "user", text: "pending without snapshot" } });
  await flush();
  const bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "SSE reconciles the reinserted pending overlay in place");
  assert.equal(bubbles[0].dataset.messageId, "live-3");
  assert.equal(bubbles[0].classList.contains("message-pending"), false);
  assert.equal(chat.elements.messages.querySelectorAll(".message-pending").length, 0);
  promptGate.resolve();
  await flush();
});

test("SSE before snapshot and double resync preserve one user bubble and live identity", { timeout: 20_000 }, async (t) => {
  const promptGate = deferred();
  let snapshotCalls = 0;
  const snapshotBody = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    history: {
      entries: [{ type: "message", id: "entry-4:0", role: "user", text: "before snapshot" }],
      nextCursor: null,
    },
    notices: [],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        return jsonResponse(snapshotBody);
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "before snapshot";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-4", role: "user", text: "before snapshot" } });
  await flush();
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].dataset.messageId, "live-4");

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "first resync keeps one bubble");
  assert.equal(bubbles[0].dataset.messageId, "live-4", "snapshot adoption keeps the live identity");

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 3);
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "double resync keeps one bubble");
  assert.equal(bubbles[0].dataset.messageId, "live-4");

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-4", role: "user", text: "before snapshot" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "replayed live SSE after resync does not duplicate");
  promptGate.resolve();
  await flush();
});

test("resync snapshot pages excluding settled user prompts do not reinsert them and load older restores them once", { timeout: 20_000 }, async (t) => {
  let phase = "initial";
  const currentEntries = () => phase === "newer"
    ? [{ type: "message", id: "entry-c", role: "assistant", text: "newer reply" }]
    : [];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: { entries: currentEntries(), nextCursor: "older-page" },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a?limit=30&cursor=older-page") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "entry-a", role: "user", text: "prompt A" },
              { type: "message", id: "entry-b", role: "user", text: "prompt B" },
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
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  const input = chat.elements["prompt-input"];
  const userTexts = () => chat.elements.messages
    .querySelectorAll(".message-user")
    .map((node) => node.querySelector(".message-text").textContent);
  const messageTexts = () => chat.elements.messages
    .querySelectorAll(".message")
    .map((node) => node.querySelector(".message-text").textContent);
  const sendSettledPrompt = async (text, liveId) => {
    input.value = text;
    input.dispatchEvent("input");
    chat.elements["prompt-form"].requestSubmit();
    await flush();
    events.emit({ type: "message", chatId: "chat-a", message: { id: liveId, role: "user", text } });
    await flush();
    events.emit({ type: "status", chatId: "chat-a", busy: false });
    await flush();
  };
  await sendSettledPrompt("prompt A", "live-a");
  await sendSettledPrompt("prompt B", "live-b");
  assert.deepEqual(userTexts(), ["prompt A", "prompt B"]);

  phase = "newer";
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.deepEqual(userTexts(), [], "a snapshot page excluding A and B must not reinsert them");
  assert.deepEqual(messageTexts(), ["newer reply"]);

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.deepEqual(messageTexts(), ["newer reply"], "repeated resync keeps the page stable");

  chat.elements["load-older"].click();
  await flush();
  assert.deepEqual(userTexts(), ["prompt A", "prompt B"], "loading older pages shows A and B once in order");
  assert.deepEqual(messageTexts(), ["prompt A", "prompt B", "newer reply"]);

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.deepEqual(messageTexts(), ["newer reply"], "resync after loading older still replaces with the current page");
  chat.elements["load-older"].click();
  await flush();
  assert.deepEqual(userTexts(), ["prompt A", "prompt B"], "reloading older pages does not duplicate A or B");
});

test("resync snapshot including only B keeps one B in order and persists its snapshot id across live SSE", { timeout: 20_000 }, async (t) => {
  let phase = "initial";
  const currentEntries = () => phase === "includes-b"
    ? [
      { type: "message", id: "entry-b", role: "user", text: "prompt B" },
      { type: "message", id: "entry-c", role: "assistant", text: "reply after B" },
    ]
    : [];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: { entries: currentEntries(), nextCursor: null },
          notices: [],
        });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  const input = chat.elements["prompt-input"];
  const userTexts = () => chat.elements.messages
    .querySelectorAll(".message-user")
    .map((node) => node.querySelector(".message-text").textContent);
  const messageTexts = () => chat.elements.messages
    .querySelectorAll(".message")
    .map((node) => node.querySelector(".message-text").textContent);
  const sendSettledPrompt = async (text, liveId) => {
    input.value = text;
    input.dispatchEvent("input");
    chat.elements["prompt-form"].requestSubmit();
    await flush();
    events.emit({ type: "message", chatId: "chat-a", message: { id: liveId, role: "user", text } });
    await flush();
    events.emit({ type: "status", chatId: "chat-a", busy: false });
    await flush();
  };
  await sendSettledPrompt("prompt A", "live-a");
  await sendSettledPrompt("prompt B", "live-b");

  phase = "includes-b";
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.deepEqual(userTexts(), ["prompt B"], "a page including only B shows B once without A");
  assert.deepEqual(messageTexts(), ["prompt B", "reply after B"], "B keeps its chronological order before the reply");
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles[0].dataset.messageId, "live-b", "the live identity is kept");
  assert.equal(bubbles[0].dataset.entryId, "entry-b", "the snapshot entry id is preserved");

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.deepEqual(userTexts(), ["prompt B"], "repeated resync does not duplicate B");
  assert.deepEqual(messageTexts(), ["prompt B", "reply after B"], "repeated resync keeps B in order");

  events.emit({ type: "message", chatId: "chat-a", message: { id: "entry-b", role: "user", text: "prompt B" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "live SSE carrying the persisted snapshot id reuses B");
  assert.equal(bubbles[0].dataset.messageId, "entry-b");
  assert.deepEqual(messageTexts(), ["prompt B", "reply after B"]);
});

test("same-chat resync keeps the draft revision intact for a later rejection after the snapshot", { timeout: 20_000 }, async (t) => {
  const promptGate = deferred();
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: snapshotCalls > 1 },
          messages: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await promptGate.promise;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "reject after snapshot";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null, "pending overlay survives the resync");
  assert.equal(input.value, "");

  promptGate.resolve();
  await flush();
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(input.value, "reject after snapshot", "same-chat resync did not invalidate the intact draft snapshot");
  assert.equal(chat.elements["composer-error"].textContent, "The message could not be sent. Check it and try again.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("handled disposition after a busy snapshot removes the reattached bubble and releases the lock", { timeout: 20_000 }, async (t) => {
  const promptGate = deferred();
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: snapshotCalls > 1 },
          messages: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) {
          await promptGate.promise;
          return jsonResponse({ accepted: true, disposition: "handled" });
        }
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "/status";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  promptGate.resolve();
  await flush();
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(chat.elements.messages.querySelectorAll(".message-assistant").length, 0);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  input.value = "after handled";
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "handled disposition released the lock after the snapshot");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
});

test("cancel guard stays locked across idle status and same-chat resync until the cancel request finishes", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let cancelCalls = 0;
  const cancelGate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: snapshotCalls > 1
              ? [{ type: "message", id: "entry-cancel:0", role: "user", text: "cancel guard prompt" }]
              : [],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      if (path === "/api/sessions/chat-a/cancel") {
        cancelCalls += 1;
        await cancelGate.promise;
        return jsonResponse({ cancelled: true });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "cancel guard prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  const cancelButton = chat.elements["cancel-run"];
  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 1);
  assert.equal(cancelButton.disabled, true);

  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.equal(cancelButton.disabled, true, "idle status does not release the cancel guard");
  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 1, "double cancel during idle status is rejected");

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 2);
  assert.equal(cancelButton.disabled, true, "same-chat resync keeps the cancel button disabled");
  cancelButton.click();
  await flush();
  assert.equal(cancelCalls, 1, "double cancel during resync is rejected");

  cancelGate.resolve();
  await flush();
  assert.equal(cancelButton.disabled, false, "the guard is released only when the cancel request finishes");
});

test("context usage indicator renders snapshot and live SSE values with warning and unknown states", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
    context: { tokens: 68000, contextWindow: 200000, percent: 34 },
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const indicator = chat.elements["context-usage"];
  assert.equal(indicator.hidden, false);
  assert.equal(indicator.dataset.state, "normal");
  assert.equal(indicator.textContent, "Context 34% · 68k/200k");
  assert.equal(indicator.getAttribute("aria-label"), "Context usage: Context 34% · 68k/200k");
  assert.equal(indicator.title, "Context usage: Context 34% · 68k/200k");

  events.emit({ type: "context", chatId: "chat-a", tokens: 170000, contextWindow: 200000, percent: 85 });
  assert.equal(indicator.dataset.state, "warning");
  assert.equal(indicator.textContent, "Context 85% · 170k/200k");
  assert.equal(indicator.getAttribute("aria-label"), "Near compaction threshold: Context 85% · 170k/200k");
  assert.equal(indicator.title, "Near compaction threshold: Context 85% · 170k/200k");

  events.emit({ type: "context", chatId: "chat-other", tokens: 1000, contextWindow: 200000, percent: 1 });
  assert.equal(indicator.textContent, "Context 85% · 170k/200k", "other chat events are ignored");

  events.emit({ type: "compaction", chatId: "chat-a", phase: "start", reason: "threshold" });
  assert.equal(chat.elements["chat-status-text"].textContent, "Compacting context…");
  assert.equal(chat.elements["chat-status"].dataset.compacting, "true");
  events.emit({ type: "compaction", chatId: "chat-a", phase: "end", reason: "threshold", aborted: false });
  assert.equal(chat.elements["chat-status-text"].textContent, "Ready");
  assert.equal(chat.elements["chat-status"].dataset.compacting, "false");
  assert.ok(chat.elements.messages.textContent.includes("Compaction finished"));

  events.emit({
    type: "context",
    chatId: "chat-a",
    tokens: null,
    contextWindow: 200000,
    percent: null,
  });
  assert.equal(indicator.dataset.state, "unknown");
  assert.equal(indicator.textContent, "Context unknown");
  assert.equal(indicator.getAttribute("aria-label"), "Context usage: Context unknown");
  assert.equal(indicator.title, "Context usage: Context unknown");
});

test("compaction failure SSE renders a localized notice instead of raw Pi error text", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    locale: "es",
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [],
          context: null,
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const [events] = chat.eventSources;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();

  events.emit({ type: "compaction", chatId: "chat-a", phase: "start", reason: "manual" });
  assert.equal(chat.elements["chat-status-text"].textContent, "Compactando contexto…");
  assert.equal(
    chat.elements.messages.querySelectorAll(".notice").length,
    0,
    "compaction start uses the header status without a duplicate timeline notice",
  );

  events.emit({
    type: "compaction",
    chatId: "chat-a",
    phase: "end",
    reason: "manual",
    errorMessage: "Compaction failed: provider down",
  });
  assert.equal(chat.elements["chat-status"].dataset.compacting, "false");
  const notices = chat.elements.messages.querySelectorAll(".notice");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].getAttribute("role"), "alert");
  assert.equal(notices[0].querySelector(".notice-body")?.textContent, "Falló la compactación");
  assert.ok(!chat.elements.messages.textContent.includes("Compaction failed"));
  assert.ok(!chat.elements.messages.textContent.includes("provider down"));
});


test("compact palette action renders localized failure when the engine route rejects", { timeout: 20_000 }, async (t) => {
  let compactCalls = 0;
  const chat = await mountChat(t, {
    locale: "es",
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/compact" && init.method === "POST") {
        compactCalls += 1;
        return jsonResponse({ code: "chat_not_running", message: "Chat is not running" }, false, 409);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const palette = paletteOf(chat);
  palette.openButton.click();
  await flush();
  palette.input.value = "compactar contexto";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Compactar contexto").click();
  await flush();
  assert.equal(compactCalls, 1);
  const notices = chat.elements.messages.querySelectorAll(".notice");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].getAttribute("role"), "alert");
  assert.equal(notices[0].querySelector(".notice-body")?.textContent, "Falló la compactación");
  assert.ok(!chat.elements.messages.textContent.includes("Chat is not running"));
  assert.equal(
    chat.fetchCalls.filter((call) => call.path.endsWith("/prompt")).length,
    0,
    "failed compact action never sends a prompt",
  );
});

test("uncertain prompt probe retries to exhaustion, releases the lock, preserves draft/error, and leaves the bubble for late SSE", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let promptCalls = 0;
  let promptShouldFail = true;
  let failProbeSnapshots = false;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls > 1 && failProbeSnapshots) throw new TypeError("Failed to fetch");
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptShouldFail) throw new TypeError("Failed to fetch");
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 8;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  failProbeSnapshots = true;
  const input = chat.elements["prompt-input"];
  input.value = "uncertain one";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null, "probe still owns the pending overlay");
  assert.ok(input.value === "uncertain one", "draft is restored immediately for uncertain failures");
  assert.equal(
    chat.elements["composer-error"].textContent,
    "Could not send the message because the connection failed. Try again.",
  );
  const callsDuringProbe = snapshotCalls;
  assert.equal(callsDuringProbe, 2, "initial probe attempt runs without waiting for a timer");

  await delay(80);
  assert.equal(promptCalls, 1, "the failed prompt POST is never automatically retried");
  assert.equal(snapshotCalls, callsDuringProbe + 3, "bounded retry schedule makes one attempt per configured retry");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  const unresolved = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(unresolved.length, 1, "the unconfirmed bubble stays visible in the unresolved bucket");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
  assert.equal(input.value, "uncertain one");
  assert.equal(chat.elements["composer-error"].hidden, false);

  await delay(60);
  assert.equal(snapshotCalls, callsDuringProbe + 3, "no probe timers remain after exhaustion");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-a", message: { id: "late-old", role: "user", text: "uncertain one" } });
  await flush();
  const reconciled = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(reconciled.length, 1, "late SSE reconciles the unresolved bubble once without duplicate");
  assert.equal(reconciled[0].dataset.messageId, "late-old");
  assert.equal(reconciled[0].classList.contains("message-pending"), false);

  promptShouldFail = false;
  input.value = "next prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "exhaustion released the per-chat submit lock");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
});

test("probe exhaustion clears a queued follow-up trigger without starting another fetch", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  const finalProbeStarted = deferred();
  const finalProbeGate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (snapshotCalls === 5) {
          finalProbeStarted.resolve();
          await finalProbeGate.promise;
        }
        throw new TypeError("Failed to fetch");
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 5;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "queued at exhaustion";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  await finalProbeStarted.promise;
  assert.equal(snapshotCalls, 5, "the final bounded probe attempt is in flight");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  await flush();
  assert.equal(snapshotCalls, 5, "concurrent triggers queue one follow-up without a second in-flight fetch");

  finalProbeGate.resolve();
  await flush();
  assert.equal(snapshotCalls, 5, "exhaustion discards the queued trigger without another probe fetch");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  await delay(30);
  assert.equal(snapshotCalls, 5, "no retry timer remains after exhaustion");
});

test("uncertain prompt probe stops on success, clears restored draft/error, and applies snapshot busy state", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let promptCalls = 0;
  let failFirstProbe = true;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (failFirstProbe) {
          failFirstProbe = false;
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: true },
          history: {
            entries: [
              { type: "message", id: "entry-probe:0", role: "user", text: "recovered prompt" },
              { type: "message", id: "entry-probe:1", role: "assistant", text: "assistant after recovery" },
            ],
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
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 8;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "recovered prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  assert.equal(input.value, "recovered prompt");
  assert.equal(chat.elements["composer-error"].hidden, false);

  await delay(40);
  assert.equal(snapshotCalls, 3, "one failed probe attempt then one successful snapshot probe");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  const bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "snapshot probe adopts the optimistic bubble without duplication");
  assert.equal(bubbles[0].dataset.messageId, "entry-probe:0");
  assert.equal(bubbles[0].classList.contains("message-pending"), false);
  assert.equal(input.value, "", "uncertain restored draft is cleared after confirmation");
  assert.equal(chat.elements["composer-error"].hidden, true, "uncertain error is cleared after confirmation");
  assert.equal(chat.elements["chat-status"].dataset.busy, "true", "busy state comes from the probe snapshot");
  assert.ok(chat.elements.messages.textContent.includes("assistant after recovery"));

  await delay(25);
  assert.equal(snapshotCalls, 3, "no probe timer or queued trigger remains after success");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "status", chatId: "chat-a", busy: false });
  await flush();
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
});

test("reconnect resync cancels an active uncertain probe timer without starting a new probe", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        throw new TypeError("Failed to fetch");
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 100;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "resync cancels probe";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  assert.equal(snapshotCalls, 2, "the initial probe attempt runs after the uncertain POST failure");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshotCalls, 3, "reconnect resync reloads the snapshot once");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(input.value, "resync cancels probe", "busy:false resync keeps the restored draft");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  await delay(160);
  assert.equal(snapshotCalls, 3, "resync cancels the pending probe timer and starts no probe");
  assert.equal(promptCalls, 1, "the failed prompt POST is never retried");
});

test("in-flight snapshot probe dedupes concurrent triggers and honors one queued follow-up", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let releaseFirstProbe;
  const firstProbeGate = new Promise((resolvePromise) => { releaseFirstProbe = resolvePromise; });
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (snapshotCalls === 2) {
          await firstProbeGate;
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "queued-live", role: "user", text: "queued trigger prompt" }],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 5_000;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "queued trigger prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(snapshotCalls, 2, "first snapshot probe is in flight");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  await flush();
  assert.equal(snapshotCalls, 2, "concurrent triggers do not start a second in-flight probe");

  releaseFirstProbe();
  await flush();
  assert.equal(snapshotCalls, 3, "the queued follow-up trigger runs once after the in-flight probe");
  const bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].dataset.messageId, "queued-live");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(input.value, "");
  assert.equal(chat.elements["composer-error"].hidden, true);
});

test("late snapshot after probe exhaustion reconciles or removes the unresolved bubble without duplicates", { timeout: 20_000 }, async (t) => {
  let snapshotMode = "initial";
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotMode === "initial") {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (snapshotMode === "probe-fail") throw new TypeError("Failed to fetch");
        if (snapshotMode === "includes") {
          return jsonResponse({
            summary: { id: "chat-a", title: "Chat A", busy: false },
            history: {
              entries: [{ type: "message", id: "entry-late:0", role: "user", text: "late snapshot prompt" }],
              nextCursor: null,
            },
            notices: [],
          });
        }
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 5;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  snapshotMode = "probe-fail";
  const input = chat.elements["prompt-input"];
  input.value = "late snapshot prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  await delay(40);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  snapshotMode = "includes";
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "late snapshot adopts the canonical node instead of keeping a detached duplicate");
  assert.equal(bubbles[0].dataset.messageId, "entry-late:0");
  assert.equal(bubbles[0].classList.contains("message-pending"), false);

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-late", role: "user", text: "late snapshot prompt" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "live SSE updates the adopted snapshot node in place");
  assert.equal(bubbles[0].dataset.messageId, "live-late");

  snapshotMode = "omits";
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0, "an authoritative snapshot omitting the unconfirmed prompt removes the unresolved bubble");
});

test("strict identical-message snapshot and live matching excludes pre-send IDs and consumes the newest pending only once", { timeout: 20_000 }, async (t) => {
  let phase = "initial";
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        if (phase === "initial") {
          return jsonResponse({
            summary: { id: "chat-a", title: "Chat A", busy: false },
            messages: [{ id: "message-1", role: "user", text: "same text" }],
          });
        }
        if (phase === "probe") {
          return jsonResponse({
            summary: { id: "chat-a", title: "Chat A", busy: false },
            messages: [
              { id: "message-1", role: "user", text: "same text" },
              { id: "message-2", role: "user", text: "same text" },
            ],
          });
        }
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) throw new TypeError("Failed to fetch");
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 50;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "same text";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  phase = "probe";
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  await flush();
  await delay(30);
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 2, "baseline identical message is preserved and only the new prompt bubble is adopted");
  assert.equal(bubbles[0].dataset.messageId, "message-1");
  assert.equal(bubbles[1].dataset.messageId, "message-2");

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-new", role: "user", text: "same text" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 2, "live identical message updates the new bubble without duplicating");
  assert.equal(bubbles[0].dataset.messageId, "message-1");
  assert.equal(bubbles[1].dataset.messageId, "live-new");

  phase = "empty";
  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-second", role: "user", text: "same text" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 3, "old consumed records never steal a later identical live user message");

  input.value = "same text";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2);
  events.emit({ type: "message", chatId: "chat-a", message: { id: "later-newest", role: "user", text: "same text" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 4);
  assert.equal(bubbles[2].dataset.messageId, "live-second");
  assert.equal(bubbles[3].dataset.messageId, "later-newest");
});

test("409 chat_busy releases the pending lock even when the busy resync snapshot fails", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let promptCalls = 0;
  let failResync = true;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls > 1 && failResync) throw new TypeError("Failed to fetch");
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) {
          return jsonResponse({ code: "chat_busy", message: "This chat already has an active run" }, false, 409);
        }
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "busy prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(snapshotCalls, 2, "chat_busy triggers a snapshot resync");
  assert.equal(promptCalls, 1);
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(input.value, "busy prompt", "chat_busy rejection restores the intact draft");
  assert.equal(chat.elements["composer-error"].textContent, "This chat already has an active run. Wait for it to finish and try again.");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.equal(chat.elements["send-prompt"].hidden, false);

  failResync = false;
  input.value = "after busy";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "resync failure never leaves the pending lock locked");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
});

test("ordered snapshot, live, and resync reconciliation keeps one bubble and the live identity", { timeout: 20_000 }, async (t) => {
  let snapshotMode = "initial";
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        if (snapshotMode === "initial") {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: "entry-order:0", role: "user", text: "ordered prompt" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) throw new TypeError("Failed to fetch");
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 50;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "ordered prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  snapshotMode = "ordered";
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  await flush();
  let bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].dataset.messageId, "entry-order:0");

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-order", role: "user", text: "ordered prompt" } });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].dataset.messageId, "live-order");

  events.fail();
  events.emit({ type: "ready" });
  await flush();
  bubbles = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(bubbles.length, 1, "resync keeps the live-updated node without duplicating");
  assert.equal(bubbles[0].dataset.messageId, "live-order");

  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-order", role: "user", text: "ordered prompt" } });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
});

test("probe success adopts canonical snapshot identity onto a live assistant message without duplicating", { timeout: 20_000 }, async (t) => {
  const probeGate = deferred();
  let snapshotCalls = 0;
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (snapshotCalls === 2) throw new TypeError("Failed to fetch");
        await probeGate.promise;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "entry-a:0", role: "user", text: "recovered prompt" },
              { type: "message", id: "entry-a:1", role: "assistant", text: "done" },
            ],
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
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 5;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "recovered prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  await delay(30);
  await flush();
  assert.equal(snapshotCalls, 3, "the retry probe is in flight waiting for its snapshot");

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-1", role: "assistant", text: "done" } });
  await flush();
  let assistants = chat.elements.messages.querySelectorAll(".message-assistant");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0].dataset.messageId, "live-1");

  probeGate.resolve();
  await flush();
  assistants = chat.elements.messages.querySelectorAll(".message-assistant");
  assert.equal(assistants.length, 1, "canonical snapshot entry reuses the live-rendered assistant node");
  assert.equal(assistants[0].dataset.messageId, "entry-a:1");
  assert.equal(assistants[0].dataset.entryId, "entry-a:1");
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1);
  assert.equal(users[0].dataset.messageId, "entry-a:0");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(input.value, "");
});

test("probe success adopts live user and tool messages in order without duplicating snapshot entries", { timeout: 20_000 }, async (t) => {
  const probeGate = deferred();
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (snapshotCalls === 2) throw new TypeError("Failed to fetch");
        await probeGate.promise;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "entry-u:0", role: "user", text: "ordered probe" },
              { type: "message", id: "entry-u:1", role: "user", text: "live follow-up" },
              { type: "tool", id: "entry-t:2", toolCallId: "call-1", name: "bash", args: "{\"cmd\":\"ls\"}", output: "ok", status: "done" },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 5;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "ordered probe";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  await delay(30);
  await flush();
  assert.equal(snapshotCalls, 3);

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-user", role: "user", text: "live follow-up" } });
  events.emit({
    type: "tool",
    chatId: "chat-a",
    toolCallId: "call-1",
    name: "bash",
    status: "done",
    args: "{}",
    output: "ok",
    durationMs: 12,
  });
  await flush();
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 2);
  assert.equal(chat.elements.messages.querySelectorAll(".tool-card").length, 1);

  probeGate.resolve();
  await flush();
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 2, "live user message is merged in place");
  assert.deepEqual(users.map((node) => node.dataset.messageId), ["entry-u:0", "entry-u:1"]);
  assert.equal(users[1].dataset.entryId, "entry-u:1");
  const tools = chat.elements.messages.querySelectorAll(".tool-card");
  assert.equal(tools.length, 1, "live tool card is reused for the canonical snapshot entry");
  assert.equal(tools[0].dataset.entryId, "entry-t:2");
  assert.ok(tools[0].textContent.includes("ok"));
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
});

test("probe success leaves identical pre-send history nodes undisturbed when a live message matches a later entry", { timeout: 20_000 }, async (t) => {
  const probeGate = deferred();
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({
            summary: { id: "chat-a", title: "Chat A", busy: false },
            history: {
              entries: [
                { type: "message", id: "old-u:0", role: "user", text: "same prompt" },
                { type: "message", id: "old-a:1", role: "assistant", text: "done" },
              ],
              nextCursor: null,
            },
            notices: [],
          });
        }
        if (snapshotCalls === 2) throw new TypeError("Failed to fetch");
        await probeGate.promise;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [
              { type: "message", id: "old-u:0", role: "user", text: "same prompt" },
              { type: "message", id: "old-a:1", role: "assistant", text: "done" },
              { type: "message", id: "entry-u:2", role: "user", text: "same prompt" },
              { type: "message", id: "entry-a:3", role: "assistant", text: "done" },
            ],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 5;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "same prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  await delay(30);
  await flush();
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-a", message: { id: "live-1", role: "assistant", text: "done" } });
  await flush();

  probeGate.resolve();
  await flush();
  const users = chat.elements.messages.querySelectorAll(".message-user");
  assert.deepEqual(users.map((node) => node.dataset.messageId), ["old-u:0", "entry-u:2"]);
  const assistants = chat.elements.messages.querySelectorAll(".message-assistant");
  assert.deepEqual(assistants.map((node) => node.dataset.messageId), ["old-a:1", "entry-a:3"]);
  assert.equal(assistants[0].dataset.entryId, "old-a:1");
  assert.equal(assistants[1].dataset.entryId, "entry-a:3");
});

for (const status of [500, 408, 429]) {
  test(`uncertain prompt HTTP ${status} keeps the pending prompt and starts a snapshot probe`, { timeout: 20_000 }, async (t) => {
    let snapshotCalls = 0;
    let promptCalls = 0;
    const chat = await mountChat(t, {
      sessions: [
        { id: "chat-a", title: "Chat A", busy: false },
        { id: "chat-b", title: "Chat B", busy: false },
      ],
      fetch: async (path) => {
        if (path === "/api/sessions/chat-a?limit=30") {
          snapshotCalls += 1;
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (path === "/api/sessions/chat-b?limit=30") {
          return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [] });
        }
        if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
        if (path === "/api/sessions/chat-a/prompt") {
          promptCalls += 1;
          return jsonResponse({ code: "uncertain", message: "try later" }, false, status);
        }
        return undefined;
      },
    });
    chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 500;
    chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
    await flush();
    const input = chat.elements["prompt-input"];
    input.value = "status prompt";
    input.dispatchEvent("input");
    chat.elements["prompt-form"].requestSubmit();
    await flush();
    assert.equal(promptCalls, 1);
    assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
    assert.equal(input.value, "status prompt");
    assert.equal(chat.elements["composer-error"].hidden, false);
    assert.equal(chat.elements["composer-error"].textContent, "Something went wrong. Try again.");
    assert.equal(snapshotCalls, 2);

    actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
    await flush();
  });
}

test("invalid or non-positive probe overrides fall back to the default retry schedule", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_DELAYS_MS__ = [0, -10, Number.NaN];
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 0;
  const input = chat.elements["prompt-input"];
  input.value = "invalid override";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(snapshotCalls, 2, "initial probe attempt runs immediately");
  t.mock.timers.tick(249);
  await flush();
  assert.equal(snapshotCalls, 2, "invalid overrides do not shorten the default 250ms delay");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(snapshotCalls, 3);
  t.mock.timers.tick(499);
  await flush();
  assert.equal(snapshotCalls, 3);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(snapshotCalls, 4);
  t.mock.timers.tick(999);
  await flush();
  assert.equal(snapshotCalls, 4);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(snapshotCalls, 5, "default 500/1000ms retry schedule completes");
});

test("probe timers are cancelled on chat selection switch and reset", { timeout: 20_000 }, async (t) => {
  let snapshotCallsA = 0;
  let snapshotCallsB = 0;
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
      { id: "chat-gone", title: "Chat Gone", busy: false },
    ],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCallsA += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        snapshotCallsB += 1;
        return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-gone?limit=30") {
        return jsonResponse({ code: "chat_not_found", message: "gone" }, false, 404);
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path.endsWith("/prompt")) throw new TypeError("Failed to fetch");
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 30;
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "reset timer";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(snapshotCallsA, 2);
  actionButton(sessionRowByTitle(chat, "Chat Gone"), "session-item").click();
  await flush();
  await delay(70);
  assert.equal(snapshotCallsA, 2, "reset cancels the pending probe timer");

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  assert.equal(snapshotCallsB, 1);
  input.value = "switch timer";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(snapshotCallsB, 2);
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  await delay(70);
  assert.equal(snapshotCallsB, 2, "chat selection cancels the previous chat probe timer");
});

test("successful chat delete cancels the pending probe timer and resets the view", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 30;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "delete timer";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(snapshotCalls, 2);
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  await delay(70);
  assert.equal(snapshotCalls, 2, "confirmed delete cancels the probe timer");
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
});

test("failed chat delete keeps the uncertain probe alive so it reconciles and releases the lock", { timeout: 20_000 }, async (t) => {
  let snapshotCalls = 0;
  let deleteCalls = 0;
  let allowProbeSuccess = false;
  let probeEntryId = "entry-a:409";
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
        }
        if (!allowProbeSuccess) throw new TypeError("Failed to fetch");
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          history: {
            entries: [{ type: "message", id: probeEntryId, role: "user", text: probeEntryId === "entry-a:409" ? "delete 409" : "delete 500" }],
            nextCursor: null,
          },
          notices: [],
        });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") throw new TypeError("Failed to fetch");
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        deleteCalls += 1;
        if (deleteCalls === 1) return jsonResponse({ code: "chat_busy", message: "busy" }, false, 409);
        return jsonResponse({ code: "internal_error", message: "delete failed" }, false, 500);
      }
      return undefined;
    },
  });
  chat.windowStub.__PI_KIT_PROMPT_PROBE_MS__ = 15;
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const input = chat.elements["prompt-input"];
  input.value = "delete 409";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(deleteCalls, 1);
  allowProbeSuccess = true;
  await delay(60);
  await flush();
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  let users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 1, "failed 409 delete leaves the probe alive to reconcile the bubble");
  assert.equal(users[0].dataset.messageId, "entry-a:409");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);

  allowProbeSuccess = false;
  probeEntryId = "entry-a:500";
  input.value = "delete 500";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(deleteCalls, 1);
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(deleteCalls, 2);
  allowProbeSuccess = true;
  await delay(60);
  await flush();
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  users = chat.elements.messages.querySelectorAll(".message-user");
  assert.equal(users.length, 2, "failed 500 delete also keeps the probe alive and releases the lock");
  assert.equal(users[1].dataset.messageId, "entry-a:500");
  assert.equal(chat.elements["send-prompt"].hidden, false);
  assert.equal(chat.elements["cancel-run"].hidden, true);
});


test("drafts, attachments, height, and caret stay isolated per chat across switch, reset, and delete", { timeout: 20_000 }, async (t) => {
  let sessionsList = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    confirm: true,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        sessionsList = sessionsList.filter((session) => session.id !== "chat-a");
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      if (path === "/api/sessions/chat-b" && init.method === "DELETE") {
        sessionsList = sessionsList.filter((session) => session.id !== "chat-b");
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "landing draft";
  input.dispatchEvent("input");

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(input.value, "", "landing draft does not leak into chat A");
  input.value = "draft A";
  input.dispatchEvent("input");
  input.style.height = "88px";
  input.setSelectionRange(3, 5);
  chat.elements["file-input"].files = [makeAttachmentFile("a.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  assert.equal(input.value, "", "chat A draft does not leak into chat B");
  assert.equal(chat.elements.attachments.children.length, 0);
  input.value = "draft B";
  input.dispatchEvent("input");
  chat.elements["file-input"].files = [makeAttachmentFile("b.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(input.value, "draft A");
  assert.equal(input.style.height, "88px");
  assert.equal(input.selectionStart, 3);
  assert.equal(input.selectionEnd, 5);
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["a.txt"],
  );

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  assert.equal(input.value, "draft B");
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["b.txt"],
  );

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(sessionRowByTitle(chat, "Chat A"), undefined);
  assert.equal(input.value, "draft B", "deleting another chat preserves the selected draft");
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["b.txt"],
  );

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(input.value, "landing draft", "reset restores the landing draft");

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  assert.equal(input.value, "draft B");
  actionButton(sessionRowByTitle(chat, "Chat B"), "session-delete").click();
  await flush();
  assert.equal(input.value, "landing draft");
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
});

test("late failure restores the draft once in its originating chat without touching another chat", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
    ],
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "b1", role: "assistant", text: "from B" }],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        JSON.parse(init.body);
        if (promptCalls === 1) {
          await gate.promise;
          return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
        }
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  chat.elements["file-input"].files = [makeAttachmentFile("restore.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  input.value = "prompt A";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  input.value = "draft B";
  input.dispatchEvent("input");
  chat.elements["file-input"].files = [makeAttachmentFile("b.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  gate.resolve();
  await flush();
  assert.equal(input.value, "draft B");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["b.txt"],
  );
  assert.ok(chat.elements.messages.textContent.includes("from B"));
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(input.value, "prompt A");
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(chat.elements["composer-error"].textContent, "The message could not be sent. Check it and try again.");
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["restore.txt"],
  );
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");

  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 2, "the originating chat lock is released and can resubmit");
});

test("delete pending guards with chat_busy and clears per-chat draft, pending state, and ghosts", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let deleteCalls = 0;
  let sessionsList = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    confirm: true,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "b1", role: "assistant", text: "from B" }],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await gate.promise;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          return jsonResponse({ code: "chat_busy", message: "busy" }, false, 409);
        }
        sessionsList = sessionsList.filter((session) => session.id !== "chat-a");
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  input.value = "pending A";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  input.value = "draft B";
  input.dispatchEvent("input");
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(deleteCalls, 1);
  assert.equal(chat.elements["session-error"].hidden, false);
  assert.equal(chat.elements["session-error"].textContent, "Stop the active run before deleting this chat.");
  assert.ok(sessionRowByTitle(chat, "Chat A") !== undefined);
  assert.equal(input.value, "draft B");

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(deleteCalls, 2);
  assert.equal(sessionRowByTitle(chat, "Chat A"), undefined);
  assert.equal(input.value, "draft B");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);

  gate.resolve();
  await flush();
  assert.equal(input.value, "draft B");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.ok(chat.elements.messages.textContent.includes("from B"));

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
});

test("switch away and back during busy keeps pending ownership, resync absent snapshot restores the draft, and other-chat SSE leaves the selection untouched", { timeout: 20_000 }, async (t) => {
  let snapshotsA = 0;
  let snapshotBusy = false;
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
    ],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshotsA += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: snapshotBusy },
          messages: [],
        });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "b1", role: "assistant", text: "from B" }],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await gate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  chat.elements["file-input"].files = [makeAttachmentFile("held.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  input.value = "busy A";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  input.value = "draft B";
  input.dispatchEvent("input");
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.emit({ type: "message", chatId: "chat-a", message: { id: "a-live", role: "assistant", text: "hidden A" } });
  events.emit({ type: "delta", chatId: "chat-a", text: "hidden delta" });
  events.emit({ type: "error", chatId: "chat-a", message: "hidden error" });
  events.emit({ type: "status", chatId: "chat-a", busy: true });
  await flush();
  assert.equal(input.value, "draft B");
  assert.ok(chat.elements.messages.textContent.includes("from B"));
  assert.ok(!chat.elements.messages.textContent.includes("hidden A"));
  assert.ok(!chat.elements.messages.textContent.includes("hidden delta"));
  assert.equal(chat.elements.messages.querySelector(".message-error"), null);

  snapshotBusy = true;
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  let pending = chat.elements.messages.querySelectorAll(".message-pending");
  assert.equal(pending.length, 1, "the pending overlay reattaches once on return");
  assert.ok(pending[0].querySelector(".message-text").textContent.includes("busy A"));
  assert.equal(input.value, "", "the submitted draft stays cleared while busy");

  snapshotBusy = false;
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(chat.elements.messages.querySelector(".message-pending"), null);
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 0);
  assert.equal(input.value, "busy A", "an authoritative idle snapshot restores the unconfirmed draft");
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["held.txt"],
  );
  assert.equal(chat.elements["chat-status"].dataset.busy, "false");
  assert.ok(snapshotsA >= 3);
  gate.resolve();
  await flush();
});

test("same-chat resync preserves the draft, attachments, focus, and pending overlay without duplicates", { timeout: 20_000 }, async (t) => {
  let snapshots = 0;
  let snapshotBusy = false;
  const gate = deferred();
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        snapshots += 1;
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: snapshotBusy },
          messages: [],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        await gate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  input.value = "keep draft";
  input.dispatchEvent("input");
  input.style.height = "72px";
  input.focus();
  chat.elements["file-input"].files = [makeAttachmentFile("keep.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();

  const events = chat.eventSources.find((source) => source.url === "/api/events");
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  assert.equal(snapshots, 2);
  assert.equal(input.value, "keep draft", "same-chat resync does not replace the draft");
  assert.equal(input.style.height, "72px");
  assert.equal(chat.document.activeElement, input);
  assert.deepEqual(
    chat.elements.attachments.children.map((chip) => chip.children[0].textContent),
    ["keep.txt"],
  );

  chat.elements["prompt-form"].requestSubmit();
  await flush();
  let pending = chat.elements.messages.querySelectorAll(".message-pending");
  assert.equal(pending.length, 1);
  snapshotBusy = true;
  events.fail();
  events.emit({ type: "ready" });
  await flush();
  pending = chat.elements.messages.querySelectorAll(".message-pending");
  assert.equal(pending.length, 1, "same-chat busy resync keeps one pending overlay");
  assert.equal(chat.elements.messages.querySelectorAll(".message-user").length, 1);
  assert.equal(input.value, "");
  gate.resolve();
  await flush();
});

test("landing submit waits for in-flight and queued attachment ingestion before creating a chat", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  let promptBody;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        createPosts += 1;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        promptBody = JSON.parse(init.body);
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });
  const slow = makeAttachmentFile("landing.txt", {
    text: "landing content",
    arrayBuffer: async () => {
      await gate.promise;
      return new TextEncoder().encode("landing content").buffer;
    },
  });
  const queued = makeAttachmentFile("queued.txt", { text: "queued content" });
  chat.elements["file-input"].files = [slow];
  chat.elements["file-input"].dispatchEvent("change");
  chat.elements["file-input"].files = [queued];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true");
  assert.equal(chat.elements.attachments.children.length, 0);

  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  openPaletteWithSlash(chat);
  await flush(30);
  assert.equal(createPosts, 0, "slash input during attachment ingestion creates no chat");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), null);
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 0);
  assert.equal(palette.overlay.hidden, false, "the landing palette opens locally without touching attachments");
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true");
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  input.value = "with attachments";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(createPosts, 0, "submit drains attachment ingestion before creating the chat");
  assert.equal(promptBody, undefined);
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true");

  gate.resolve();
  await flush(80);
  assert.equal(createPosts, 1, "submit creates one chat after the drain");
  assert.equal(chat.fetchCalls.filter((call) => call.path === "/api/sessions/chat-new?limit=30").length, 1);
  assert.ok(promptBody !== undefined, "the prompt is sent once");
  assert.equal(promptBody.text, "with attachments");
  assert.deepEqual(promptBody.attachments.map((attachment) => attachment.name), ["landing.txt", "queued.txt"]);
  assert.equal(promptBody.attachments[0].data, Buffer.from("landing content").toString("base64"));
  assert.equal(promptBody.attachments[1].data, Buffer.from("queued content").toString("base64"));
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");
  assert.equal(chat.elements["session-list"].querySelectorAll(".session-row").length, 1);
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
  assert.equal(input.value, "");

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(chat.elements.attachments.children.length, 0, "landing has no leaked attachment chip");
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");
  assert.equal(input.value, "");
});

test("deleting or resetting the current chat keeps another chat's pending prompt and lock intact", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let promptCalls = 0;
  let bBusy = false;
  let sessionsList = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    confirm: true,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: bBusy }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-b/prompt") {
        promptCalls += 1;
        await gate.promise;
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        sessionsList = sessionsList.filter((session) => session.id !== "chat-a");
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  input.value = "pending B";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1);
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null);
  bBusy = true;

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null, "reset of chat A preserves chat B's pending prompt");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1, "chat B's per-chat lock still blocks a second submit");

  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(sessionRowByTitle(chat, "Chat A"), undefined);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");

  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  assert.ok(chat.elements.messages.querySelector(".message-pending") !== null, "deleting chat A preserves chat B's pending prompt");
  chat.elements["prompt-form"].requestSubmit();
  await flush();
  assert.equal(promptCalls, 1, "chat B's per-chat lock survives deleting chat A");
  gate.resolve();
  await flush();
});

test("late queued attachment ingestion after delete does not recreate deleted draft state", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let sessionsList = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    confirm: true,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a" && init.method === "DELETE") {
        sessionsList = [];
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      return undefined;
    },
  });
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  const slow = makeAttachmentFile("slow.txt", {
    arrayBuffer: async () => {
      await gate.promise;
      return new ArrayBuffer(1);
    },
  });
  chat.elements["file-input"].files = [slow];
  chat.elements["file-input"].dispatchEvent("change");
  chat.elements["file-input"].files = [makeAttachmentFile("queued.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-delete").click();
  await flush();
  assert.equal(sessionRowByTitle(chat, "Chat A"), undefined);

  const originalSet = Map.prototype.set;
  const recreated = [];
  Map.prototype.set = function (key, value) {
    if (
      key === "chat-a"
      && value !== null
      && typeof value === "object"
      && "batchCount" in value
      && "queue" in value
    ) {
      recreated.push(key);
    }
    return originalSet.call(this, key, value);
  };
  try {
    gate.resolve();
    await flush(40);
  } finally {
    Map.prototype.set = originalSet;
  }
  assert.deepEqual(recreated, [], "no draft state is recreated for the deleted chat");
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");
});

test("late landing prompt failure after delete does not recreate deleted draft state", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let sessionsList = [];
  const session = { id: "chat-new", title: "New chat", busy: false };
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    confirm: true,
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions" && method === "POST") {
        sessionsList = [session];
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-new?limit=30") {
        return jsonResponse({ summary: session, messages: [] });
      }
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        await gate.promise;
        return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
      }
      if (path === "/api/sessions/chat-new" && method === "DELETE") {
        sessionsList = [];
        return jsonResponse({ deleted: true, id: "chat-new" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "landing prompt";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  actionButton(sessionRowByTitle(chat, "New chat"), "session-delete").click();
  await flush();
  assert.equal(sessionRowByTitle(chat, "New chat"), undefined);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");

  const originalSet = Map.prototype.set;
  const recreated = [];
  Map.prototype.set = function (key, value) {
    if (
      key === "chat-new"
      && value !== null
      && typeof value === "object"
      && "batchCount" in value
      && "queue" in value
    ) {
      recreated.push(key);
    }
    return originalSet.call(this, key, value);
  };
  try {
    gate.resolve();
    await flush(40);
  } finally {
    Map.prototype.set = originalSet;
  }
  assert.deepEqual(recreated, [], "no draft state is recreated for the deleted chat");
  assert.equal(chat.elements["composer-error"].hidden, true);
});

test("a late selectChat snapshot for a deleted chat never replaces the current selection", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  let sessionsList = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions: sessionsList,
    confirm: true,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({
          summary: { id: "chat-a", title: "Chat A", busy: false },
          messages: [{ id: "a1", role: "assistant", text: "A history" }],
        });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        await gate.promise;
        return jsonResponse({
          summary: { id: "chat-b", title: "Chat B", busy: false },
          messages: [{ id: "b1", role: "assistant", text: "B history" }],
        });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-b" && init.method === "DELETE") {
        sessionsList = sessionsList.filter((session) => session.id !== "chat-b");
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      return undefined;
    },
  });
  actionButton(sessionRowByTitle(chat, "Chat A"), "session-item").click();
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  actionButton(sessionRowByTitle(chat, "Chat B"), "session-item").click();
  await flush();
  actionButton(sessionRowByTitle(chat, "Chat B"), "session-delete").click();
  await flush();
  assert.equal(sessionRowByTitle(chat, "Chat B"), undefined);

  gate.resolve();
  await flush(30);
  assert.equal(chat.elements["chat-title"].textContent, "Chat A");
  assert.ok(chat.elements.messages.textContent.includes("A history"));
  assert.ok(!chat.elements.messages.textContent.includes("B history"));
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-a");
});

test("landing palette triggers share the local composition without creating chats or loading commands", { timeout: 20_000 }, async (t) => {
  let posts = 0;
  let commandRequests = 0;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "POST") {
        posts += 1;
        return jsonResponse({ session: { id: "chat-new", title: "New chat", busy: false } });
      }
      if (path.endsWith("/commands")) commandRequests += 1;
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  const assertLandingComposition = (label) => {
    assert.equal(palette.overlay.hidden, false, `${label}: palette opens`);
    const labels = paletteOptions(chat).map((option) => option.querySelector(".slash-name").textContent);
    for (const expected of ["/idioma", "/limpiar", "/nuevo", "New chat", "Change language", "Open notifications"]) {
      assert.ok(labels.includes(expected), `${label}: includes ${expected}`);
    }
    const groups = palette.results.querySelectorAll(".palette-group-label").map((node) => node.textContent);
    assert.deepEqual(groups, ["Sessions", "Commands", "Actions"], `${label}: grouped sections`);
    assert.equal(palette.input.getAttribute("aria-label"), "Search sessions, commands or actions");
    assert.equal(palette.results.getAttribute("aria-label"), "Command palette: commands, sessions, and actions");
    assert.equal(palette.dialog.getAttribute("aria-label"), "Command palette: commands, sessions, and actions");
    assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, label);
  };

  input.focus();
  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assertLandingComposition("typing slash");
  assert.equal(posts, 0);
  assert.equal(commandRequests, 0);
  palette.input.dispatchEvent("keydown", { key: "Escape" });

  palette.openButton.focus();
  palette.openButton.click();
  await flush();
  assertLandingComposition("slash button");
  assert.equal(palette.input.value, "/");
  palette.close.click();

  input.focus();
  chat.dispatchDocumentEvent("keydown", { key: "k", ctrlKey: true });
  await flush();
  assertLandingComposition("Ctrl+K");
  assert.equal(palette.input.value, "");
  assert.equal(posts, 0, "no POST /api/sessions on any landing palette trigger");
  assert.equal(commandRequests, 0, "no command request on the landing");
  assert.equal(chat.historyCalls.length, 0);
  palette.input.dispatchEvent("keydown", { key: "Escape" });
});

test("typing slash preserves the composer draft, Escape restores focus, and slash-prefixed prompts send normally", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const promptBodies = [];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true, disposition: "started" });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.focus();
  input.value = "keep draft";
  input.dispatchEvent("input");

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  assert.equal(palette.overlay.hidden, false);
  assert.equal(palette.input.value, "/");
  assert.equal(input.value, "keep draft", "typing slash does not destroy the saved draft");
  palette.input.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(palette.overlay.hidden, true);
  assert.equal(input.value, "keep draft");
  assert.equal(chat.document.activeElement, input);

  input.value = "/";
  input.dispatchEvent("input");
  await flush();
  palette.input.value = "/etc/hosts explanation";
  palette.input.dispatchEvent("input");
  await flush();
  const sendOption = optionByLabel(chat, "Send message to current chat");
  assert.ok(sendOption, "slash mode with no matching command offers Send message");
  sendOption.click();
  await flush();
  assert.equal(palette.overlay.hidden, true);
  assert.equal(promptBodies.length, 1);
  assert.equal(promptBodies[0].text, "/etc/hosts explanation");
  assert.equal(input.value, "keep draft", "sending a slash-prefixed prompt preserves the composer draft");
  assert.equal(chat.document.activeElement, input);
});

test("palette clear draft invalidates in-flight and queued attachment ingestion", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  const palette = paletteOf(chat);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "draft to clear";
  input.dispatchEvent("input");
  const slow = makeAttachmentFile("slow.txt", {
    arrayBuffer: async () => {
      await gate.promise;
      return new ArrayBuffer(1);
    },
  });
  chat.elements["file-input"].files = [slow];
  chat.elements["file-input"].dispatchEvent("change");
  chat.elements["file-input"].files = [makeAttachmentFile("queued.txt")];
  chat.elements["file-input"].dispatchEvent("change");
  await flush();
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "true");

  palette.openButton.click();
  await flush();
  palette.input.value = "clear draft";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Clear draft and attachments").click();
  assert.equal(input.value, "");
  assert.equal(chat.elements.attachments.children.length, 0);
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false");

  gate.resolve();
  await flush(40);
  assert.equal(chat.elements.attachments.children.length, 0, "late attachment read cannot re-add chips");
  assert.equal(chat.elements.attachments.getAttribute("aria-busy"), "false", "late batch cannot keep busy state");
  assert.equal(chat.elements["composer-error"].hidden, true);
});

test("palette rename works when the sidebar filter hides the current chat or the chat is outside the loaded page", { timeout: 20_000 }, async (t) => {
  const chatA = { id: "chat-a", title: "Alpha A", busy: false };
  const chatB = { id: "chat-b", title: "Chat B", busy: false };
  let chatBTitle = chatB.title;
  const patchBodies = [];
  const chat = await mountChat(t, {
    sessions: [chatA],
    locale: "en",
    location: "http://localhost/?chat=chat-b",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions") return jsonResponse({ sessions: [chatA], nextCursor: null });
      if (path === "/api/sessions?q=alpha") return jsonResponse({ sessions: [chatA], nextCursor: null });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: chatA, messages: [] });
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: "chat-b", title: chatBTitle, busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b" && method === "PATCH") {
        const body = JSON.parse(init.body);
        patchBodies.push(body);
        chatBTitle = body.title;
        return jsonResponse({ session: { id: "chat-b", title: body.title, busy: false } });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  const filter = chat.elements["session-filter"];
  filter.value = "alpha";
  filter.dispatchEvent("input");
  await delay(300);
  await flush(20);
  assert.equal(sessionRows(chat).length, 1);
  assert.ok(!sessionRows(chat).some((row) => row.dataset.sessionId === "chat-b"), "current chat is hidden by the filter");

  const palette = paletteOf(chat);
  palette.openButton.click();
  await flush();
  palette.input.value = "rename";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Rename current conversation").click();
  assert.equal(chat.elements["rename-chat-dialog"].open, true);
  assert.equal(chat.elements["rename-chat-input"].value, "Chat B");
  chat.elements["rename-chat-input"].value = "Renamed B";
  chat.elements["rename-chat-form"].requestSubmit();
  await flush(20);
  assert.deepEqual(patchBodies, [{ title: "Renamed B" }]);
  assert.equal(chat.elements["chat-title"].textContent, "Renamed B");
  assert.equal(chat.elements["rename-chat-dialog"].open, false);
  assert.equal(chat.document.activeElement, chat.elements["prompt-input"]);
  assert.ok(!sessionRows(chat).some((row) => row.dataset.sessionId === "chat-b"), "filtered sidebar stays filtered");
});

test("palette rename surfaces sidebar refresh failure instead of hiding it in the closed dialog", { timeout: 20_000 }, async (t) => {
  const chatB = { id: "chat-b", title: "Chat B", busy: false };
  let patchCalls = 0;
  let failSessions = false;
  const chat = await mountChat(t, {
    sessions: [chatB],
    locale: "en",
    location: "http://localhost/?chat=chat-b",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions") {
        if (failSessions) return jsonResponse({ code: "internal_error", message: "Refresh failed" }, false, 500);
        return jsonResponse({ sessions: [chatB], nextCursor: null });
      }
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse({ summary: chatB, messages: [] });
      if (path === "/api/sessions/chat-b" && method === "PATCH") {
        patchCalls += 1;
        return jsonResponse({ session: { id: "chat-b", title: JSON.parse(init.body).title, busy: false } });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  await flush();
  failSessions = true;
  const palette = paletteOf(chat);
  palette.openButton.click();
  await flush();
  palette.input.value = "rename";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Rename current conversation").click();
  assert.equal(chat.elements["rename-chat-dialog"].open, true);
  chat.elements["rename-chat-input"].value = "Renamed B";
  chat.elements["rename-chat-form"].requestSubmit();
  await flush(20);
  assert.equal(patchCalls, 1);
  assert.equal(chat.elements["chat-title"].textContent, "Renamed B");
  assert.equal(chat.elements["rename-chat-dialog"].open, false);
  assert.equal(chat.elements["rename-chat-error"].hidden, true, "closed dialog keeps no error text");
  assert.equal(chat.elements["rename-chat-error"].textContent, "");
  const refreshError = chat.elements.messages.querySelector(".form-error");
  assert.ok(refreshError !== null, "refresh failure is visible in the chat area");
  assert.equal(refreshError.getAttribute("role"), "alert");
  assert.equal(refreshError.textContent, "Something went wrong on the server. Try again.");
});

test("palette session search paginates nextCursor results and falls back to local sessions on failure", { timeout: 20_000 }, async (t) => {
  const local = { id: "chat-local", title: "Fail Local", busy: false };
  const pageOne = { id: "chat-p1", title: "Page One", busy: false };
  const pageTwo = { id: "chat-p2", title: "Page Two", busy: false };
  const searchPaths = [];
  const chat = await mountChat(t, {
    sessions: [local],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-local?limit=30") return jsonResponse({ summary: local, messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path.startsWith("/api/sessions?")) {
        searchPaths.push(path);
        const url = new URL(`http://localhost${path}`);
        if (url.searchParams.get("q") === "fail") {
          return jsonResponse({ code: "internal_error", message: "boom" }, false, 500);
        }
        if (url.searchParams.get("cursor") === "page-2") {
          return jsonResponse({ sessions: [pageTwo], nextCursor: null });
        }
        return jsonResponse({ sessions: [pageOne], nextCursor: "page-2" });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  palette.openButton.click();
  await flush();
  palette.input.value = "page";
  palette.input.dispatchEvent("input");
  await delay(250);
  await flush(20);
  assert.ok(searchPaths.includes("/api/sessions?q=page&limit=100"), "first page requests bounded limit");
  assert.ok(searchPaths.includes("/api/sessions?q=page&limit=100&cursor=page-2"), "follows nextCursor pagination");
  const labels = paletteOptions(chat).map((option) => option.querySelector(".slash-name").textContent);
  assert.ok(labels.includes("Page One"));
  assert.ok(labels.includes("Page Two"));

  palette.input.value = "fail";
  palette.input.dispatchEvent("input");
  await delay(250);
  await flush(20);
  const fallbackLabels = paletteOptions(chat).map((option) => option.querySelector(".slash-name").textContent);
  assert.ok(fallbackLabels.includes("Fail Local"), "search failures keep the locally loaded session list usable");
});

test("palette modal marks the background inert, mirrors aria-expanded on the slash button, and restores state", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  const sidebar = chat.elements.sidebar;
  const panel = chat.elements["chat-panel"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(palette.openButton.getAttribute("aria-expanded"), "false");
  assert.equal(sidebar.inert, false);
  assert.equal(panel.inert, false);

  palette.openButton.click();
  await flush();
  assert.equal(palette.openButton.getAttribute("aria-expanded"), "true");
  assert.equal(sidebar.inert, true);
  assert.equal(sidebar.getAttribute("inert"), "");
  assert.equal(sidebar.getAttribute("aria-hidden"), "true");
  assert.equal(panel.inert, true);
  assert.equal(panel.getAttribute("inert"), "");
  assert.equal(panel.getAttribute("aria-hidden"), "true");

  palette.close.click();
  assert.equal(palette.openButton.getAttribute("aria-expanded"), "false");
  assert.equal(sidebar.inert, false);
  assert.equal(sidebar.hasAttribute("inert"), false);
  assert.equal(sidebar.hasAttribute("aria-hidden"), false);
  assert.equal(panel.inert, false);
  assert.equal(panel.hasAttribute("inert"), false);
  assert.equal(panel.hasAttribute("aria-hidden"), false);
});

test("locale return_to tracks client-side navigation and palette locale switching", { timeout: 20_000 }, async (t) => {
  const sessions = [{ id: "chat-a", title: "Chat A", busy: false }];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  const returnInput = chat.elements["locale-form"].querySelector('input[name="return_to"]');
  assert.ok(returnInput);
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(returnInput.value, "/?chat=chat-a", "pushState refreshes return_to");

  const palette = paletteOf(chat);
  palette.openButton.click();
  await flush();
  palette.input.value = "change language";
  palette.input.dispatchEvent("input");
  await flush();
  optionByLabel(chat, "Change language").click();
  assert.equal(chat.elements["locale-switch"].value, "es");
  assert.equal(returnInput.value, "/?chat=chat-a", "palette locale switch posts the current URL");

  chat.locationStub.href = "http://localhost/?screen=1&chat=chat-a#thread";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(returnInput.value, "/?screen=1&chat=chat-a#thread", "popstate refreshes return_to");
});

test("stale command responses are ignored after chat switch and delete", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const gateA = deferred();
  const gateB = deferred();
  let callsA = 0;
  let callsB = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse({ summary: sessions[1], messages: [] });
      if (path === "/api/sessions/chat-a/commands") {
        callsA += 1;
        await gateA.promise;
        return jsonResponse({ commands: [{ name: "stale-a", description: "Stale A", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b/commands") {
        callsB += 1;
        await gateB.promise;
        return jsonResponse({ commands: [{ name: "stale-b", description: "Stale B", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b" && (init.method ?? "GET") === "DELETE") {
        return jsonResponse({ deleted: true, id: "chat-b" });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  const buttons = () => chat.elements["session-list"].querySelectorAll(".session-item");
  buttons().find((button) => button.textContent === "Chat A").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(callsA, 1);

  buttons().find((button) => button.textContent === "Chat B").click();
  await flush();
  assert.equal(callsB, 0, "switching chats does not eagerly request commands");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "stale response chat switch");
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(callsB, 1);
  gateA.resolve();
  await flush();
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "switched-away response ignored");
  assert.ok(!palette.results.textContent.includes("stale-a"));
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);

  const rowB = chat.elements["session-list"].querySelectorAll(".session-row")
    .find((row) => row.dataset.sessionId === "chat-b");
  assert.ok(rowB);
  rowB.querySelector(".session-delete").click();
  await flush();
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "chat delete");
  gateB.resolve();
  await flush(60);
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "deleted chat response ignored");
  assert.ok(!palette.results.textContent.includes("stale-b"));
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
});

test("stale command failures after chat switch and landing reset are ignored", { timeout: 20_000 }, async (t) => {
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const firstFailure = deferred();
  const secondFailure = deferred();
  let callsA = 0;
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions, nextCursor: null });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse({ summary: sessions[1], messages: [] });
      if (path === "/api/sessions/chat-a/commands") {
        callsA += 1;
        if (callsA === 1) {
          await firstFailure.promise;
          return jsonResponse({ code: "internal_error", message: "boom" }, false, 500);
        }
        if (callsA === 2) {
          await secondFailure.promise;
          return jsonResponse({ code: "internal_error", message: "boom" }, false, 500);
        }
        return jsonResponse({ commands: [{ name: "cmd-a", description: "A", source: "extension" }] });
      }
      if (path === "/api/sessions/chat-b/commands") {
        return jsonResponse({ commands: [{ name: "cmd-b", description: "B", source: "extension" }] });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  const buttons = () => chat.elements["session-list"].querySelectorAll(".session-item");
  buttons().find((button) => button.textContent === "Chat A").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(callsA, 1);

  buttons().find((button) => button.textContent === "Chat B").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.ok(palette.results.textContent.includes("cmd-b"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "chat B palette before stale failure");

  firstFailure.resolve();
  await flush();
  assert.ok(palette.results.textContent.includes("cmd-b"));
  assert.ok(!palette.results.textContent.includes("cmd-a"));
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "chat B palette after stale failure");

  buttons().find((button) => button.textContent === "Chat A").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush();
  assert.equal(callsA, 2);
  assertPaletteOpenAria(palette.input, palette.overlay, palette.results, 0, "chat A loading before reset");
  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "landing reset");

  secondFailure.resolve();
  await flush(60);
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), null);
  assertPaletteClosedAria(palette.input, palette.overlay, palette.results, "landing after stale failure");
  assert.equal(chat.fetchCalls.filter((call) => call.method === "POST" && call.path === "/api/sessions").length, 0);

  buttons().find((button) => button.textContent === "Chat A").click();
  await flush();
  openPaletteWithSlash(chat);
  await flush(30);
  assert.equal(callsA, 3, "failures are not cached and retry after returning");
  assert.ok(palette.results.textContent.includes("cmd-a"));
});

test("slash-prefixed prompt on the landing sends through single-flight creation without creating on open", { timeout: 20_000 }, async (t) => {
  const session = { id: "chat-new", title: "New chat", busy: false };
  let created = false;
  let createPosts = 0;
  const promptBodies = [];
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "POST") {
        createPosts += 1;
        created = true;
        return jsonResponse({ session });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: created ? [session] : [] });
      if (path === "/api/sessions/chat-new?limit=30") return jsonResponse({ summary: session, messages: [] });
      if (path === "/api/sessions/chat-new/commands") return jsonResponse({ commands: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        promptBodies.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });
  const palette = paletteOf(chat);
  openPaletteWithSlash(chat);
  await flush();
  palette.input.value = "/etc/hosts explanation";
  palette.input.dispatchEvent("input");
  await flush();
  assert.equal(createPosts, 0, "opening and typing slash mode creates no chat");
  const sendOption = optionByLabel(chat, "Send message to current chat");
  assert.ok(sendOption);
  sendOption.click();
  await flush(40);
  assert.equal(createPosts, 1, "selecting Send message creates exactly one chat");
  assert.equal(promptBodies.length, 1);
  assert.equal(promptBodies[0].text, "/etc/hosts explanation");
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
});

test("persisted composer drafts restore on reload and stay isolated per chat plus landing", { timeout: 20_000 }, async (t) => {
  const storage = memoryStorage({
    "pi_kit_composer_drafts_v1": JSON.stringify({
      __landing__: { text: "landing draft", height: "auto" },
      "chat-a": { text: "chat A line 1\nchat A line 2", height: "60px" },
    }),
  });
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    storage,
    location: "http://localhost/?chat=chat-a",
    fetch: async (path) => {
      if (path === "/api/sessions") return jsonResponse({ sessions });
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: sessions[0], messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: sessions[1], messages: [] });
      }
      return undefined;
    },
  });
  await flush(20);
  const input = chat.elements["prompt-input"];
  assert.equal(input.value, "chat A line 1\nchat A line 2", "loading a chat URL restores its persisted draft");
  assert.equal(input.style.height, "60px", "loading a chat URL restores the stored auto-height");
  assert.equal(
    JSON.parse(storage.getItem("pi_kit_composer_drafts_v1")).__landing__.text,
    "landing draft",
    "opening a chat URL does not overwrite the persisted landing draft",
  );

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  assert.equal(input.value, "", "chat B has its own empty draft");
  input.value = "chat B draft";
  input.dispatchEvent("input");
  assert.equal(JSON.parse(storage.getItem("pi_kit_composer_drafts_v1"))["chat-b"].text, "chat B draft");

  chat.locationStub.href = "http://localhost/";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(chat.elements["chat-title"].textContent, "New chat");
  assert.equal(input.value, "landing draft", "back navigation to the landing restores its persisted draft");

  chat.locationStub.href = "http://localhost/?chat=chat-b";
  chat.dispatchWindowEvent("popstate");
  await flush();
  assert.equal(input.value, "chat B draft", "forward navigation restores chat B's persisted draft");

  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(input.value, "chat A line 1\nchat A line 2");
  assert.equal(input.style.height, "60px");
});

test("landing submit handoff persists the draft on the created chat and clears landing storage", { timeout: 20_000 }, async (t) => {
  const storage = memoryStorage();
  const created = { id: "chat-new", title: "New chat", busy: false };
  let isCreated = false;
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    storage,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions" && (init.method ?? "GET") === "POST") {
        isCreated = true;
        return jsonResponse({ session: created });
      }
      if (path === "/api/sessions") return jsonResponse({ sessions: isCreated ? [created] : [] });
      if (path === "/api/sessions/chat-new?limit=30") return jsonResponse({ summary: created, messages: [] });
      if (path === "/api/sessions/chat-new/prompt") {
        return jsonResponse({ code: "invalid_prompt", message: "bad prompt" }, false, 400);
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  input.value = "created draft";
  input.dispatchEvent("input");
  chat.elements["prompt-form"].requestSubmit();
  await flush(40);
  assert.equal(new URL(chat.locationStub.href).searchParams.get("chat"), "chat-new");
  assert.equal(input.value, "created draft", "a failed prompt keeps the draft attached to the created chat");
  assert.equal(chat.elements["composer-error"].hidden, false);
  const persisted = JSON.parse(storage.getItem("pi_kit_composer_drafts_v1"));
  assert.equal(persisted["chat-new"].text, "created draft");
  assert.equal(Object.hasOwn(persisted, "__landing__"), false, "the landing key is removed after handoff");
});

test("successful send, delete, and logout clear persisted drafts while rollback restores them", { timeout: 20_000 }, async (t) => {
  const storage = memoryStorage();
  let sessionsList = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  let promptCalls = 0;
  const chat = await mountChat(t, {
    sessions: sessionsList,
    locale: "en",
    storage,
    location: "http://localhost/?chat=chat-a",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions") return jsonResponse({ sessions: sessionsList });
      if (path === "/api/sessions/chat-a?limit=30" && method === "GET") {
        return jsonResponse({ summary: sessionsList[0], messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30" && method === "GET") {
        return jsonResponse({ summary: sessionsList[1], messages: [] });
      }
      if (path === "/api/sessions/chat-a/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) {
          return jsonResponse({ code: "invalid_prompt", message: "bad" }, false, 400);
        }
        return jsonResponse({ accepted: true });
      }
      if (path === "/api/sessions/chat-a" && method === "DELETE") {
        sessionsList = sessionsList.filter((session) => session.id !== "chat-a");
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      return undefined;
    },
  });
  await flush();
  const input = chat.elements["prompt-input"];

  input.value = "rejected draft";
  input.dispatchEvent("input");
  assert.equal(JSON.parse(storage.getItem("pi_kit_composer_drafts_v1"))["chat-a"].text, "rejected draft");
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(chat.elements["composer-error"].hidden, false);
  assert.equal(input.value, "rejected draft");
  assert.equal(
    JSON.parse(storage.getItem("pi_kit_composer_drafts_v1"))["chat-a"].text,
    "rejected draft",
    "rollback restores the persisted draft",
  );

  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(input.value, "");
  assert.equal(chat.elements["composer-error"].hidden, true);
  assert.equal(
    Object.hasOwn(JSON.parse(storage.getItem("pi_kit_composer_drafts_v1") ?? "{}"), "chat-a"),
    false,
    "successful send clears the persisted draft",
  );

  input.value = "delete me";
  input.dispatchEvent("input");
  assert.equal(JSON.parse(storage.getItem("pi_kit_composer_drafts_v1"))["chat-a"].text, "delete me");
  const rowA = chat.elements["session-list"].querySelectorAll(".session-row")
    .find((row) => row.dataset.sessionId === "chat-a");
  assert.ok(rowA !== undefined);
  rowA.querySelector(".session-delete").click();
  await flush(30);
  assert.equal(
    Object.hasOwn(JSON.parse(storage.getItem("pi_kit_composer_drafts_v1") ?? "{}"), "chat-a"),
    false,
    "deleting a chat clears its persisted draft",
  );

  input.value = "logout secret";
  input.dispatchEvent("input");
  assert.ok(storage.getItem("pi_kit_composer_drafts_v1") !== null);
  chat.elements["logout-form"].dispatchEvent("submit");
  assert.equal(storage.getItem("pi_kit_composer_drafts_v1"), null, "logout clears every persisted draft");
});

test("unavailable or quota-failing composer draft storage never breaks chat", { timeout: 20_000 }, async (t) => {
  const throwingStorage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("quota"); },
    removeItem() { throw new Error("blocked"); },
  };
  const sessions = [
    { id: "chat-a", title: "Chat A", busy: false },
    { id: "chat-b", title: "Chat B", busy: false },
  ];
  const submitted = [];
  const chat = await mountChat(t, {
    sessions,
    locale: "en",
    storage: throwingStorage,
    fetch: async (path, init = {}) => {
      if (path === "/api/sessions") return jsonResponse({ sessions });
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse({ summary: sessions[0], messages: [] });
      if (path === "/api/sessions/chat-b?limit=30") return jsonResponse({ summary: sessions[1], messages: [] });
      if (path === "/api/sessions/chat-a/prompt") {
        submitted.push(JSON.parse(init.body));
        return jsonResponse({ accepted: true });
      }
      return undefined;
    },
  });
  const input = chat.elements["prompt-input"];
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  input.value = "in-memory draft";
  input.dispatchEvent("input");
  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush();
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  assert.equal(input.value, "in-memory draft", "in-memory per-chat drafts still work without storage");
  chat.elements["prompt-form"].requestSubmit();
  await flush(30);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].text, "in-memory draft");
  assert.equal(input.value, "");
  assert.doesNotThrow(() => chat.elements["logout-form"].dispatchEvent("submit"));
});

test("assistant Markdown renders same-origin relative links and rejects unsafe values", { timeout: 20_000 }, async (t) => {
  const payload = [
    "[file](/artifacts/chat-a/report.md)",
    "[protocol](//evil.example/x)",
    "[back](/\\evil.example)",
    "[creds](https://user:pass@example.com/x)",
    "[js](javascript:alert(1))",
    "[mail](mailto:a@example.com)",
  ].join("\n\n");
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [{ id: "assistant-links", role: "assistant", text: payload }],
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
  const anchor = chat.elements.messages.querySelector("a");
  assert.ok(anchor);
  const anchors = collectElements(chat.elements.messages, (element) => element.tagName === "a");
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].textContent, "file");
  assert.equal(anchors[0].getAttribute("href"), "/artifacts/chat-a/report.md");
  assert.equal(anchors[0].getAttribute("target"), "_blank");
  assert.equal(anchors[0].getAttribute("rel"), "noopener noreferrer");
  assert.equal(anchors[1].textContent, "mail");
  assert.equal(anchors[1].getAttribute("href"), "mailto:a@example.com");
  const text = chat.elements.messages.querySelector(".message-text").textContent;
  assert.match(text, /protocol/);
  assert.match(text, /back/);
  assert.match(text, /creds/);
  assert.match(text, /js/);
  assert.doesNotMatch(text, /\/\/evil\.example|user:pass|javascript:/);
});

test("chat artifacts panel lists previews uploads replaces deletes and refreshes", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
  };
  let entries = [
    { name: "report.md", size: 17, mtimeMs: 1000, kind: "markdown" },
    { name: "demo.html", size: 20, mtimeMs: 1100, kind: "html" },
    { name: "img.png", size: 4, mtimeMs: 1200, kind: "image" },
    { name: "data.json", size: 11, mtimeMs: 1300, kind: "json" },
    { name: "blob.bin", size: 5, mtimeMs: 1400, kind: "other" },
  ];
  let reportText = "# Report\n\n**bold**";
  const previewRequests = [];
  const uploadBodies = [];
  const deletes = [];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    confirm: () => true,
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") {
        return jsonResponse({ artifacts: entries });
      }
      if (path === "/api/artifacts/chat-a" && method === "POST") {
        uploadBodies.push({ path, body: JSON.parse(init.body) });
        return jsonResponse({ code: "artifact_exists", message: "exists" }, false, 409);
      }
      if (path === "/api/artifacts/chat-a?replace=1" && method === "POST") {
        const body = JSON.parse(init.body);
        uploadBodies.push({ path, body });
        entries = [
          ...entries.filter((entry) => entry.name !== body.name),
          { name: body.name, size: Buffer.from(body.data, "base64").length, mtimeMs: 2000, kind: "markdown" },
        ];
        return jsonResponse({ artifact: entries.at(-1), url: `/artifacts/chat-a/${body.name}` });
      }
      if (path.startsWith("/api/artifacts/chat-a/") && method === "DELETE") {
        const name = decodeURIComponent(path.slice("/api/artifacts/chat-a/".length));
        deletes.push(name);
        entries = entries.filter((entry) => entry.name !== name);
        return jsonResponse({ deleted: true, name });
      }
      if (path.startsWith("/artifacts/chat-a/")) {
        previewRequests.push(path);
        if (path.startsWith("/artifacts/chat-a/report.md")) return textResponse(reportText, true, 200);
        if (path.startsWith("/artifacts/chat-a/data.json")) return textResponse('{"ok":true}', true, 200);
        if (path.startsWith("/artifacts/chat-a/uploaded.md")) return textResponse("uploaded body", true, 200);
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  const toggle = chat.elements["artifacts-toggle"];
  const panel = chat.elements["artifacts-panel"];
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.textContent, "Files (5)");
  assert.equal(panel.hidden, true);

  toggle.click();
  await flush(20);
  assert.equal(panel.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(chat.windowStub.document, undefined);
  assert.equal(chat.elements["app-shell"].dataset.artifactsOpen, "true");
  const items = chat.elements["artifacts-list"].querySelectorAll(".artifact-item");
  assert.equal(items.length, 5);

  const itemByName = (name) => chat.elements["artifacts-list"].querySelectorAll(".artifact-item")
    .find((item) => item.dataset.name === name);
  itemByName("report.md").querySelector(".artifact-select").click();
  await flush(20);
  const markdownPreview = chat.elements["artifact-preview"].querySelector(".artifact-preview-markdown");
  assert.ok(markdownPreview);
  assert.equal(markdownPreview.querySelector("h1").textContent, "Report");
  assert.equal(markdownPreview.querySelector("strong").textContent, "bold");
  assert.match(previewRequests.at(-1), /\/artifacts\/chat-a\/report\.md\?v=1000-17$/);
  const openLink = itemByName("report.md").querySelector(".artifact-open");
  assert.equal(openLink.getAttribute("href"), "/artifacts/chat-a/report.md");
  assert.equal(openLink.getAttribute("target"), "_blank");
  assert.equal(openLink.getAttribute("rel"), "noopener noreferrer");
  const downloadLink = itemByName("report.md").querySelector(".artifact-download");
  assert.equal(downloadLink.getAttribute("href"), "/artifacts/chat-a/report.md?download=1");

  itemByName("demo.html").querySelector(".artifact-select").click();
  await flush();
  const frame = chat.elements["artifact-preview"].querySelector("iframe");
  assert.ok(frame);
  assert.equal(frame.getAttribute("sandbox"), "allow-downloads");
  assert.equal(frame.getAttribute("src"), "/artifacts/chat-a/demo.html?v=1100-20");
  assert.equal(
    chat.elements["artifact-preview"].querySelector(".artifact-preview-actions").querySelector(".artifact-open").getAttribute("href"),
    "/artifacts/chat-a/demo.html",
  );

  itemByName("img.png").querySelector(".artifact-select").click();
  await flush();
  const image = chat.elements["artifact-preview"].querySelector("img");
  assert.ok(image);
  assert.equal(image.getAttribute("src"), "/artifacts/chat-a/img.png?v=1200-4");
  assert.equal(image.getAttribute("alt"), "img.png");

  itemByName("data.json").querySelector(".artifact-select").click();
  await flush(20);
  const pre = chat.elements["artifact-preview"].querySelector("pre");
  assert.ok(pre);
  assert.equal(pre.textContent, '{"ok":true}');

  itemByName("blob.bin").querySelector(".artifact-select").click();
  await flush();
  const binaryCard = chat.elements["artifact-preview"].querySelector(".artifact-binary-card");
  assert.ok(binaryCard);
  assert.equal(binaryCard.querySelector(".artifact-name").textContent, "blob.bin");
  assert.equal(binaryCard.querySelector(".artifact-download").getAttribute("href"), "/artifacts/chat-a/blob.bin?download=1");
  assert.equal(chat.elements["artifact-preview"].querySelector("iframe"), null);
  assert.equal(chat.elements["artifact-preview"].querySelector("pre"), null);

  itemByName("report.md").querySelector(".artifact-select").click();
  await flush(20);
  entries = entries.map((entry) => entry.name === "report.md" ? { ...entry, size: 18, mtimeMs: 2000 } : entry);
  reportText = "# Updated\n\nnew body";
  chat.setVisibility("visible");
  await flush(20);
  assert.match(previewRequests.at(-1), /\/artifacts\/chat-a\/report\.md\?v=2000-18$/);
  assert.equal(chat.elements["artifact-preview"].querySelector("h1").textContent, "Updated");

  entries = entries.map((entry) => entry.name === "report.md" ? { ...entry, size: 19, mtimeMs: 3000 } : entry);
  reportText = "# Polled\n\npolled body";
  await delay(2700);
  await flush(30);
  assert.match(previewRequests.at(-1), /\/artifacts\/chat-a\/report\.md\?v=3000-19$/);
  assert.equal(chat.elements["artifact-preview"].querySelector("h1").textContent, "Polled");
  assert.equal(toggle.textContent, "Files (5)");

  const uploadInput = chat.elements["artifact-upload-input"];
  uploadInput.files = [makeAttachmentFile("uploaded.md", { type: "text/markdown", text: "upload body" })];
  uploadInput.dispatchEvent("change");
  await flush(30);
  assert.equal(uploadBodies.length, 2);
  assert.equal(uploadBodies[0].path, "/api/artifacts/chat-a");
  assert.equal(uploadBodies[0].body.name, "uploaded.md");
  assert.equal(uploadBodies[0].body.data, Buffer.from("upload body").toString("base64"));
  assert.equal(uploadBodies[1].path, "/api/artifacts/chat-a?replace=1");
  assert.ok(chat.confirmCalls.includes('"uploaded.md" already exists. Replace it?'));
  assert.equal(toggle.textContent, "Files (6)");
  assert.equal(chat.elements["artifact-upload-input"].value, "");
  await flush(20);
  assert.equal(chat.elements["artifact-preview"].querySelector(".artifact-preview-markdown").textContent.includes("uploaded body"), true);
  assert.equal(chat.elements["artifact-preview"].querySelector("pre"), null);

  itemByName("report.md").querySelector(".artifact-delete").click();
  await flush(20);
  assert.deepEqual(deletes, ["report.md"]);
  assert.ok(chat.confirmCalls.includes('Delete "report.md"?'));
  assert.equal(toggle.textContent, "Files (5)");
  assert.equal(itemByName("report.md"), undefined);

  toggle.click();
  assert.equal(panel.hidden, true);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(chat.elements["app-shell"].dataset.artifactsOpen, "false");
});

test("chat artifacts uploads multiple files sequentially with per-file conflicts and failures", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
  };
  let entries = [
    { name: "keep.txt", size: 4, mtimeMs: 1000, kind: "text" },
    { name: "replace.txt", size: 3, mtimeMs: 1001, kind: "text" },
  ];
  const uploads = [];
  const listRequests = [];
  let activeUploads = 0;
  let maxActiveUploads = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    confirm: (message) => !message.includes('"keep.txt"'),
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") {
        listRequests.push(path);
        return jsonResponse({ artifacts: entries });
      }
      if ((path === "/api/artifacts/chat-a" || path === "/api/artifacts/chat-a?replace=1") && method === "POST") {
        const body = JSON.parse(init.body);
        activeUploads += 1;
        maxActiveUploads = Math.max(maxActiveUploads, activeUploads);
        uploads.push({ path, name: body.name });
        await delay(2);
        activeUploads -= 1;
        if (path === "/api/artifacts/chat-a" && (body.name === "keep.txt" || body.name === "replace.txt")) {
          return jsonResponse({ code: "artifact_exists", message: "exists" }, false, 409);
        }
        if (body.name === "reject.txt") {
          return jsonResponse({ code: "artifact_too_large", message: "too large" }, false, 413);
        }
        const content = Buffer.from(body.data, "base64");
        entries = [
          ...entries.filter((entry) => entry.name !== body.name),
          {
            name: body.name,
            size: content.byteLength,
            mtimeMs: 3000 + uploads.length,
            kind: body.name.endsWith(".md") ? "markdown" : "text",
          },
        ];
        return jsonResponse({ artifact: entries.at(-1), url: `/artifacts/chat-a/${body.name}` });
      }
      if (path.startsWith("/artifacts/chat-a/last.md")) return textResponse("# Last\n\nlast body", true, 200);
      if (path.startsWith("/artifacts/chat-a/")) return textResponse("body", true, 200);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  const toggle = chat.elements["artifacts-toggle"];
  const panel = chat.elements["artifacts-panel"];
  toggle.click();
  await flush(20);
  assert.equal(panel.hidden, false);

  const uploadInput = chat.elements["artifact-upload-input"];
  uploadInput.files = [
    makeAttachmentFile("first.txt", { text: "first" }),
    makeAttachmentFile("keep.txt", { text: "keep-new" }),
    makeAttachmentFile("replace.txt", { text: "replaced" }),
    makeAttachmentFile("reject.txt", { text: "rejected" }),
    makeAttachmentFile("last.md", { type: "text/markdown", text: "# Last" }),
  ];
  const listBefore = listRequests.length;
  uploadInput.dispatchEvent("change");
  await delay(100);
  await flush(40);

  assert.equal(maxActiveUploads, 1);
  assert.deepEqual(
    uploads.map((upload) => upload.name),
    ["first.txt", "keep.txt", "replace.txt", "replace.txt", "reject.txt", "last.md"],
  );
  assert.equal(uploads[3].path, "/api/artifacts/chat-a?replace=1");
  assert.deepEqual(chat.confirmCalls, [
    '"keep.txt" already exists. Replace it?',
    '"replace.txt" already exists. Replace it?',
  ]);
  assert.equal(listRequests.length, listBefore + 1);
  assert.deepEqual(entries.map((entry) => entry.name).sort(), ["first.txt", "keep.txt", "last.md", "replace.txt"]);
  assert.equal(entries.find((entry) => entry.name === "keep.txt").size, 4);
  assert.equal(entries.find((entry) => entry.name === "replace.txt").size, Buffer.byteLength("replaced"));
  assert.equal(toggle.textContent, "Files (4)");
  assert.equal(uploadInput.value, "");
  assert.equal(chat.elements["artifacts-status"].hidden, true);
  assert.equal(chat.elements["artifacts-status"].textContent, "");
  assert.equal(chat.elements["artifacts-error"].hidden, false);
  assert.equal(chat.elements["artifacts-error"].textContent, "The file is too large. Choose a smaller file.");
  const lastItem = chat.elements["artifacts-list"].querySelectorAll(".artifact-item")
    .find((item) => item.dataset.name === "last.md");
  assert.ok(lastItem);
  assert.equal(lastItem.dataset.selected, "true");
  const preview = chat.elements["artifact-preview"].querySelector(".artifact-preview-markdown");
  assert.ok(preview);
  assert.equal(preview.querySelector("h1").textContent, "Last");
});

test("failed artifact upload error persists across artifact polling until the next user action", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
  };
  let entries = [];
  let failList = false;
  let failDelete = false;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") {
        if (failList) return jsonResponse({ code: "server_error", message: "boom" }, false, 500);
        return jsonResponse({ artifacts: entries });
      }
      if (path === "/api/artifacts/chat-a" && method === "POST") {
        const body = JSON.parse(init.body);
        if (body.name === "reject.txt") {
          return jsonResponse({ code: "artifact_too_large", message: "too large" }, false, 413);
        }
        const content = Buffer.from(body.data, "base64");
        entries = [{ name: body.name, size: content.byteLength, mtimeMs: 2000, kind: "text" }];
        return jsonResponse({ artifact: entries[0], url: `/artifacts/chat-a/${body.name}` });
      }
      if (path.startsWith("/api/artifacts/chat-a/") && method === "DELETE") {
        if (failDelete) return jsonResponse({ code: "server_error", message: "boom" }, false, 500);
        entries = entries.filter((entry) => entry.name !== "good.txt");
        return jsonResponse({ deleted: true, name: "good.txt" });
      }
      if (path.startsWith("/artifacts/chat-a/")) return textResponse("ok", true, 200);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  chat.elements["artifacts-toggle"].click();
  await flush(20);
  const uploadInput = chat.elements["artifact-upload-input"];
  const error = chat.elements["artifacts-error"];
  uploadInput.files = [makeAttachmentFile("reject.txt", { text: "rejected" })];
  uploadInput.dispatchEvent("change");
  await flush(40);
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, "The file is too large. Choose a smaller file.");

  t.mock.timers.tick(2500);
  await flush(40);
  assert.equal(error.hidden, false, "polling keeps the actionable upload error visible");
  assert.equal(error.textContent, "The file is too large. Choose a smaller file.");

  uploadInput.files = [makeAttachmentFile("good.txt", { text: "good" })];
  uploadInput.dispatchEvent("change");
  await flush(40);
  assert.equal(error.hidden, true, "the next successful upload clears the stale upload error");
  assert.equal(chat.elements["artifacts-toggle"].textContent, "Files (1)");

  failList = true;
  t.mock.timers.tick(2500);
  await flush(40);
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, "Could not load files. Try again.");
  failList = false;
  t.mock.timers.tick(2500);
  await flush(40);
  assert.equal(error.hidden, true, "a successful refresh still clears stale list errors");

  failDelete = true;
  const item = chat.elements["artifacts-list"].querySelectorAll(".artifact-item")
    .find((entry) => entry.dataset.name === "good.txt");
  item.querySelector(".artifact-delete").click();
  await flush(20);
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, "Could not delete the file. Try again.");
  failDelete = false;
  t.mock.timers.tick(2500);
  await flush(40);
  assert.equal(error.hidden, true, "a successful refresh still clears stale action errors");
});

test("chat artifacts batch upload guards overlapping selections until the whole batch finishes", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
  };
  let entries = [];
  const gate = deferred();
  const uploads = [];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") return jsonResponse({ artifacts: entries });
      if (path === "/api/artifacts/chat-a" && method === "POST") {
        const body = JSON.parse(init.body);
        uploads.push(body.name);
        if (body.name === "one.txt") await gate.promise;
        const content = Buffer.from(body.data, "base64");
        entries = [
          ...entries.filter((entry) => entry.name !== body.name),
          { name: body.name, size: content.byteLength, mtimeMs: 2000 + uploads.length, kind: "text" },
        ];
        return jsonResponse({ artifact: entries.at(-1), url: `/artifacts/chat-a/${body.name}` });
      }
      if (path.startsWith("/artifacts/chat-a/")) return textResponse("body", true, 200);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  chat.elements["artifacts-toggle"].click();
  await flush(20);

  const uploadInput = chat.elements["artifact-upload-input"];
  uploadInput.files = [
    makeAttachmentFile("one.txt", { text: "one" }),
    makeAttachmentFile("two.txt", { text: "two" }),
  ];
  uploadInput.dispatchEvent("change");
  await flush(20);
  assert.deepEqual(uploads, ["one.txt"]);
  assert.equal(chat.elements["artifacts-status"].hidden, false);
  assert.equal(chat.elements["artifacts-status"].textContent, "Uploading…");

  uploadInput.files = [makeAttachmentFile("three.txt", { text: "three" })];
  uploadInput.value = "three.txt";
  uploadInput.dispatchEvent("change");
  assert.equal(uploadInput.value, "");
  assert.deepEqual(uploads, ["one.txt"]);

  gate.resolve();
  await flush(50);
  assert.deepEqual(uploads, ["one.txt", "two.txt"]);
  assert.equal(chat.elements["artifacts-toggle"].textContent, "Files (2)");
  assert.equal(uploadInput.value, "");
  assert.equal(chat.elements["artifacts-status"].hidden, true);
  const twoItem = chat.elements["artifacts-list"].querySelectorAll(".artifact-item")
    .find((item) => item.dataset.name === "two.txt");
  assert.ok(twoItem);
  assert.equal(twoItem.dataset.selected, "true");
});

test("chat artifacts upload releases the batch before the trailing refresh so the next selection is accepted", { timeout: 20_000 }, async (t) => {
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
  };
  let entries = [{ name: "report.md", size: 4, mtimeMs: 1000, kind: "markdown" }];
  const uploads = [];
  const listGate = deferred();
  t.after(() => { listGate.resolve(); });
  let gateNextList = false;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    autoConfirmInline: false,
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") {
        if (gateNextList) {
          gateNextList = false;
          await listGate.promise;
        }
        return jsonResponse({ artifacts: entries });
      }
      if (path === "/api/artifacts/chat-a" && method === "POST") {
        const body = JSON.parse(init.body);
        uploads.push(body.name);
        return jsonResponse({ code: "artifact_exists", message: "exists" }, false, 409);
      }
      if (path === "/api/artifacts/chat-a?replace=1" && method === "POST") {
        const body = JSON.parse(init.body);
        uploads.push(`${body.name}?replace=1`);
        entries = [{
          name: body.name,
          size: Buffer.from(body.data, "base64").length,
          mtimeMs: 2000,
          kind: "markdown",
        }];
        return jsonResponse({ artifact: entries[0], url: `/artifacts/chat-a/${body.name}` });
      }
      if (path.startsWith("/artifacts/chat-a/")) return textResponse("# Report\n\nupdated", true, 200);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  chat.elements["artifacts-toggle"].click();
  await flush(20);

  const uploadInput = chat.elements["artifact-upload-input"];
  const conflictRow = () => chat.elements["artifacts-list"].querySelector(".artifact-conflict-row");
  uploadInput.files = [makeAttachmentFile("report.md", { type: "text/markdown", text: "first" })];
  uploadInput.value = "report.md";
  uploadInput.dispatchEvent("change");
  await flush(20);
  assert.deepEqual(uploads, ["report.md"]);
  assert.ok(conflictRow(), "the first conflict row renders");

  gateNextList = true;
  conflictRow().querySelector(".inline-confirm-cancel").click();
  await flush(10);
  uploadInput.files = [makeAttachmentFile("report.md", { type: "text/markdown", text: "second" })];
  uploadInput.value = "report.md";
  uploadInput.dispatchEvent("change");
  await flush(20);
  assert.deepEqual(uploads, ["report.md", "report.md"], "the next selection uploads while the previous refresh is still pending");
  const secondConflict = conflictRow();
  assert.ok(secondConflict, "the second conflict row renders");
  secondConflict.querySelector(".inline-confirm-confirm").click();
  await flush(20);
  assert.deepEqual(uploads, ["report.md", "report.md", "report.md?replace=1"]);
  assert.equal(conflictRow(), null);

  listGate.resolve();
  await flush(20);
  assert.equal(conflictRow(), null);
  assert.equal(chat.elements["artifacts-status"].hidden, true);
});

test("chat artifacts batch upload stops remaining files when the chat switches", { timeout: 20_000 }, async (t) => {
  const gate = deferred();
  const uploads = [];
  let entriesA = [];
  const chat = await mountChat(t, {
    sessions: [
      { id: "chat-a", title: "Chat A", busy: false },
      { id: "chat-b", title: "Chat B", busy: false },
    ],
    locale: "en",
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-b?limit=30") {
        return jsonResponse({ summary: { id: "chat-b", title: "Chat B", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") return jsonResponse({ artifacts: entriesA });
      if (path === "/api/artifacts/chat-b" && method === "GET") return jsonResponse({ artifacts: [] });
      if (path === "/api/artifacts/chat-a" && method === "POST") {
        const body = JSON.parse(init.body);
        uploads.push(body.name);
        if (body.name === "first.txt") await gate.promise;
        const content = Buffer.from(body.data, "base64");
        entriesA = [
          ...entriesA.filter((entry) => entry.name !== body.name),
          { name: body.name, size: content.byteLength, mtimeMs: 2000 + uploads.length, kind: "text" },
        ];
        return jsonResponse({ artifact: entriesA.at(-1), url: `/artifacts/chat-a/${body.name}` });
      }
      if (path.startsWith("/artifacts/chat-a/")) return textResponse("body", true, 200);
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  chat.elements["artifacts-toggle"].click();
  await flush(20);
  const uploadInput = chat.elements["artifact-upload-input"];
  uploadInput.files = [
    makeAttachmentFile("first.txt", { text: "first" }),
    makeAttachmentFile("second.txt", { text: "second" }),
  ];
  uploadInput.dispatchEvent("change");
  await flush(20);
  assert.deepEqual(uploads, ["first.txt"]);

  chat.elements["session-list"].querySelectorAll(".session-item")[1].click();
  await flush(30);
  assert.equal(chat.elements["chat-title"].textContent, "Chat B");
  gate.resolve();
  await flush(50);

  assert.deepEqual(uploads, ["first.txt"]);
  assert.equal(chat.elements["artifacts-toggle"].textContent, "Files (0)");
  assert.equal(chat.elements["artifacts-error"].hidden, true);
  assert.equal(chat.elements["artifacts-status"].hidden, true);
  assert.equal(uploadInput.value, "");
});

test("inline confirmations keep one active, restore focus on cancel, and block duplicate confirm requests", { timeout: 20_000 }, async (t) => {
  let entries = [
    { name: "a.md", size: 1, mtimeMs: 1000, kind: "markdown" },
    { name: "b.md", size: 1, mtimeMs: 1001, kind: "markdown" },
  ];
  const deleteGate = deferred();
  let artifactDeletes = 0;
  let sessionDeletes = 0;
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    autoConfirmInline: false,
    fetch: async (path, init = {}) => {
      const method = init.method ?? "GET";
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a" && method === "GET") return jsonResponse({ artifacts: entries });
      if (path === "/api/artifacts/chat-a/a.md" && method === "DELETE") {
        artifactDeletes += 1;
        await deleteGate.promise;
        entries = entries.filter((entry) => entry.name !== "a.md");
        return jsonResponse({ deleted: true, name: "a.md" });
      }
      if (path === "/api/sessions/chat-a" && method === "DELETE") {
        sessionDeletes += 1;
        return jsonResponse({ deleted: true, id: "chat-a" });
      }
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  const sessionDelete = () => actionButton(sessionRows(chat)[0], "session-delete");
  sessionDelete().click();
  assert.equal(sessionDeletes, 0);
  const chatCancel = sessionRows(chat)[0].querySelector(".inline-confirm-cancel");
  assert.ok(chatCancel);
  assert.equal(chat.document.activeElement, chatCancel, "the cancel control receives focus on open");

  chat.elements["artifacts-toggle"].click();
  await flush(20);
  const itemByName = (name) => chat.elements["artifacts-list"].querySelectorAll(".artifact-item")
    .find((item) => item.dataset.name === name);
  itemByName("a.md").querySelector(".artifact-delete").click();
  assert.equal(sessionRows(chat)[0].querySelector(".inline-confirm"), null, "opening a new confirmation cancels the previous one");
  const artifactCancel = itemByName("a.md").querySelector(".inline-confirm-cancel");
  assert.ok(artifactCancel);
  assert.equal(chat.document.activeElement, artifactCancel, "the newest cancel control receives focus");

  const escape = chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assert.equal(chat.elements["artifacts-panel"].hidden, false, "Escape cancels the confirmation before closing the panel");
  assert.equal(itemByName("a.md").querySelector(".inline-confirm"), null);
  assert.equal(chat.document.activeElement, itemByName("a.md").querySelector(".artifact-delete"), "cancel restores focus to the trigger");

  itemByName("a.md").querySelector(".artifact-delete").click();
  itemByName("a.md").querySelector(".inline-confirm-confirm").click();
  await flush(2);
  assert.equal(artifactDeletes, 1);
  const busyConfirm = itemByName("a.md").querySelector(".inline-confirm-confirm");
  const busyCancel = itemByName("a.md").querySelector(".inline-confirm-cancel");
  assert.equal(busyConfirm.disabled, true, "confirm is disabled while the request is in flight");
  assert.equal(busyCancel.disabled, true, "cancel is disabled while the request is in flight");
  busyConfirm.click();
  await flush(4);
  assert.equal(artifactDeletes, 1, "double activation does not duplicate the DELETE request");
  deleteGate.resolve();
  await flush(20);
  assert.equal(itemByName("a.md"), undefined);
});

test("stale task and artifact delete confirmations clear when their owner disappears so Escape closes the panel", { timeout: 20_000 }, async (t) => {
  const now = "2026-12-14T12:00:00.000Z";
  const task = (id, title) => ({
    version: 2,
    id,
    title,
    directory: `/projects/${id}`,
    status: "draft",
    objective: title,
    acceptanceCriteria: ["criterion"],
    scope: { in: [], out: [] },
    decisions: [],
    threatModel: "",
    verification: [],
    deliverable: "",
    links: {},
    briefSha256: null,
    createdAt: now,
    updatedAt: now,
  });
  const taskA = task("task-a", "Task A");
  const taskB = task("task-b", "Task B");
  let entries = [
    { name: "a.md", size: 1, mtimeMs: 1000, kind: "markdown" },
    { name: "b.md", size: 1, mtimeMs: 1001, kind: "markdown" },
  ];
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    autoConfirmInline: false,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/artifacts/chat-a") return jsonResponse({ artifacts: entries });
      if (path === "/api/tasks/chat-a") return jsonResponse({ tasks: [taskA, taskB] });
      if (path === "/api/tasks/chat-a/task-a") return jsonResponse({ task: taskA, brief: null, preview: "Task A" });
      if (path === "/api/tasks/chat-a/task-b") return jsonResponse({ task: taskB, brief: null, preview: "Task B" });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  const taskButton = (id) => chat.elements["tasks-list"].querySelectorAll(".task-item")
    .find((item) => item.dataset.taskId === id);
  taskButton("task-a").click();
  await flush(20);
  chat.elements["task-action-delete"].click();
  const taskCancel = chat.elements["task-detail-content"].querySelector(".inline-confirm-cancel");
  assert.ok(taskCancel);
  assert.equal(chat.document.activeElement, taskCancel);
  taskButton("task-b").click();
  await flush(20);
  assert.equal(chat.elements["task-detail-content"].querySelector(".inline-confirm"), null);
  const taskEscape = chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(taskEscape.defaultPrevented, true);
  assert.equal(chat.elements["tasks-panel"].hidden, true, "Escape closes Tasks once the stale confirmation is cleared");
  assert.equal(chat.document.activeElement, chat.elements["tasks-toggle"]);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  taskButton("task-a").click();
  await flush(20);
  assert.equal(
    chat.elements["task-detail-content"].querySelector(".inline-confirm"),
    null,
    "re-selecting task A does not resurrect its stale confirmation",
  );

  chat.elements["artifacts-toggle"].click();
  await flush(20);
  const artifactItem = (name) => chat.elements["artifacts-list"].querySelectorAll(".artifact-item")
    .find((item) => item.dataset.name === name);
  artifactItem("a.md").querySelector(".artifact-delete").click();
  const artifactCancel = artifactItem("a.md").querySelector(".inline-confirm-cancel");
  assert.ok(artifactCancel);
  assert.equal(chat.document.activeElement, artifactCancel);
  entries = entries.filter((entry) => entry.name !== "a.md");
  chat.setVisibility("visible");
  await flush(20);
  assert.equal(artifactItem("a.md"), undefined);
  assert.equal(chat.elements["artifacts-list"].querySelector(".inline-confirm"), null);
  const artifactEscape = chat.dispatchDocumentEvent("keydown", { key: "Escape" });
  assert.equal(artifactEscape.defaultPrevented, true);
  assert.equal(chat.elements["artifacts-panel"].hidden, true, "Escape closes Files once the stale confirmation is cleared");
  assert.equal(chat.document.activeElement, chat.elements["artifacts-toggle"]);
});

test("chat panel divider resizes Files and Tasks with pointer, keyboard, persistence, reset, and viewport clamping", { timeout: 20_000 }, async (t) => {
  const storage = memoryStorage();
  const snapshot = {
    summary: { id: "chat-a", title: "Chat A", busy: false },
    messages: [],
  };
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    storage,
    innerWidth: 1280,
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") return jsonResponse(snapshot);
      if (path === "/api/sessions/chat-a/commands") return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);

  const divider = chat.elements["chat-panel-resizer"];
  const shell = chat.elements["app-shell"];
  const body = chat.document.body;
  assert.equal(divider.hidden, true, "divider is hidden while no panel is open");
  assert.equal(divider.getAttribute("aria-valuemin"), "300");
  assert.equal(divider.getAttribute("aria-valuemax"), "674");
  assert.equal(divider.getAttribute("aria-valuenow"), "400");
  assert.equal(shell.style["--side-panel-width"], "400px");

  chat.elements["artifacts-toggle"].click();
  await flush(20);
  assert.equal(divider.hidden, false);
  assert.equal(chat.elements["artifacts-panel"].hidden, false);

  divider.dispatchEvent("pointerdown", { button: 0, pointerId: 7, clientX: 500 });
  assert.equal(body.classList.contains("chat-panel-resizing"), true);
  assert.equal(divider.hasPointerCapture(7), true);
  divider.dispatchEvent("pointermove", { pointerId: 7, clientX: 420 });
  assert.equal(divider.getAttribute("aria-valuenow"), "480");
  assert.equal(shell.style["--side-panel-width"], "480px");
  assert.equal(storage.getItem("pi_kit_chat_panel_width_v1"), "480");
  divider.dispatchEvent("pointerup", { pointerId: 7, clientX: 420 });
  assert.equal(body.classList.contains("chat-panel-resizing"), false);
  assert.equal(divider.hasPointerCapture(7), false);

  divider.dispatchEvent("pointerdown", { button: 0, pointerId: 8, clientX: 500 });
  divider.dispatchEvent("pointermove", { pointerId: 8, clientX: 540 });
  assert.equal(divider.getAttribute("aria-valuenow"), "440");
  divider.dispatchEvent("pointercancel", { pointerId: 8 });
  assert.equal(body.classList.contains("chat-panel-resizing"), false);
  assert.equal(divider.getAttribute("aria-valuenow"), "440");

  divider.dispatchEvent("pointerdown", { button: 0, pointerId: 9, clientX: 500 });
  divider.dispatchEvent("pointermove", { pointerId: 9, clientX: 520 });
  assert.equal(divider.getAttribute("aria-valuenow"), "420");
  divider.dispatchEvent("lostpointercapture", { pointerId: 9 });
  assert.equal(body.classList.contains("chat-panel-resizing"), false);

  divider.focus();
  const aspect = divider.dispatchEvent("keydown", { key: "ArrowLeft" });
  assert.equal(aspect.defaultPrevented, true);
  assert.equal(divider.getAttribute("aria-valuenow"), "444");
  divider.dispatchEvent("keydown", { key: "ArrowLeft", shiftKey: true });
  assert.equal(divider.getAttribute("aria-valuenow"), "540");
  divider.dispatchEvent("keydown", { key: "ArrowRight" });
  assert.equal(divider.getAttribute("aria-valuenow"), "516");
  divider.dispatchEvent("keydown", { key: "Home" });
  assert.equal(divider.getAttribute("aria-valuenow"), "300");
  divider.dispatchEvent("keydown", { key: "ArrowRight" });
  assert.equal(divider.getAttribute("aria-valuenow"), "300");
  divider.dispatchEvent("keydown", { key: "End" });
  assert.equal(divider.getAttribute("aria-valuenow"), "674");
  divider.dispatchEvent("keydown", { key: "ArrowLeft" });
  assert.equal(divider.getAttribute("aria-valuenow"), "674");
  assert.equal(shell.style["--side-panel-width"], "674px");

  divider.dispatchEvent("dblclick");
  assert.equal(divider.getAttribute("aria-valuenow"), "400");
  assert.equal(shell.style["--side-panel-width"], "400px");
  assert.equal(storage.getItem("pi_kit_chat_panel_width_v1"), "400");

  divider.dispatchEvent("keydown", { key: "ArrowLeft", shiftKey: true });
  assert.equal(divider.getAttribute("aria-valuenow"), "496");
  chat.elements["tasks-toggle"].click();
  await flush(20);
  assert.equal(divider.hidden, false);
  assert.equal(chat.elements["tasks-panel"].hidden, false);
  assert.equal(chat.elements["artifacts-panel"].hidden, true);
  assert.equal(divider.getAttribute("aria-valuenow"), "496");
  assert.equal(shell.style["--side-panel-width"], "496px");
  assert.equal(storage.getItem("pi_kit_chat_panel_width_v1"), "496");

  chat.setInnerWidth(1024);
  chat.dispatchWindowEvent("resize");
  assert.equal(divider.getAttribute("aria-valuemax"), "418");
  assert.equal(divider.getAttribute("aria-valuenow"), "418");
  assert.equal(shell.style["--side-panel-width"], "418px");
  assert.equal(storage.getItem("pi_kit_chat_panel_width_v1"), "496");

  chat.setInnerWidth(1280);
  chat.dispatchWindowEvent("resize");
  assert.equal(divider.getAttribute("aria-valuenow"), "496");

  chat.setInnerWidth(1023);
  chat.dispatchWindowEvent("resize");
  assert.equal(divider.hidden, true, "divider is hidden below 1024px");
  assert.equal(body.classList.contains("chat-panel-resizing"), false);

  chat.setInnerWidth(1024);
  chat.dispatchWindowEvent("resize");
  assert.equal(divider.hidden, false);
  assert.equal(divider.getAttribute("aria-valuenow"), "418");

  chat.elements["tasks-toggle"].click();
  assert.equal(divider.hidden, true);
});

test("chat panel divider ignores invalid stored widths and clamps restored widths", { timeout: 20_000 }, async (t) => {
  const storage = memoryStorage({ pi_kit_chat_panel_width_v1: "not-a-width" });
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    storage,
    innerWidth: 1280,
  });
  assert.equal(chat.elements["chat-panel-resizer"].getAttribute("aria-valuenow"), "400");
  assert.equal(chat.elements["app-shell"].style["--side-panel-width"], "400px");
});

test("chat panel divider clamps an oversized restored width to the current maximum", { timeout: 20_000 }, async (t) => {
  const storage = memoryStorage({ pi_kit_chat_panel_width_v1: "5000" });
  const chat = await mountChat(t, {
    sessions: [],
    locale: "en",
    storage,
    innerWidth: 1280,
  });
  assert.equal(chat.elements["chat-panel-resizer"].getAttribute("aria-valuenow"), "674");
  assert.equal(chat.elements["app-shell"].style["--side-panel-width"], "674px");
});

test("SSE error events localize mapped codes and fall back to generic text for unmapped provider errors", { timeout: 20_000 }, async (t) => {
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush();
  const events = chat.eventSources.find((source) => source.url === "/api/events");
  assert.ok(events !== undefined);
  events.emit({ type: "error", chatId: "chat-a", message: "provider failed" });
  await flush();
  let errors = chat.elements.messages.querySelectorAll(".message-error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].textContent, "Something went wrong. Try again.");
  assert.equal(chat.elements.messages.textContent.includes("provider failed"), false);

  events.emit({ type: "error", chatId: "chat-a", code: "engine_unavailable", message: "<html>raw</html>" });
  await flush();
  errors = chat.elements.messages.querySelectorAll(".message-error");
  assert.equal(errors.length, 2);
  assert.equal(errors[1].textContent, "The Pi engine is unavailable. Try again.");
  assert.equal(chat.elements.messages.textContent.includes("<html>raw</html>"), false);
});

test("tasks load errors localize mapped codes and fall back to the tasks load message", { timeout: 20_000 }, async (t) => {
  let tasksResponse = () => jsonResponse({ code: "unauthorized", message: "nope" }, false, 401);
  const chat = await mountChat(t, {
    sessions: [{ id: "chat-a", title: "Chat A", busy: false }],
    locale: "en",
    fetch: async (path) => {
      if (path === "/api/sessions/chat-a?limit=30") {
        return jsonResponse({ summary: { id: "chat-a", title: "Chat A", busy: false }, messages: [] });
      }
      if (path.endsWith("/commands")) return jsonResponse({ commands: [] });
      if (path === "/api/tasks/chat-a") return tasksResponse();
      return undefined;
    },
  });
  chat.elements["session-list"].querySelectorAll(".session-item")[0].click();
  await flush(20);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  assert.equal(chat.elements["tasks-error"].hidden, false);
  assert.equal(chat.elements["tasks-error"].textContent, "Your session is no longer valid. Sign in again.");

  tasksResponse = () => jsonResponse({ code: "internal_error", message: "boom" }, false, 500);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  assert.equal(chat.elements["tasks-error"].textContent, "Something went wrong on the server. Try again.");

  tasksResponse = () => jsonResponse({ code: "unmapped_tasks_error", message: "boom" }, false, 418);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  chat.elements["tasks-toggle"].click();
  await flush(20);
  assert.equal(chat.elements["tasks-error"].textContent, "Could not load tasks. Try again.");
});
