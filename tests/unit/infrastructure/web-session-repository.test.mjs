import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WebSessionRepository } from "../../../dist/infrastructure/web-session-repository.js";

function tempDatabase(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-web-session-repo-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "tasks", "pi-kit.sqlite");
}

test("stores hashed session references and enforces expiry and deletion", (t) => {
  const path = tempDatabase(t);
  const repository = new WebSessionRepository(path);
  t.after(() => repository.close());
  const rawSession = "opaque-session-id-must-not-be-stored";
  const hash = "a".repeat(64);
  repository.insertSession(hash, 1_000, 5_000);
  assert.deepEqual(repository.findSession(hash), { createdAt: 1_000, expiresAt: 5_000 });
  assert.equal(repository.findSession(rawSession), null);

  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = raw.prepare("SELECT id_hash FROM web_sessions").all();
    assert.deepEqual(rows.map((row) => row.id_hash), [hash]);
    assert.equal(rows.some((row) => row.id_hash === rawSession), false);
  } finally {
    raw.close();
  }

  repository.insertSession("b".repeat(64), 1_000, 3_000);
  repository.insertSession("c".repeat(64), 1_000, 6_000);
  assert.equal(repository.deleteExpiredSessions(3_000), 1);
  assert.equal(repository.findSession("b".repeat(64)), null);
  assert.equal(repository.deleteExpiredSessions(4_999), 0);
  assert.equal(repository.deleteSession(hash), true);
  assert.equal(repository.deleteSession(hash), false);
  assert.equal(repository.findSession(hash), null);
  assert.ok(repository.findSession("c".repeat(64)));
});

test("tracks login attempts by key and clears old or selected attempts", (t) => {
  const path = tempDatabase(t);
  const repository = new WebSessionRepository(path);
  t.after(() => repository.close());
  repository.recordLoginAttempt("key-a", 1_000);
  repository.recordLoginAttempt("key-a", 2_000);
  repository.recordLoginAttempt("key-b", 1_500);
  assert.deepEqual(repository.countLoginAttemptsSince("key-a", 500), [1_000, 2_000]);
  assert.deepEqual(repository.countLoginAttemptsSince("key-a", 1_000), [2_000]);
  assert.deepEqual(repository.countLoginAttemptsSince("key-c", 0), []);

  assert.equal(repository.deleteAttemptsBefore(1_000), 1);
  assert.deepEqual(repository.countLoginAttemptsSince("key-a", 0), [2_000]);
  assert.deepEqual(repository.countLoginAttemptsSince("key-b", 0), [1_500]);
  assert.equal(repository.clearLoginAttempts("key-a"), 1);
  assert.deepEqual(repository.countLoginAttemptsSince("key-a", 0), []);
  assert.deepEqual(repository.countLoginAttemptsSince("key-b", 0), [1_500]);
  assert.equal(repository.deleteAttemptsBefore(1_500), 1);
  assert.deepEqual(repository.countLoginAttemptsSince("key-b", 0), []);
});

test("revokeAll clears sessions and attempts transactionally and persists across reopen", (t) => {
  const path = tempDatabase(t);
  const first = new WebSessionRepository(path);
  first.insertSession("a".repeat(64), 1_000, 9_000);
  first.insertSession("b".repeat(64), 1_000, 9_000);
  first.recordLoginAttempt("key-a", 1_000);
  first.recordLoginAttempt("key-b", 1_000);
  first.close();

  const reopened = new WebSessionRepository(path);
  t.after(() => reopened.close());
  assert.ok(reopened.findSession("a".repeat(64)));
  assert.deepEqual(reopened.revokeAll(), { sessionsRevoked: 2, attemptsCleared: 2 });
  assert.equal(reopened.findSession("a".repeat(64)), null);
  assert.equal(reopened.findSession("b".repeat(64)), null);
  assert.deepEqual(reopened.countLoginAttemptsSince("key-a", 0), []);
  assert.deepEqual(reopened.revokeAll(), { sessionsRevoked: 0, attemptsCleared: 0 });
});
