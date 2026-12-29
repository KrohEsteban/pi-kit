import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { endStream, MAX_SSE_BUFFER_BYTES, writeSseStream } from "../../../dist/presentation/engine.js";

function fakeResponse(overrides = {}) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    throwOnWrite: false,
    writes: [],
    write(payload) {
      if (this.throwOnWrite) throw new Error("write failed");
      this.writes.push(payload);
      return true;
    },
    ended: false,
    destroy() {
      this.destroyed = true;
      this.emit("close");
    },
    end() {
      this.writableEnded = true;
      this.ended = true;
    },
    ...overrides,
  });
}

test("writeSseStream skips ended and destroyed responses and reports failed writes", () => {
  const ended = fakeResponse({ writableEnded: true });
  assert.equal(writeSseStream(ended, "data: event\n\n"), false);
  assert.deepEqual(ended.writes, []);

  const destroyed = fakeResponse({ destroyed: true });
  assert.equal(writeSseStream(destroyed, "data: event\n\n"), false);
  assert.deepEqual(destroyed.writes, []);

  const throwing = fakeResponse({ throwOnWrite: true });
  assert.equal(writeSseStream(throwing, "data: event\n\n"), false);

  const live = fakeResponse();
  assert.equal(writeSseStream(live, "data: event\n\n"), true);
  assert.deepEqual(live.writes, ["data: event\n\n"]);
});

test("writeSseStream queues after write backpressure, drains in order, and isolates healthy clients", () => {
  let slowWritable = false;
  const slow = fakeResponse({
    write(payload) {
      this.writes.push(payload);
      return slowWritable;
    },
  });
  const healthy = fakeResponse();

  assert.equal(writeSseStream(slow, "data: first\n\n"), true);
  assert.deepEqual(slow.writes, ["data: first\n\n"]);

  assert.equal(writeSseStream(slow, "data: second\n\n"), true);
  assert.equal(writeSseStream(slow, "data: third\n\n"), true);
  assert.deepEqual(slow.writes, ["data: first\n\n"], "queued payloads wait for drain");

  assert.equal(writeSseStream(healthy, "data: healthy\n\n"), true);
  assert.deepEqual(healthy.writes, ["data: healthy\n\n"], "healthy client is not blocked");

  slowWritable = true;
  slow.emit("drain");
  assert.deepEqual(slow.writes, [
    "data: first\n\n",
    "data: second\n\n",
    "data: third\n\n",
  ]);

  assert.equal(writeSseStream(slow, "data: fourth\n\n"), true);
  assert.deepEqual(slow.writes.at(-1), "data: fourth\n\n");
});

test("writeSseStream destroys a slow client when queued backpressure exceeds the bounded buffer", () => {
  const slow = fakeResponse({
    write(payload) {
      this.writes.push(payload);
      return false;
    },
  });

  assert.equal(writeSseStream(slow, "data: first\n\n"), true);
  const oversized = `data: ${"x".repeat(MAX_SSE_BUFFER_BYTES)}\n\n`;
  assert.equal(writeSseStream(slow, oversized), false);
  assert.equal(slow.destroyed, true);
  assert.deepEqual(slow.writes, ["data: first\n\n"], "overflowing payload is not buffered");
  assert.equal(writeSseStream(slow, "data: after destroy\n\n"), false);
  assert.deepEqual(slow.writes, ["data: first\n\n"]);
});

test("writeSseStream rejects a single over-cap payload on a fresh stream", () => {
  const fresh = fakeResponse();
  const oversized = `data: ${"x".repeat(MAX_SSE_BUFFER_BYTES)}\n\n`;

  assert.equal(writeSseStream(fresh, oversized), false);
  assert.equal(fresh.destroyed, true);
  assert.deepEqual(fresh.writes, [], "over-cap payload is rejected before write");
});

test("endStream flushes a queued terminal NDJSON record in order before ending", () => {
  let writable = false;
  const base = fakeResponse({
    write(payload) {
      this.writes.push(payload);
      return writable;
    },
  });
  const progress = `${JSON.stringify({ type: "progress", message: "working" })}\n`;
  const result = `${JSON.stringify({ type: "result", result: { output: "done" } })}\n`;

  assert.equal(writeSseStream(base, progress), true);
  assert.equal(writeSseStream(base, result), true);
  assert.deepEqual(base.writes, [progress]);

  endStream(base);
  assert.equal(base.ended, false, "stream must wait for drain before ending");

  writable = true;
  base.emit("drain");
  assert.deepEqual(base.writes, [progress, result]);
  assert.equal(base.ended, true, "stream ends after queued records are flushed");
});
