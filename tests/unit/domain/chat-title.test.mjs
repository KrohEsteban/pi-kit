import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CHAT_TITLE,
  MAX_CHAT_TITLE_CHARS,
  deriveChatTitle,
  validateChatTitle,
} from "../../../dist/domain/chat-title.js";

function isInvalid(error) {
  return error.code === "invalid_chat_title" && error.httpStatus === 400;
}

test("validateChatTitle trims valid titles and enforces the 200-character boundary", () => {
  assert.equal(validateChatTitle("  Project notes  "), "Project notes");
  assert.equal(MAX_CHAT_TITLE_CHARS, 200);
  assert.equal(validateChatTitle("a".repeat(199)), "a".repeat(199));
  assert.equal(validateChatTitle("a".repeat(200)), "a".repeat(200));
  assert.equal(validateChatTitle(`  ${"a".repeat(200)}  `), "a".repeat(200));
  assert.throws(() => validateChatTitle("a".repeat(201)), isInvalid);
  assert.throws(() => validateChatTitle(`  ${"a".repeat(201)}  `), isInvalid);
});

test("validateChatTitle rejects non-strings, empty values, and control characters", () => {
  for (const invalid of [undefined, null, 42, {}, [], "", "   ", "\t\t"]) {
    assert.throws(() => validateChatTitle(invalid), isInvalid);
  }
  for (const invalid of ["bad\0title", "line\nbreak", "tab\there", "delete\u007fhere", "\u001b[31mred"]) {
    assert.throws(() => validateChatTitle(invalid), isInvalid);
  }
});

test("deriveChatTitle sanitizes control characters, truncates, and falls back", () => {
  assert.equal(DEFAULT_CHAT_TITLE, "New chat");
  assert.equal(deriveChatTitle("  Explain this  "), "Explain this");
  assert.equal(deriveChatTitle("line one\nline two\tthree\u0000"), "line one line two three");
  assert.equal(deriveChatTitle("x".repeat(120)), "x".repeat(80));
  assert.equal(deriveChatTitle("   "), DEFAULT_CHAT_TITLE);
  assert.equal(deriveChatTitle("\u0000\u0001"), DEFAULT_CHAT_TITLE);
  assert.equal(deriveChatTitle("", "Image"), "Image");
  assert.equal(deriveChatTitle("\n\t", "Image"), "Image");
});
