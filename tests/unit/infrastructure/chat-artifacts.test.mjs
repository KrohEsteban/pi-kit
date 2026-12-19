import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatArtifacts } from "../../../dist/infrastructure/chat-artifacts.js";

function writeFile(path, content) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

test("removes one chat's uploads directory and session JSONL files only", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-artifacts-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionsDirectory = join(home, "sessions");
  const memoryDirectory = join(home, "memory");
  mkdirSync(sessionsDirectory, { recursive: true });
  mkdirSync(join(home, "uploads", "chat-1", "nested"), { recursive: true });
  mkdirSync(join(home, "uploads", "chat-2"), { recursive: true });
  writeFile(join(home, "uploads", "chat-1", "complete.txt"), "complete");
  writeFile(join(home, "uploads", "chat-1", "partial.txt.123.tmp"), "partial");
  writeFile(join(home, "uploads", "chat-1", "nested", "deep.bin"), "deep");
  writeFile(join(home, "uploads", "chat-2", "keep.txt"), "keep");
  writeFile(join(sessionsDirectory, "2026-12-14T12-00-00-000Z_chat-1.jsonl"), "session one");
  writeFile(join(sessionsDirectory, "chat-1.jsonl"), "legacy session one");
  writeFile(join(sessionsDirectory, "2026-12-14T12-00-00-000Z_chat-2.jsonl"), "session two");
  writeFile(join(sessionsDirectory, "chat-10.jsonl"), "similar id prefix");
  writeFile(join(sessionsDirectory, "notes.txt"), "notes");
  writeFile(join(memoryDirectory, "history.jsonl"), "history\n");
  writeFile(join(memoryDirectory, "MEMORY.md"), "dream memory\n");

  const artifacts = new ChatArtifacts({
    home,
    sessionsDirectory,
    memoryDirectory,
  });
  artifacts.remove("chat-1");

  assert.equal(existsSync(join(home, "uploads", "chat-1")), false);
  assert.equal(existsSync(join(home, "uploads", "chat-2", "keep.txt")), true);
  assert.equal(existsSync(join(sessionsDirectory, "2026-12-14T12-00-00-000Z_chat-1.jsonl")), false);
  assert.equal(existsSync(join(sessionsDirectory, "chat-1.jsonl")), false);
  assert.equal(existsSync(join(sessionsDirectory, "2026-12-14T12-00-00-000Z_chat-2.jsonl")), true);
  assert.equal(existsSync(join(sessionsDirectory, "chat-10.jsonl")), true);
  assert.equal(existsSync(join(sessionsDirectory, "notes.txt")), true);
  assert.equal(readFileSync(join(memoryDirectory, "history.jsonl"), "utf8"), "history\n");
  assert.equal(readFileSync(join(memoryDirectory, "MEMORY.md"), "utf8"), "dream memory\n");
});

test("is a safe no-op for missing directories, invalid ids, and symlinked session files", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-artifacts-missing-"));
  const outside = mkdtempSync(join(tmpdir(), "pi-kit-artifacts-outside-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const sessionsDirectory = join(home, "sessions");
  const memoryDirectory = join(home, "memory");
  const artifacts = new ChatArtifacts({ home, sessionsDirectory, memoryDirectory });

  artifacts.remove("chat-missing");
  assert.equal(existsSync(sessionsDirectory), false);

  mkdirSync(sessionsDirectory, { recursive: true });
  const outsideFile = join(outside, "target.txt");
  writeFile(outsideFile, "outside");
  symlinkSync(outsideFile, join(sessionsDirectory, "2026-12-14T12-00-00-000Z_chat-link.jsonl"));
  writeFile(join(outside, "keep.txt"), "keep");
  writeFile(join(home, "uploads", "keep.txt"), "keep upload");

  for (const invalid of ["../outside", "a/b", ".hidden", "", "chat id"]) {
    artifacts.remove(invalid);
  }
  artifacts.remove("chat-link");
  assert.equal(existsSync(outsideFile), true);
  assert.equal(readFileSync(outsideFile, "utf8"), "outside");
  assert.equal(existsSync(join(outside, "keep.txt")), true);
  assert.equal(existsSync(join(home, "uploads", "keep.txt")), true);
  assert.equal(existsSync(join(sessionsDirectory, "2026-12-14T12-00-00-000Z_chat-link.jsonl")), true);
});
