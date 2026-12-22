import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  MAX_PROMPT_CHARS,
  composePromptText,
  formatAttachedFileLine,
  validateUserPromptText,
} from "../../../dist/domain/prompt.js";

test("prompt length limit applies to trimmed UTF-16 user text", () => {
  assert.equal(MAX_PROMPT_CHARS, 32_000);

  const boundary = "a".repeat(MAX_PROMPT_CHARS);
  assert.equal(validateUserPromptText(`  ${boundary}\n`), boundary);
  assert.equal(validateUserPromptText(" \n\t ", { hasAttachments: true }), "");
  assert.throws(
    () => validateUserPromptText("a".repeat(MAX_PROMPT_CHARS + 1)),
    (error) => error.code === "prompt_too_long" && error.httpStatus === 413,
  );
  assert.throws(
    () => validateUserPromptText(" \n "),
    (error) => error.code === "empty_prompt" && error.httpStatus === 400,
  );

  const surrogateBoundary = `${"a".repeat(MAX_PROMPT_CHARS - 2)}😀`;
  assert.equal(surrogateBoundary.length, MAX_PROMPT_CHARS);
  assert.equal(validateUserPromptText(surrogateBoundary), surrogateBoundary);
  assert.throws(
    () => validateUserPromptText(`${"a".repeat(MAX_PROMPT_CHARS - 1)}😀`),
    (error) => error.code === "prompt_too_long" && error.httpStatus === 413,
  );
});

test("empty user text is allowed with attachments and image-only fallback is generated", () => {
  assert.equal(validateUserPromptText("  ", { hasAttachments: true }), "");
  assert.equal(
    composePromptText({
      text: "",
      hasImages: true,
      imageOnlyFallback: "Imagen adjunta",
    }),
    "Imagen adjunta",
  );
  assert.equal(composePromptText({ text: "", fileLines: [], hasImages: false }), "");
});

test("canonical prompt composition appends generated metadata after user text without truncation", () => {
  const userText = "x".repeat(MAX_PROMPT_CHARS);
  const fileLines = [
    formatAttachedFileLine("/tmp/one.txt"),
    formatAttachedFileLine("/tmp/two.txt"),
  ];
  const composed = composePromptText({
    text: userText,
    fileLines,
    hasImages: true,
    imageOnlyFallback: "Attached image",
  });
  assert.equal(composed, `${userText}\n\nAttached file: /tmp/one.txt\n\nAttached file: /tmp/two.txt`);
  assert.ok(composed.length > MAX_PROMPT_CHARS);
  assert.ok(composed.endsWith("Attached file: /tmp/two.txt"));
  assert.equal(composePromptText({ text: "hello", fileLines: [], hasImages: true, imageOnlyFallback: "Attached image" }), "hello");
});

test("web composer maxlength uses the shared prompt constant without a literal drift", () => {
  const markup = readFileSync(resolve("web/pages/index.astro"), "utf8");
  assert.match(markup, /from "\.\.\/\.\.\/src\/domain\/prompt\.js"/);
  assert.match(markup, /maxlength=\{MAX_PROMPT_CHARS\}/);
  assert.doesNotMatch(markup, /maxlength="32000"/);
  const engine = readFileSync(resolve("src/presentation/engine.ts"), "utf8");
  assert.doesNotMatch(engine, /32_000|32000/);
  assert.doesNotMatch(engine, /node:fs|mkdirSync|writeFileSync|renameSync/);
});

test("domain prompt module stays platform-neutral without attachment decoding", () => {
  const source = readFileSync(resolve("src/domain/prompt.ts"), "utf8");
  assert.doesNotMatch(source, /\bBuffer\b|from "node:|parsePromptAttachments/);
  const parser = readFileSync(resolve("src/application/prompt-attachments.ts"), "utf8");
  assert.match(parser, /export function parsePromptAttachments/);
});
