import assert from "node:assert/strict";
import test from "node:test";
import { truncateText } from "../../../dist/domain/text.js";

test("truncates with an ellipsis suffix and preserves values within the limit", () => {
  assert.equal(truncateText("abcdef", 4), "abc…");
  assert.equal(truncateText("abcd", 4), "abcd");
  assert.equal(truncateText("abc", 10), "abc");
  assert.equal(truncateText("a", 0), "");
  assert.equal(truncateText("a", -1), "");
  assert.equal(truncateText("abcdef", 0), "");
  assert.equal(truncateText("abc", 1), "…");
  assert.equal(truncateText("abcdef", 1), "…");
  assert.equal(truncateText("", 1), "");
});
