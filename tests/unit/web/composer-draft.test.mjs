import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  COMPOSER_DRAFTS_STORAGE_KEY,
  clearPersistedComposerDrafts,
  createComposerDraftStore,
} = await jiti.import(resolve("web/lib/composer-draft.ts"));
const { MAX_PROMPT_CHARS } = await jiti.import(resolve("src/domain/prompt.ts"));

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

test("composer drafts are namespaced and keyed per chat plus the landing key", () => {
  assert.equal(COMPOSER_DRAFTS_STORAGE_KEY, "pi_kit_composer_drafts_v1");
  const storage = memoryStorage();
  const store = createComposerDraftStore(() => storage);

  store.write("__landing__", { text: "landing draft", height: "3rem" });
  store.write("chat-a", { text: "draft A", height: "48px" });
  store.write("chat-b", { text: "draft B", height: "auto" });

  assert.deepEqual(store.read("__landing__"), { text: "landing draft", height: "" });
  assert.deepEqual(store.read("chat-a"), { text: "draft A", height: "48px" });
  assert.deepEqual(store.read("chat-b"), { text: "draft B", height: "auto" });
  assert.equal(store.read("chat-missing"), null);
  assert.deepEqual(
    Object.keys(JSON.parse(storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY))).sort(),
    ["__landing__", "chat-a", "chat-b"],
  );

  store.remove("chat-a");
  assert.equal(store.read("chat-a"), null);
  assert.equal(store.read("chat-b")?.text, "draft B");

  store.write("chat-b", { text: "", height: "48px" });
  assert.equal(store.read("chat-b"), null);
  assert.deepEqual(
    Object.keys(JSON.parse(storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY))),
    ["__landing__"],
  );

  store.clearAll();
  assert.equal(storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY), null);
});

test("composer drafts cap text at MAX_PROMPT_CHARS and discard malformed heights", () => {
  const storage = memoryStorage();
  const store = createComposerDraftStore(() => storage);
  const oversized = "x".repeat(MAX_PROMPT_CHARS + 25);
  store.write("chat-a", { text: oversized, height: "expression(evil)" });
  const draft = store.read("chat-a");
  assert.equal(draft?.text.length, MAX_PROMPT_CHARS);
  assert.equal(draft?.text, "x".repeat(MAX_PROMPT_CHARS));
  assert.equal(draft?.height, "");

  storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({
    "chat-b": { text: "valid", height: "200px" },
    "chat-c": { text: 42, height: "auto" },
    "chat-d": { text: "x".repeat(MAX_PROMPT_CHARS + 5), height: "12px" },
    broken: "not-an-object",
  }));
  assert.deepEqual(store.read("chat-b"), { text: "valid", height: "200px" });
  assert.equal(store.read("chat-c"), null);
  assert.equal(store.read("chat-d")?.text.length, MAX_PROMPT_CHARS);
  assert.equal(store.read("broken"), null);
});

test("composer drafts ignore corrupt or wrong-shape storage entries", () => {
  const storage = memoryStorage({ [COMPOSER_DRAFTS_STORAGE_KEY]: "{not json" });
  const store = createComposerDraftStore(() => storage);
  assert.equal(store.read("chat-a"), null);
  store.write("chat-a", { text: "recovered", height: "" });
  assert.equal(store.read("chat-a")?.text, "recovered");

  storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(["array"]));
  assert.equal(store.read("chat-a"), null);
});

test("composer draft storage failures never throw and clear works with a fixed key", () => {
  const throwing = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("quota"); },
    removeItem() { throw new Error("blocked"); },
  };
  const store = createComposerDraftStore(() => throwing);
  assert.equal(store.read("chat-a"), null);
  assert.doesNotThrow(() => store.write("chat-a", { text: "draft", height: "" }));
  assert.doesNotThrow(() => store.remove("chat-a"));
  assert.doesNotThrow(() => store.clearAll());
  assert.doesNotThrow(() => clearPersistedComposerDrafts(() => { throw new Error("unavailable"); }));

  const nullStore = createComposerDraftStore(() => null);
  assert.equal(nullStore.read("chat-a"), null);
  assert.doesNotThrow(() => nullStore.write("chat-a", { text: "draft", height: "" }));
  assert.doesNotThrow(() => nullStore.clearAll());

  const storage = memoryStorage({ [COMPOSER_DRAFTS_STORAGE_KEY]: JSON.stringify({ "chat-a": { text: "x", height: "" } }) });
  clearPersistedComposerDrafts(() => storage);
  assert.equal(storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY), null);
});
