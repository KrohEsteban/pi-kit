import assert from "node:assert/strict";
import test from "node:test";
import { parseArtifactUpload } from "../../../dist/application/artifacts.js";
import { MAX_ARTIFACT_BYTES } from "../../../dist/domain/artifacts.js";

test("parses base64 and data-URI artifact uploads", () => {
  const base64 = Buffer.from("hello artifact\n").toString("base64");
  const plain = parseArtifactUpload({ name: "notes.txt", mimeType: "text/plain", data: base64 });
  assert.equal(plain.name, "notes.txt");
  assert.equal(plain.mimeType, "text/plain");
  assert.equal(plain.bytes.toString("utf8"), "hello artifact\n");

  const dataUri = parseArtifactUpload({
    name: "page.html",
    mimeType: "text/html",
    data: `data:text/html;base64,${Buffer.from("<h1>hi</h1>").toString("base64")}`,
  });
  assert.equal(dataUri.bytes.toString("utf8"), "<h1>hi</h1>");

  const whitespace = parseArtifactUpload({
    name: "space.txt",
    mimeType: "text/plain",
    data: `${base64.slice(0, 4)}\n${base64.slice(4)}`,
  });
  assert.equal(whitespace.bytes.toString("utf8"), "hello artifact\n");
});

test("rejects invalid artifact upload payloads and oversize files", () => {
  for (const raw of [null, [], "text", { name: "a.txt", mimeType: "text/plain" }, { name: "a.txt", data: "YQ==" }]) {
    assert.throws(
      () => parseArtifactUpload(raw),
      (error) => error.code === "invalid_artifact_upload" && error.httpStatus === 400,
    );
  }
  assert.throws(
    () => parseArtifactUpload({ name: "../escape.txt", mimeType: "text/plain", data: "YQ==" }),
    (error) => error.code === "invalid_artifact_name" && error.httpStatus === 400,
  );
  assert.throws(
    () => parseArtifactUpload({ name: "bad.txt", mimeType: "text/plain", data: "not base64!" }),
    (error) => error.code === "invalid_artifact_upload" && error.httpStatus === 400,
  );
  assert.throws(
    () => parseArtifactUpload({ name: "empty.txt", mimeType: "text/plain", data: "====" }),
    (error) => error.code === "invalid_artifact_upload" && error.httpStatus === 400,
  );
  const oversized = Buffer.alloc(MAX_ARTIFACT_BYTES + 1).toString("base64");
  assert.throws(
    () => parseArtifactUpload({ name: "large.bin", mimeType: "application/octet-stream", data: oversized }),
    (error) => error.code === "artifact_too_large" && error.httpStatus === 413,
  );
});
