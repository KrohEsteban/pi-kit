import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PromptAttachmentStore } from "../../../dist/infrastructure/prompt-attachment-store.js";

function attachment(name, mimeType, content, index = 0) {
  return {
    name,
    mimeType,
    data: Buffer.from(content).toString("base64"),
    bytes: Buffer.from(content),
    isImage: mimeType.startsWith("image/"),
    index,
  };
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-prompt-attachments-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    paths: { home },
    uploadsRoot: join(home, "uploads"),
    chatDirectory: (chatId = "chat-1") => join(home, "uploads", chatId),
  };
}

test("stages attachments atomically with mode 600, unique collision-resistant names, and canonical lines", (t) => {
  const { paths, uploadsRoot, chatDirectory } = fixture(t);
  const store = new PromptAttachmentStore(paths, { now: () => 1234567890 });
  const result = store.stage("chat-1", [
    attachment("same.txt", "text/plain", "one"),
    attachment("same.txt", "text/plain", "two"),
    attachment("pixel.png", "image/png", "fake-png"),
  ]);

  assert.equal(result.paths.length, 3);
  assert.equal(new Set(result.paths).size, 3);
  assert.equal(result.images.length, 1);
  assert.deepEqual(result.images[0], {
    type: "image",
    data: Buffer.from("fake-png").toString("base64"),
    mimeType: "image/png",
  });
  assert.deepEqual(result.fileLines, result.paths.slice(0, 2).map((path) => `Attached file: ${resolve(path)}`));
  assert.equal(readdirSync(chatDirectory()).some((name) => name.endsWith(".tmp")), false);
  assert.equal(statSync(uploadsRoot).mode & 0o777, 0o700);
  assert.equal(statSync(chatDirectory()).mode & 0o777, 0o700);
  for (const [index, path] of result.paths.entries()) {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.match(path, /\/1234567890-[0-9a-f-]+-\d+-(same\.txt|pixel\.png)$/);
    if (index < 2) assert.ok(path.endsWith("same.txt"));
  }
  assert.equal(readFileSync(result.paths[0], "utf8"), "one");
  assert.equal(readFileSync(result.paths[1], "utf8"), "two");
  assert.equal(readFileSync(result.paths[2], "utf8"), "fake-png");
});

test("cleanup removes only exact created files, temps, and empty created directories", (t) => {
  const { home, paths, uploadsRoot, chatDirectory } = fixture(t);
  const store = new PromptAttachmentStore(paths);
  mkdirSync(join(uploadsRoot, "chat-other"), { recursive: true, mode: 0o700 });
  writeFileSync(join(uploadsRoot, "chat-other", "keep.txt"), "keep other\n");
  const result = store.stage("chat-1", [attachment("one.txt", "text/plain", "one")]);
  const created = result.paths[0];
  assert.ok(existsSync(created));
  result.cleanup();
  result.cleanup();
  assert.equal(existsSync(created), false);
  assert.equal(existsSync(chatDirectory()), false);
  assert.equal(existsSync(uploadsRoot), true);
  assert.equal(readFileSync(join(home, "uploads", "chat-other", "keep.txt"), "utf8"), "keep other\n");

  const freshHome = mkdtempSync(join(tmpdir(), "pi-kit-prompt-attachments-fresh-"));
  t.after(() => rmSync(freshHome, { recursive: true, force: true }));
  const freshStore = new PromptAttachmentStore({ home: freshHome });
  const fresh = freshStore.stage("chat-1", [attachment("two.txt", "text/plain", "two")]);
  fresh.cleanup();
  assert.equal(existsSync(join(freshHome, "uploads")), false);
});

test("preserves pre-existing uploads byte-for-byte on stage and cleanup", (t) => {
  const { paths, uploadsRoot, chatDirectory } = fixture(t);
  mkdirSync(chatDirectory(), { recursive: true, mode: 0o700 });
  writeFileSync(join(chatDirectory(), "existing.txt"), "existing bytes\n", { mode: 0o640 });
  chmodSync(join(chatDirectory(), "existing.txt"), 0o640);
  const store = new PromptAttachmentStore(paths);
  const result = store.stage("chat-1", [attachment("new.txt", "text/plain", "new")]);
  assert.equal(readFileSync(join(chatDirectory(), "existing.txt"), "utf8"), "existing bytes\n");
  result.cleanup();
  assert.equal(readFileSync(join(chatDirectory(), "existing.txt"), "utf8"), "existing bytes\n");
  assert.equal(statSync(join(chatDirectory(), "existing.txt")).mode & 0o777, 0o640);
  assert.equal(existsSync(result.paths[0]), false);
  assert.equal(existsSync(uploadsRoot), true);
  assert.deepEqual(readdirSync(chatDirectory()), ["existing.txt"]);
});

test("cleans partial files and temps on write/link failure without masking the primary error", (t) => {
  const { home, paths, uploadsRoot, chatDirectory } = fixture(t);
  const chatId = "chat-1";
  const originalError = new Error("write failed mid-attachment");
  const logs = [];
  let writes = 0;
  const store = new PromptAttachmentStore(paths, {
    logger: (entry) => logs.push(entry),
    fs: {
      writeExclusive(path, data, mode) {
        writes += 1;
        if (writes === 2) {
          writeFileSync(path, data.subarray(0, 1), { flag: "wx", mode });
          throw originalError;
        }
        writeFileSync(path, data, { flag: "wx", mode });
      },
    },
  });
  assert.throws(
    () => store.stage(chatId, [
      attachment("one.txt", "text/plain", "one"),
      attachment("two.txt", "text/plain", "two"),
    ]),
    (error) => error === originalError,
  );
  assert.equal(existsSync(join(home, "uploads")), false);
  assert.equal(existsSync(uploadsRoot), false);
  assert.equal(existsSync(chatDirectory(chatId)), false);
  assert.deepEqual(logs, []);

  const linkError = new Error("link failed");
  const linkStore = new PromptAttachmentStore(paths, {
    fs: {
      link(from, to) {
        if (to.endsWith("two.txt")) throw linkError;
        linkSync(from, to);
      },
    },
  });
  assert.throws(
    () => linkStore.stage(chatId, [
      attachment("one.txt", "text/plain", "one"),
      attachment("two.txt", "text/plain", "two"),
    ]),
    (error) => error === linkError,
  );
  assert.equal(existsSync(join(home, "uploads")), false);
});

test("exclusive link commit refuses target collisions, preserves existing bytes, and cleans created files and temps", (t) => {
  const { paths, chatDirectory } = fixture(t);
  const chatId = "chat-1";
  const directory = chatDirectory(chatId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const existingTarget = join(directory, "1234567890-fixed-id-1-existing.txt");
  writeFileSync(existingTarget, "pre-existing bytes\n", { mode: 0o640 });
  chmodSync(existingTarget, 0o640);
  const store = new PromptAttachmentStore(paths, {
    now: () => 1234567890,
    randomId: () => "fixed-id",
  });

  assert.throws(
    () => store.stage(chatId, [
      attachment("one.txt", "text/plain", "one"),
      attachment("existing.txt", "text/plain", "replacement"),
    ]),
    (error) => error?.code === "EEXIST",
  );

  assert.equal(readFileSync(existingTarget, "utf8"), "pre-existing bytes\n");
  assert.equal(statSync(existingTarget).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(directory), ["1234567890-fixed-id-1-existing.txt"]);
});

test("cleanup failure is logged without masking the primary error and missing directories are a safe no-op", (t) => {
  const { home, paths, uploadsRoot, chatDirectory } = fixture(t);
  const logs = [];
  const primary = new Error("write failed");
  const store = new PromptAttachmentStore(paths, {
    logger: (entry) => logs.push(entry),
    fs: {
      writeExclusive(path, data, mode) {
        writeFileSync(path, data, { flag: "wx", mode });
        throw primary;
      },
      unlink() {
        throw new Error("unlink cleanup failed");
      },
    },
  });
  assert.throws(
    () => store.stage("chat-1", [attachment("one.txt", "text/plain", "one")]),
    (error) => error === primary,
  );
  assert.ok(logs.some((entry) => entry.code === "prompt_attachment_cleanup_failed" && /unlink cleanup failed/.test(entry.message)));

  const cleanupLogs = [];
  const first = new PromptAttachmentStore(paths, { logger: (entry) => cleanupLogs.push(entry) });
  const staged = first.stage("chat-2", [attachment("keep.txt", "text/plain", "keep")]);
  rmSync(uploadsRoot, { recursive: true, force: true });
  staged.cleanup();
  assert.equal(existsSync(join(home, "uploads")), false);
  assert.deepEqual(cleanupLogs, []);

  const emptyLogs = [];
  const empty = new PromptAttachmentStore(paths, { logger: (entry) => emptyLogs.push(entry) });
  const noAttachments = empty.stage("chat-3", []);
  noAttachments.cleanup();
  assert.deepEqual(noAttachments.paths, []);
  assert.equal(existsSync(uploadsRoot), false);
  assert.throws(() => empty.stage("../outside", [attachment("x.txt", "text/plain", "x")]), /Chat id is not valid/);
  assert.equal(existsSync(uploadsRoot), false);
  assert.deepEqual(emptyLogs, []);
});

test("directory ownership comes from atomic mkdir rather than a pre-check race", (t) => {
  const { paths, uploadsRoot, chatDirectory } = fixture(t);
  const chatId = "chat-1";
  const directory = chatDirectory(chatId);
  const primary = new Error("write failed");
  const store = new PromptAttachmentStore(paths, {
    fs: {
      exists: () => false,
      mkdir(path, options) {
        mkdirSync(path, { recursive: options.recursive, mode: options.mode });
        if (options.recursive === false) {
          throw Object.assign(new Error("directory already exists"), { code: "EEXIST" });
        }
      },
      writeExclusive() {
        throw primary;
      },
    },
  });
  assert.throws(
    () => store.stage(chatId, [attachment("one.txt", "text/plain", "one")]),
    (error) => error === primary,
  );
  assert.equal(existsSync(uploadsRoot), true);
  assert.equal(existsSync(directory), true);
});

test("recreates owned directories when a concurrent cleanup removes them before a temp write", (t) => {
  const { paths, uploadsRoot, chatDirectory } = fixture(t);
  const chatId = "chat-1";
  const directory = chatDirectory(chatId);
  let writes = 0;
  const store = new PromptAttachmentStore(paths, {
    fs: {
      writeExclusive(path, data, mode) {
        writes += 1;
        if (writes === 1) {
          rmSync(directory, { recursive: true, force: true });
          rmSync(uploadsRoot, { recursive: true, force: true });
          throw Object.assign(new Error("directory missing"), { code: "ENOENT" });
        }
        writeFileSync(path, data, { flag: "wx", mode });
      },
    },
  });
  const result = store.stage(chatId, [attachment("one.txt", "text/plain", "one")]);
  assert.equal(writes, 2);
  assert.equal(readFileSync(result.paths[0], "utf8"), "one");
  assert.equal(existsSync(directory), true);
  result.cleanup();
  assert.equal(existsSync(result.paths[0]), false);
  assert.equal(existsSync(directory), false);
  assert.equal(existsSync(uploadsRoot), false);
});

test("handle cleanup failures are logged and do not throw", (t) => {
  const { paths, uploadsRoot, chatDirectory } = fixture(t);
  const logs = [];
  const store = new PromptAttachmentStore(paths, {
    logger: (entry) => logs.push(entry),
    fs: {
      unlink(path) {
        if (path.endsWith(".tmp")) {
          unlinkSync(path);
          return;
        }
        throw new Error("unlink refused");
      },
    },
  });
  const staged = store.stage("chat-1", [attachment("one.txt", "text/plain", "one")]);
  assert.doesNotThrow(() => staged.cleanup());
  assert.ok(logs.some((entry) => entry.code === "prompt_attachment_cleanup_failed" && /unlink refused/.test(entry.message)));
  assert.ok(existsSync(chatDirectory("chat-1")) || existsSync(uploadsRoot));
});
