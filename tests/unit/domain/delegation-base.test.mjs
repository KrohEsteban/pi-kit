import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import {
  DELEGATION_BASE_SCHEMA_VERSION,
  MAX_DELEGATION_BASE_ENTRIES,
  MAX_DELEGATION_BASE_FILE_BYTES,
  delegatedSessionDirectory,
  delegationBaseContextKey,
  delegationSessionId,
  delegationTaskFingerprint,
  normalizeDelegationTask,
  sanitizeDelegationBaseRecords,
  validateDelegationBaseRecord,
} from "../../../dist/domain/delegation-base.js";

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validRecord(index) {
  const baseSha = (index + 1).toString(16).padStart(40, "0");
  return {
    contextKey: sha256(`context-${index}`),
    taskFingerprint: sha256(`task-${index}`),
    baseSha,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  };
}

test("delegation base constants match the bounded persisted schema", () => {
  assert.equal(DELEGATION_BASE_SCHEMA_VERSION, 1);
  assert.equal(MAX_DELEGATION_BASE_ENTRIES, 256);
  assert.equal(MAX_DELEGATION_BASE_FILE_BYTES, 262_144);
});

test("normalizes tasks with NFC, trimmed edges, collapsed whitespace, and preserved case", () => {
  assert.equal(normalizeDelegationTask("  Add   the\tfeature \n now  "), "Add the feature now");
  assert.equal(normalizeDelegationTask("Cafe\u0301  task"), "Caf\u00e9 task");
  assert.equal(normalizeDelegationTask("Keep Case"), "Keep Case");
});

test("task fingerprint is a lowercase SHA-256 of the normalized task with a version prefix", () => {
  const normalized = "Add the delegated feature.";
  const expected = sha256(`pi-kit-delegation-task-v1\n${normalized}`);
  const fingerprint = delegationTaskFingerprint("  Add   the delegated\nfeature. ");
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(fingerprint, expected);
  assert.notEqual(delegationTaskFingerprint("add the delegated feature."), fingerprint);
});

test("context key hashes chat, resolved directory, and task fingerprint without exposing inputs", () => {
  const directory = "/tmp/delegation-base-project";
  const task = "  Add   the delegated feature. ";
  const input = { chatId: "chat-1", directory: `${directory}/sub/..`, task };
  const expected = sha256(JSON.stringify([
    "pi-kit-delegation-base-v1",
    "chat-1",
    resolve(directory),
    delegationTaskFingerprint(task),
  ]));
  const key = delegationBaseContextKey(input);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, expected);
  assert.equal(key, delegationBaseContextKey({ ...input, directory, task: "Add the delegated feature." }));
  assert.notEqual(key, delegationBaseContextKey({ ...input, chatId: "chat-2" }));
  assert.notEqual(key, delegationBaseContextKey({ ...input, directory: `${directory}-other` }));
  assert.notEqual(key, delegationBaseContextKey({ ...input, task: "Add another delegated feature." }));
  assert.ok(!key.includes("chat-1"));
  assert.ok(!key.includes("delegated"));
  assert.ok(!key.includes(directory));
});

test("validates complete clean base records and rejects malformed fields or extra raw data", () => {
  const record = validRecord(1);
  assert.deepEqual(validateDelegationBaseRecord({ ...record, extra: "raw task" }), null);
  assert.deepEqual(validateDelegationBaseRecord({ ...record, contextKey: record.contextKey.toUpperCase() }), null);
  assert.deepEqual(validateDelegationBaseRecord({ ...record, taskFingerprint: "abc" }), null);
  for (const baseSha of ["123456", "g".repeat(40), "a".repeat(65), "", null]) {
    assert.deepEqual(validateDelegationBaseRecord({ ...record, baseSha }), null);
  }
  for (const updatedAt of ["not-a-date", "2026-01-01T00:00:00Z", null]) {
    assert.deepEqual(validateDelegationBaseRecord({ ...record, updatedAt }), null);
  }
  assert.deepEqual(validateDelegationBaseRecord(record), record);
  assert.notEqual(validateDelegationBaseRecord(record), record);
  assert.deepEqual(
    validateDelegationBaseRecord({ ...record, baseSha: "AbC1234" }),
    { ...record, baseSha: "AbC1234" },
  );
});

test("sanitizes records by dropping invalid entries, collapsing duplicates, and bounding entries", () => {
  const first = validRecord(1);
  const second = validRecord(2);
  const updatedFirst = {
    ...first,
    baseSha: "f".repeat(40),
    updatedAt: new Date(Date.UTC(2026, 1, 1)).toISOString(),
  };
  const invalid = { ...validRecord(3), baseSha: "not-a-sha", task: "raw task" };
  assert.deepEqual(
    sanitizeDelegationBaseRecords([first, invalid, second, updatedFirst]),
    [second, updatedFirst],
  );
  assert.deepEqual(sanitizeDelegationBaseRecords({ entries: [first] }), []);

  const many = Array.from({ length: MAX_DELEGATION_BASE_ENTRIES + 5 }, (_, index) => validRecord(index));
  const sanitized = sanitizeDelegationBaseRecords(many);
  assert.equal(sanitized.length, MAX_DELEGATION_BASE_ENTRIES);
  assert.deepEqual(sanitized[0], validRecord(5));
  assert.deepEqual(sanitized.at(-1), validRecord(MAX_DELEGATION_BASE_ENTRIES + 4));
});

test("delegated session ids are deterministic per role, chat, resolved directory, and normalized task", () => {
  const directory = "/tmp/delegated-session-project";
  const task = "  Add   the delegated feature. ";
  const input = { role: "developer", chatId: "chat-1", directory: `${directory}/sub/..`, task };
  const expected = sha256([
    "developer",
    "chat-1",
    resolve(directory),
    delegationTaskFingerprint(task),
  ].join("|"));
  const id = delegationSessionId(input);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(id, expected);
  assert.equal(
    delegationSessionId({ ...input, directory, task: "Add the delegated feature." }),
    id,
    "same resolved directory and normalized task resume the same session",
  );
  assert.notEqual(delegationSessionId({ ...input, role: "reviewer" }), id);
  assert.notEqual(delegationSessionId({ ...input, chatId: "chat-2" }), id);
  assert.notEqual(delegationSessionId({ ...input, directory: `${directory}-other` }), id);
  assert.notEqual(delegationSessionId({ ...input, task: "Add another delegated feature." }), id);
  assert.ok(!id.includes("chat-1"));
  assert.ok(!id.includes("delegated"));
  assert.ok(!id.includes(directory));
});

test("delegated session directories are role-scoped under the sessions root", () => {
  const root = "/state/pi-kit/sessions";
  assert.equal(
    delegatedSessionDirectory(root, "developer"),
    resolve(root, "delegated", "developer"),
  );
  assert.equal(
    delegatedSessionDirectory(root, "reviewer"),
    resolve(root, "delegated", "reviewer"),
  );
  for (const role of ["../escape", "developer/../reviewer", "", "Developer"]) {
    assert.throws(
      () => delegatedSessionDirectory(root, role),
      (error) => error.code === "invalid_delegation_session",
    );
  }
});
