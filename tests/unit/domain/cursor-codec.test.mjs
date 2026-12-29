import assert from "node:assert/strict";
import test from "node:test";
import { createCursorCodec } from "../../../dist/domain/cursor-codec.js";
import { AppError } from "../../../dist/domain/errors.js";

function itemCodec(maxChars = 512) {
  return createCursorCodec({
    errorCode: "invalid_item_cursor",
    maxChars,
    toPayload: (cursor) => ({ v: 1, id: cursor.id }),
    fromRecord: (record) => (
      record.v === 1 && typeof record.id === "string" && record.id.length > 0
        ? { v: 1, id: record.id }
        : null
    ),
  });
}

test("encodes and decodes JSON cursors as opaque base64url payloads", () => {
  const codec = itemCodec();
  const encoded = codec.encode({ v: 1, id: "item-1" });
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(
    Buffer.from(encoded, "base64url").toString("utf8"),
    JSON.stringify({ v: 1, id: "item-1" }),
  );
  assert.deepEqual(codec.decode(encoded), { v: 1, id: "item-1" });
  assert.equal(codec.decode(undefined), null);
});

test("rejects malformed, oversized, and invalid cursor payloads with a typed error", () => {
  const codec = itemCodec();
  const badCursors = [
    "",
    null,
    42,
    "not a cursor!",
    "a".repeat(513),
    Buffer.from("not json").toString("base64url"),
    Buffer.from(JSON.stringify([])).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 2, id: "item-1" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, id: "" })).toString("base64url"),
  ];
  for (const cursor of badCursors) {
    assert.throws(
      () => codec.decode(cursor),
      (error) => error instanceof AppError
        && error.code === "invalid_item_cursor"
        && error.message === "cursor is invalid"
        && error.httpStatus === 400,
      `cursor ${JSON.stringify(cursor)} must be rejected`,
    );
  }
  const bounded = itemCodec(12);
  assert.throws(
    () => bounded.decode("a".repeat(13)),
    (error) => error.code === "invalid_item_cursor" && error.httpStatus === 400,
  );
});
