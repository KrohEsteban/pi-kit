import assert from "node:assert/strict";
import test from "node:test";
import { writeSseStream } from "../../../dist/presentation/engine.js";

function fakeResponse(overrides = {}) {
  return {
    writableEnded: false,
    destroyed: false,
    throwOnWrite: false,
    writes: [],
    write(payload) {
      if (this.throwOnWrite) throw new Error("write failed");
      this.writes.push(payload);
      return true;
    },
    ...overrides,
  };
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
