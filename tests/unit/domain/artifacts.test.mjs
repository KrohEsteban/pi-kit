import assert from "node:assert/strict";
import test from "node:test";
import {
  ARTIFACT_CSP,
  ARTIFACT_RESPONSE_HEADERS,
  MAX_ARTIFACT_BYTES,
  MAX_ARTIFACT_NAME_CHARS,
  MAX_CHAT_ARTIFACT_BYTES,
  MAX_CHAT_ARTIFACTS,
  artifactContentType,
  artifactKind,
  artifactRelativeUrl,
  artifactServeDecision,
  isValidArtifactName,
  isValidChatId,
  sanitizeArtifactFilename,
  validateArtifactName,
  validateChatId,
} from "../../../dist/domain/artifacts.js";

test("artifact constants and response headers match the shared contracts", () => {
  assert.equal(MAX_ARTIFACT_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_CHAT_ARTIFACT_BYTES, 25 * 1024 * 1024);
  assert.equal(MAX_CHAT_ARTIFACTS, 50);
  assert.equal(MAX_ARTIFACT_NAME_CHARS, 255);
  assert.equal(
    ARTIFACT_CSP,
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
  );
  assert.deepEqual(ARTIFACT_RESPONSE_HEADERS, {
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-security-policy": ARTIFACT_CSP,
  });
  assert.ok(Object.isFrozen(ARTIFACT_RESPONSE_HEADERS));
});

test("chat ids and artifact names validate without traversal, dotfiles, separators, or oversize", () => {
  assert.equal(validateChatId("chat-1"), "chat-1");
  assert.equal(validateChatId("A1.b_c-d"), "A1.b_c-d");
  assert.equal(isValidChatId("chat-1"), true);
  for (const invalid of [
    "",
    " ",
    ".hidden",
    "..",
    "../chat",
    "a/b",
    "a\\b",
    "chat id",
    "c".repeat(129),
    "chat\n1",
    null,
    17,
  ]) {
    assert.equal(isValidChatId(invalid), false, String(invalid));
    assert.throws(() => validateChatId(invalid), (error) => error.code === "invalid_chat_id" && error.httpStatus === 400);
  }

  for (const valid of ["report.md", "my report.txt", "a.b.c", "ñandú.txt", "weird\"name.txt"]) {
    assert.equal(validateArtifactName(valid), valid);
    assert.equal(isValidArtifactName(valid), true);
  }
  for (const invalid of [
    "",
    "   ",
    ".",
    "..",
    ".env",
    "../escape.txt",
    "nested/file.txt",
    "nested\\file.txt",
    "/etc/passwd",
    "bad\u0000name.txt",
    "bad\nname.txt",
    "bad\u0080name.txt",
    "bad\u0085name.txt",
    "bad\u009fname.txt",
    "a".repeat(MAX_ARTIFACT_NAME_CHARS + 1),
    "é".repeat(128),
    null,
    17,
  ]) {
    assert.equal(isValidArtifactName(invalid), false, String(invalid));
    assert.throws(
      () => validateArtifactName(invalid),
      (error) => error.code === "invalid_artifact_name" && error.httpStatus === 400,
    );
  }
});

test("extension kinds and content types use the allowlist with octet-stream fallback", () => {
  const cases = [
    ["notes.md", "markdown", "text/plain; charset=utf-8"],
    ["NOTES.MD", "markdown", "text/plain; charset=utf-8"],
    ["guide.markdown", "markdown", "text/plain; charset=utf-8"],
    ["GUIDE.MARKDOWN", "markdown", "text/plain; charset=utf-8"],
    ["page.html", "html", "text/html; charset=utf-8"],
    ["photo.PNG", "image", "image/png"],
    ["photo.jpg", "image", "image/jpeg"],
    ["photo.jpeg", "image", "image/jpeg"],
    ["diagram.svg", "image", "image/svg+xml"],
    ["clip.webp", "image", "image/webp"],
    ["plain.txt", "text", "text/plain; charset=utf-8"],
    ["data.json", "json", "application/json; charset=utf-8"],
    ["table.csv", "csv", "text/csv; charset=utf-8"],
    ["doc.pdf", "pdf", "application/pdf"],
    ["archive.bin", "other", "application/octet-stream"],
    ["noextension", "other", "application/octet-stream"],
    [".dotfile", "other", "application/octet-stream"],
    ["name.md.", "other", "application/octet-stream"],
  ];
  for (const [name, kind, contentType] of cases) {
    assert.equal(artifactKind(name), kind, name);
    assert.equal(artifactContentType(name), contentType, name);
  }
});

test("serving decisions return headers, disposition, fallback attachment, and download override", () => {
  const markdown = artifactServeDecision("report.md", false);
  assert.equal(markdown.contentType, "text/plain; charset=utf-8");
  assert.equal(markdown.contentDisposition, 'inline; filename="report.md"');
  assert.equal(markdown.headers, ARTIFACT_RESPONSE_HEADERS);

  const html = artifactServeDecision("demo.html", false);
  assert.equal(html.contentType, "text/html; charset=utf-8");
  assert.equal(html.contentDisposition, 'inline; filename="demo.html"');
  assert.equal(html.headers["content-security-policy"], ARTIFACT_CSP);
  assert.equal(html.headers["x-content-type-options"], "nosniff");
  assert.equal(html.headers["cache-control"], "no-store");

  const markdownExtension = artifactServeDecision("guide.markdown", false);
  assert.equal(markdownExtension.contentType, "text/plain; charset=utf-8");
  assert.equal(markdownExtension.contentDisposition, 'inline; filename="guide.markdown"');

  const unknown = artifactServeDecision("archive.xyz", false);
  assert.equal(unknown.contentType, "application/octet-stream");
  assert.equal(unknown.contentDisposition, 'attachment; filename="archive.xyz"');

  const download = artifactServeDecision("report.md", true);
  assert.equal(download.contentType, "text/plain; charset=utf-8");
  assert.equal(download.contentDisposition, 'attachment; filename="report.md"');

  assert.equal(sanitizeArtifactFilename('weird"name;.txt'), "weird_name_.txt");
  assert.equal(sanitizeArtifactFilename("  ..hidden  "), "_hidden");
  assert.equal(sanitizeArtifactFilename("ñandú.txt"), "_and_.txt");
  assert.equal(sanitizeArtifactFilename("/"), "_");
  const weird = artifactServeDecision('weird"name;.txt', false);
  assert.equal(weird.contentDisposition, 'inline; filename="weird_name_.txt"');
});

test("relative artifact URLs encode both segments", () => {
  assert.equal(artifactRelativeUrl("chat-1", "report.md"), "/artifacts/chat-1/report.md");
  assert.equal(
    artifactRelativeUrl("chat-1", "my report #1.txt"),
    "/artifacts/chat-1/my%20report%20%231.txt",
  );
  assert.equal(artifactRelativeUrl("a b", "x?.txt"), "/artifacts/a%20b/x%3F.txt");
});
