import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { WebAuthService } from "../../../dist/application/web-auth-service.js";

class MemoryStore {
  sessions = new Map();
  attempts = [];

  insertSession(idHash, createdAt, expiresAt) {
    this.sessions.set(idHash, { createdAt, expiresAt });
  }

  findSession(idHash) {
    const row = this.sessions.get(idHash);
    return row === undefined ? null : { ...row };
  }

  deleteSession(idHash) {
    return this.sessions.delete(idHash);
  }

  deleteExpiredSessions(now) {
    let count = 0;
    for (const [hash, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(hash);
        count += 1;
      }
    }
    return count;
  }

  countLoginAttemptsSince(keyHash, since) {
    return this.attempts
      .filter((entry) => entry.keyHash === keyHash && entry.at > since)
      .map((entry) => entry.at)
      .sort((left, right) => left - right);
  }

  recordLoginAttempt(keyHash, attemptedAt) {
    this.attempts.push({ keyHash, at: attemptedAt });
  }

  clearLoginAttempts(keyHash) {
    const before = this.attempts.length;
    this.attempts = this.attempts.filter((entry) => entry.keyHash !== keyHash);
    return before - this.attempts.length;
  }

  deleteAttemptsBefore(before) {
    const original = this.attempts.length;
    this.attempts = this.attempts.filter((entry) => entry.at > before);
    return original - this.attempts.length;
  }
}

function setup(overrides = {}) {
  let clock = 1_000_000;
  const store = new MemoryStore();
  const service = new WebAuthService({
    store,
    expectedToken: "expected-token",
    now: () => clock,
    ...overrides,
  });
  return {
    store,
    service,
    advance(ms) {
      clock += ms;
    },
    get now() {
      return clock;
    },
  };
}

const hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");

test("login issues an opaque session id and stores only its hash", () => {
  const fixture = setup();
  const result = fixture.service.login("expected-token", "198.51.100.1");
  assert.match(result.sessionId, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(result.expiresAt, fixture.now + 7 * 24 * 60 * 60 * 1000);
  assert.equal(result.maxAgeSeconds, 7 * 24 * 60 * 60);
  assert.equal(fixture.store.sessions.size, 1);
  assert.ok(fixture.store.sessions.has(hash(result.sessionId)));
  assert.equal(fixture.store.sessions.has(result.sessionId), false);
  assert.equal(fixture.store.attempts.length, 0);
});

test("validate accepts live sessions, rejects unknown and malformed ids, and deletes expired rows", () => {
  const fixture = setup({ sessionTtlMs: 2_000 });
  const { sessionId } = fixture.service.login("expected-token", "client");
  assert.deepEqual(fixture.service.validate(sessionId), {
    valid: true,
    expiresAt: fixture.now + 2_000,
  });
  assert.equal(fixture.service.validate("unknown-session"), null);
  assert.equal(fixture.service.validate("has spaces"), null);
  assert.equal(fixture.service.validate(123), null);
  assert.equal(fixture.service.validate("x".repeat(257)), null);

  fixture.advance(2_000);
  assert.equal(fixture.service.validate(sessionId), null);
  assert.equal(fixture.store.sessions.size, 0, "expired session row must be removed");
});

test("logout revokes the session and rejects unknown or malformed ids idempotently", () => {
  const fixture = setup();
  const { sessionId } = fixture.service.login("expected-token", "client");
  assert.equal(fixture.service.logout(sessionId), true);
  assert.equal(fixture.service.logout(sessionId), false);
  assert.equal(fixture.service.logout("not valid!"), false);
  assert.equal(fixture.service.validate(sessionId), null);
  assert.equal(fixture.store.sessions.size, 0);
});

test("invalid tokens return a generic 401 and reject an empty expected token", () => {
  const fixture = setup();
  for (let index = 0; index < 2; index += 1) {
    assert.throws(
      () => fixture.service.login("wrong-token", `client-${index}`),
      (error) => error.code === "unauthorized" && error.httpStatus === 401 && error.message === "Unauthorized",
    );
  }
  assert.equal(fixture.store.attempts.length, 2);
  assert.equal(fixture.store.sessions.size, 0);

  const emptyExpected = new WebAuthService({ store: new MemoryStore(), expectedToken: "" });
  assert.throws(
    () => emptyExpected.login("", "client"),
    (error) => error.code === "unauthorized" && error.httpStatus === 401,
  );
  assert.throws(
    () => emptyExpected.login("anything", "client"),
    (error) => error.code === "unauthorized",
  );
});

test("five failed attempts in the window throttle with Retry-After and no mutation while blocked", () => {
  const fixture = setup();
  for (let index = 0; index < 5; index += 1) {
    assert.throws(
      () => fixture.service.login("wrong", "client-a"),
      (error) => error.code === "unauthorized",
    );
  }
  assert.equal(fixture.store.attempts.filter((entry) => entry.at === fixture.now).length, 5);
  assert.throws(
    () => fixture.service.login("expected-token", "client-a"),
    (error) => error.code === "login_rate_limited"
      && error.httpStatus === 429
      && error.retryAfterSeconds === 900
      && /Retry after 900 seconds/.test(error.message),
  );
  assert.equal(fixture.store.attempts.length, 5, "blocked attempts must not be recorded");
  assert.equal(fixture.store.sessions.size, 0);

  // Another client key is isolated and can still authenticate.
  const other = fixture.service.login("expected-token", "client-b");
  assert.ok(fixture.service.validate(other.sessionId));

  fixture.advance(15 * 60 * 1000 + 1);
  const unblocked = fixture.service.login("expected-token", "client-a");
  assert.ok(fixture.service.validate(unblocked.sessionId));
  assert.equal(fixture.store.attempts.filter((entry) => entry.keyHash === hash("client-a")).length, 0);
});

test("successful login clears prior failures and cleanup prunes expired state", () => {
  const fixture = setup({ sessionTtlMs: 1_000 });
  for (let index = 0; index < 3; index += 1) {
    assert.throws(() => fixture.service.login("wrong", "client"), /Unauthorized/);
  }
  const first = fixture.service.login("expected-token", "client");
  assert.equal(fixture.store.attempts.length, 0);
  fixture.service.login("expected-token", "other");
  fixture.store.recordLoginAttempt("stale", fixture.now - 20 * 60 * 1000);

  fixture.advance(2_000);
  assert.deepEqual(fixture.service.cleanup(), { expiredSessions: 2, expiredAttempts: 1 });
  assert.equal(fixture.store.sessions.size, 0);
  assert.equal(fixture.store.attempts.length, 0);
  assert.equal(fixture.service.validate(first.sessionId), null);
});

test("rejects invalid generated session ids and supports cleanup timer lifecycle", () => {
  const fixture = setup({ generateSessionId: () => "bad id" });
  assert.throws(
    () => fixture.service.login("expected-token", "client"),
    (error) => error.code === "session_id_invalid" && error.httpStatus === 500,
  );

  const timerService = new WebAuthService({
    store: new MemoryStore(),
    expectedToken: "expected-token",
    cleanupIntervalMs: 1_000,
  });
  timerService.startCleanup();
  timerService.startCleanup();
  timerService.dispose();
  timerService.dispose();
});
