import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  MAX_DELEGATION_BASE_ENTRIES,
  MAX_DELEGATION_BASE_FILE_BYTES,
  delegationBaseContextKey,
} from "../../../dist/domain/delegation-base.js";
import { FileDelegationBaseStore } from "../../../dist/infrastructure/delegation-base-store.js";

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function temporaryPaths(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-delegation-base-store-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    directory: join(home, "delegation"),
    file: join(home, "delegation", "bases.json"),
  };
}

function record(index) {
  return {
    contextKey: sha256(`context-${index}`),
    taskFingerprint: sha256(`task-${index}`),
    baseSha: (index + 1).toString(16).padStart(40, "0"),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  };
}

test("persists records across fresh store instances with owner-only modes and no temp files", (t) => {
  const paths = temporaryPaths(t);
  const first = record(1);
  const store = new FileDelegationBaseStore(paths.file);
  assert.equal(store.get(first.contextKey), null);
  store.put(first);
  assert.deepEqual(store.get(first.contextKey), first);
  assert.equal(statSync(dirname(paths.file)).mode & 0o777, 0o700);
  assert.equal(statSync(paths.file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(paths.directory), ["bases.json"]);

  const fresh = new FileDelegationBaseStore(paths.file);
  assert.deepEqual(fresh.get(first.contextKey), first);
  const file = JSON.parse(readFileSync(paths.file, "utf8"));
  assert.equal(file.version, 1);
  assert.deepEqual(file.entries, [first]);
});

test("replaces existing keys without duplicates and keeps the newest record", (t) => {
  const paths = temporaryPaths(t);
  const store = new FileDelegationBaseStore(paths.file);
  const first = record(1);
  const other = record(2);
  const updated = {
    ...first,
    baseSha: "a".repeat(40),
    updatedAt: new Date(Date.UTC(2026, 2, 1)).toISOString(),
  };
  store.put(first);
  store.put(other);
  store.put(updated);
  const file = JSON.parse(readFileSync(paths.file, "utf8"));
  assert.deepEqual(file.entries, [other, updated]);
  assert.deepEqual(store.get(first.contextKey), updated);
  assert.deepEqual(readdirSync(paths.directory), ["bases.json"]);
});

test("bounds persisted entries to 256 and evicts the oldest", (t) => {
  const paths = temporaryPaths(t);
  const store = new FileDelegationBaseStore(paths.file);
  for (let index = 0; index <= MAX_DELEGATION_BASE_ENTRIES; index += 1) {
    store.put(record(index));
  }
  const file = JSON.parse(readFileSync(paths.file, "utf8"));
  assert.equal(file.entries.length, MAX_DELEGATION_BASE_ENTRIES);
  assert.equal(store.get(record(0).contextKey), null);
  assert.deepEqual(store.get(record(1).contextKey), record(1));
  assert.deepEqual(
    store.get(record(MAX_DELEGATION_BASE_ENTRIES).contextKey),
    record(MAX_DELEGATION_BASE_ENTRIES),
  );
});

test("treats corrupt, wrong-version, oversized, non-regular, and invalid entries as absent", (t) => {
  const paths = temporaryPaths(t);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const store = new FileDelegationBaseStore(paths.file);
  const valid = record(1);

  writeFileSync(paths.file, "{ not json", { mode: 0o600 });
  assert.equal(store.get(valid.contextKey), null);

  writeFileSync(paths.file, JSON.stringify({ version: 2, entries: [valid] }), { mode: 0o600 });
  assert.equal(store.get(valid.contextKey), null);

  const invalidRaw = { ...record(2), task: "raw secret task" };
  writeFileSync(paths.file, JSON.stringify({ version: 1, entries: [invalidRaw, valid] }), { mode: 0o600 });
  assert.equal(store.get(record(2).contextKey), null);
  assert.deepEqual(store.get(valid.contextKey), valid);

  writeFileSync(
    paths.file,
    `${JSON.stringify({ version: 1, entries: [valid] })}${" ".repeat(MAX_DELEGATION_BASE_FILE_BYTES)}`,
    { mode: 0o600 },
  );
  assert.equal(store.get(valid.contextKey), null);

  rmSync(paths.file, { force: true });
  mkdirSync(paths.file);
  assert.equal(store.get(valid.contextKey), null);
  rmSync(paths.file, { recursive: true, force: true });

  const sourceFile = join(paths.home, "real.json");
  writeFileSync(sourceFile, JSON.stringify({ version: 1, entries: [valid] }), { mode: 0o600 });
  symlinkSync(sourceFile, paths.file);
  assert.equal(store.get(valid.contextKey), null);
});

test("write recovers from corrupt files and never stores raw task, directory, or chat strings", (t) => {
  const paths = temporaryPaths(t);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  writeFileSync(paths.file, "corrupt", { mode: 0o600 });
  const task = "Sensitive task description";
  const directory = join(paths.home, "project with spaces");
  const chatId = "chat-sensitive-id";
  const contextKey = delegationBaseContextKey({ chatId, directory, task });
  const stored = {
    contextKey,
    taskFingerprint: sha256(`pi-kit-delegation-task-v1\n${task}`),
    baseSha: "b".repeat(40),
    updatedAt: "2026-12-21T12:00:00.000Z",
  };
  const store = new FileDelegationBaseStore(paths.file);
  store.put(stored);
  const raw = readFileSync(paths.file, "utf8");
  assert.ok(!raw.includes(task));
  assert.ok(!raw.includes(directory));
  assert.ok(!raw.includes(chatId));
  assert.ok(!raw.includes("Sensitive"));
  assert.deepEqual(JSON.parse(raw), { version: 1, entries: [stored] });
  assert.deepEqual(store.get(contextKey), stored);
  assert.equal(store.get("not-a-context-key"), null);
  assert.equal(readdirSync(paths.directory).some((name) => name.endsWith(".tmp")), false);
  assert.equal(statSync(paths.file).mode & 0o777, 0o600);

  assert.throws(
    () => store.put({ ...stored, baseSha: "invalid" }),
    (error) => error.code === "invalid_delegation_base_record",
  );
});

test("creates the parent directory with mode 0700 when absent", (t) => {
  const paths = temporaryPaths(t);
  chmodSync(paths.home, 0o755);
  const store = new FileDelegationBaseStore(paths.file);
  store.put(record(1));
  assert.equal(statSync(paths.directory).mode & 0o777, 0o700);
  assert.equal(statSync(paths.file).mode & 0o777, 0o600);
});
