import assert from "node:assert/strict";
import test from "node:test";
import { parsePromptAttachments } from "../../../dist/application/prompt-attachments.js";
import { MAX_ATTACHMENTS } from "../../../dist/domain/attachments.js";

test("attachment parsing keeps limits, normalized payload, and image/file classification", () => {
  const parsed = parsePromptAttachments([
    {
      name: "pixel.png",
      mimeType: "image/png",
      data: `data:image/png;base64,${Buffer.from("pixel").toString("base64")}`,
    },
    {
      name: "notes.txt",
      mimeType: "text/plain",
      data: `  ${Buffer.from("notes").toString("base64")}\n`,
    },
  ]);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].isImage, true);
  assert.equal(parsed[1].isImage, false);
  assert.equal(parsed[0].data, Buffer.from("pixel").toString("base64"));
  assert.equal(parsed[1].bytes.toString("utf8"), "notes");
  assert.deepEqual(parsePromptAttachments(undefined), []);
  assert.deepEqual(parsePromptAttachments(null), []);
});

test("attachment parsing preserves stable validation codes and limits", () => {
  assert.throws(
    () => parsePromptAttachments("nope"),
    (error) => error.code === "invalid_attachments" && error.httpStatus === 400,
  );
  assert.throws(
    () => parsePromptAttachments(Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => ({
      name: `file-${index}.txt`,
      mimeType: "text/plain",
      data: Buffer.from("x").toString("base64"),
    }))),
    (error) => error.code === "too_many_attachments" && error.httpStatus === 413,
  );
  assert.throws(
    () => parsePromptAttachments([{ name: "bad.txt", mimeType: "text/plain", data: "not base64!!" }]),
    (error) => error.code === "invalid_attachment" && error.httpStatus === 400,
  );
  assert.throws(
    () => parsePromptAttachments([{ name: "empty.txt", mimeType: "text/plain", data: "" }]),
    (error) => error.code === "invalid_attachment" && error.httpStatus === 400,
  );
});
