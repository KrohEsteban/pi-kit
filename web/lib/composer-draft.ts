import { MAX_PROMPT_CHARS } from "../../src/domain/prompt.js";

export const COMPOSER_DRAFTS_STORAGE_KEY = "pi_kit_composer_drafts_v1";

export interface ComposerDraftRecord {
  text: string;
  height: string;
}

export interface ComposerDraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ComposerDraftStore {
  read(key: string): ComposerDraftRecord | null;
  write(key: string, draft: ComposerDraftRecord): void;
  remove(key: string): void;
  clearAll(): void;
}

type SerializedDrafts = Record<string, ComposerDraftRecord>;

const HEIGHT_PATTERN = /^(?:auto|\d+(?:\.\d+)?px)$/;

function defaultComposerDraftStorage(): ComposerDraftStorage | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage !== null) return localStorage;
  } catch {
    // Browsers can throw when storage is blocked by policy.
  }
  if (typeof window !== "undefined") {
    try {
      const storage = (window as Window & { localStorage?: ComposerDraftStorage | null }).localStorage;
      if (storage !== undefined && storage !== null) return storage;
    } catch {
      // Private-mode or sandboxed windows can throw on access.
    }
  }
  return null;
}

function resolveStorage(
  provider: () => ComposerDraftStorage | null,
): ComposerDraftStorage | null {
  try {
    return provider();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKey(key: string): string | null {
  if (typeof key !== "string" || key.length === 0) return null;
  return key;
}

function sanitizeHeight(value: unknown): string {
  return typeof value === "string" && HEIGHT_PATTERN.test(value) ? value : "";
}

function parseDrafts(raw: string | null): SerializedDrafts {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const drafts: SerializedDrafts = {};
  for (const [key, value] of Object.entries(parsed)) {
    const normalizedKey = normalizeKey(key);
    if (normalizedKey === null || !isRecord(value)) continue;
    if (typeof value.text !== "string") continue;
    const text = value.text.slice(0, MAX_PROMPT_CHARS);
    if (text.length === 0) continue;
    drafts[normalizedKey] = { text, height: sanitizeHeight(value.height) };
  }
  return drafts;
}

function readDrafts(storage: ComposerDraftStorage): SerializedDrafts | null {
  try {
    return parseDrafts(storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeDrafts(storage: ComposerDraftStorage, drafts: SerializedDrafts): void {
  try {
    if (Object.keys(drafts).length === 0) {
      storage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
      return;
    }
    storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // Quota or blocked storage must never break the composer.
  }
}

/** Clears every persisted composer draft, for logout and the login page. */
export function clearPersistedComposerDrafts(
  storageProvider: () => ComposerDraftStorage | null = defaultComposerDraftStorage,
): void {
  const storage = resolveStorage(storageProvider);
  if (storage === null) return;
  try {
    storage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  } catch {
    // Storage failures are non-fatal; drafts still live in memory for this page.
  }
}

/**
 * Creates a namespaced per-chat draft store backed by localStorage with no-throw, in-memory-first
 * behavior when storage is unavailable or throws.
 */
export function createComposerDraftStore(
  storageProvider: () => ComposerDraftStorage | null = defaultComposerDraftStorage,
): ComposerDraftStore {
  return {
    read(key: string): ComposerDraftRecord | null {
      const normalizedKey = normalizeKey(key);
      if (normalizedKey === null) return null;
      const storage = resolveStorage(storageProvider);
      if (storage === null) return null;
      const drafts = readDrafts(storage);
      if (drafts === null) return null;
      const draft = drafts[normalizedKey];
      return draft === undefined ? null : { ...draft };
    },
    write(key: string, draft: ComposerDraftRecord): void {
      const normalizedKey = normalizeKey(key);
      if (normalizedKey === null) return;
      const storage = resolveStorage(storageProvider);
      if (storage === null) return;
      const drafts = readDrafts(storage);
      if (drafts === null) return;
      const text = draft.text.slice(0, MAX_PROMPT_CHARS);
      if (text.length === 0) {
        delete drafts[normalizedKey];
        writeDrafts(storage, drafts);
        return;
      }
      drafts[normalizedKey] = { text, height: sanitizeHeight(draft.height) };
      writeDrafts(storage, drafts);
    },
    remove(key: string): void {
      const normalizedKey = normalizeKey(key);
      if (normalizedKey === null) return;
      const storage = resolveStorage(storageProvider);
      if (storage === null) return;
      const drafts = readDrafts(storage);
      if (drafts === null) return;
      delete drafts[normalizedKey];
      writeDrafts(storage, drafts);
    },
    clearAll(): void {
      clearPersistedComposerDrafts(storageProvider);
    },
  };
}
