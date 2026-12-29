import assert from "node:assert/strict";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { writeFileAtomic } from "../../../dist/infrastructure/atomic-file.js";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-atomic-file-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("writes with mode 0600 and creates missing parent directories with mode 0700 by default", (t) => {
  const root = tempRoot(t);
  const target = join(root, "nested", "state", "config.json");
  writeFileAtomic(target, "{\"ok\":true}\n");

  assert.equal(readFileSync(target, "utf8"), "{\"ok\":true}\n");
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(target)).mode & 0o777, 0o700);
  assert.equal(statSync(dirname(dirname(target))).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dirname(target)), ["config.json"]);
});

test("honors custom file and directory modes", (t) => {
  const root = tempRoot(t);
  const target = join(root, "bin", "launcher");
  writeFileAtomic(target, "#!/bin/sh\n", { mode: 0o755, directoryMode: 0o755 });

  assert.equal(statSync(target).mode & 0o777, 0o755);
  assert.equal(statSync(dirname(target)).mode & 0o777, 0o755);
  assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\n");
});

test("applies fsync to the temporary file before rename and to the directory after rename", (t) => {
  const root = tempRoot(t);
  const target = join(root, "durable", "state.json");
  const events = [];
  const originalFsync = fs.fsyncSync;
  const originalRename = fs.renameSync;
  fs.fsyncSync = (descriptor) => {
    events.push(fs.fstatSync(descriptor).isDirectory() ? "fsync:directory" : "fsync:file");
    return originalFsync(descriptor);
  };
  fs.renameSync = (from, to) => {
    events.push("rename");
    return originalRename(from, to);
  };
  try {
    writeFileAtomic(target, "durable\n");
    assert.deepEqual(events, ["fsync:file", "rename", "fsync:directory"]);
    assert.equal(readFileSync(target, "utf8"), "durable\n");
    assert.deepEqual(readdirSync(dirname(target)), ["state.json"]);

    events.length = 0;
    writeFileAtomic(join(root, "ephemeral", "state.json"), "ephemeral\n", { fsync: false });
    assert.deepEqual(events, ["rename"]);
  } finally {
    fs.fsyncSync = originalFsync;
    fs.renameSync = originalRename;
  }
});

test("treats directory fsync failures as best effort after commit", (t) => {
  const root = tempRoot(t);
  const target = join(root, "dir-fsync-error", "state.json");
  const originalFsync = fs.fsyncSync;
  let directorySyncAttempts = 0;
  fs.fsyncSync = (descriptor) => {
    if (fs.fstatSync(descriptor).isDirectory()) {
      directorySyncAttempts += 1;
      throw Object.assign(new Error("unsupported directory fsync"), { code: "EINVAL" });
    }
    return originalFsync(descriptor);
  };
  try {
    writeFileAtomic(target, "committed\n", { mode: 0o640 });
  } finally {
    fs.fsyncSync = originalFsync;
  }

  assert.equal(directorySyncAttempts, 1);
  assert.equal(readFileSync(target, "utf8"), "committed\n");
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(dirname(target)), ["state.json"]);
});

test("replaces existing files with binary content and resets broad permissions", (t) => {
  const root = tempRoot(t);
  const target = join(root, "replace", "artifact.bin");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, Buffer.from([0, 1, 2]));
  chmodSync(target, 0o644);

  const replacement = Buffer.from([9, 8, 7, 6]);
  writeFileAtomic(target, replacement, { mode: 0o600, directoryMode: 0o700 });

  assert.deepEqual(readFileSync(target), replacement);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dirname(target)), ["artifact.bin"]);
});

test("cleans up the temporary file and preserves the existing target on write failure", (t) => {
  const root = tempRoot(t);
  const target = join(root, "cleanup", "file.json");
  writeFileAtomic(target, "old\n");
  const originalWriteFile = fs.writeFileSync;
  fs.writeFileSync = (destination, ...rest) => {
    if (typeof destination === "number") {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return originalWriteFile(destination, ...rest);
  };
  try {
    assert.throws(
      () => writeFileAtomic(target, "new\n"),
      (error) => error.code === "ENOSPC",
    );
  } finally {
    fs.writeFileSync = originalWriteFile;
  }

  assert.equal(readFileSync(target, "utf8"), "old\n");
  assert.deepEqual(readdirSync(dirname(target)), ["file.json"]);
});

test("cleans up the temporary file when rename fails because the target is a directory", (t) => {
  const root = tempRoot(t);
  const target = join(root, "target-is-directory");
  mkdirSync(target);

  assert.throws(
    () => writeFileAtomic(target, "content\n"),
    (error) => ["EEXIST", "EISDIR", "ENOTEMPTY", "ENOTDIR"].includes(error.code),
  );
  assert.equal(statSync(target).isDirectory(), true);
  assert.equal(readdirSync(root).some((name) => name.endsWith(".tmp")), false);
});

test("propagates parent path directory errors without writing a temporary file", (t) => {
  const root = tempRoot(t);
  const blocker = join(root, "not-a-directory");
  writeFileSync(blocker, "sentinel\n");

  assert.throws(
    () => writeFileAtomic(join(blocker, "child.json"), "content\n"),
    (error) => ["EEXIST", "ENOTDIR"].includes(error.code),
  );
  assert.equal(readFileSync(blocker, "utf8"), "sentinel\n");
  assert.deepEqual(readdirSync(root), ["not-a-directory"]);
});
test("uses a short dot-prefixed same-directory temporary name independent of the target basename", (t) => {
  const root = tempRoot(t);
  const directory = join(root, "long-name");
  const maxLengthName = "a".repeat(255);
  const target = join(directory, maxLengthName);
  const temporaryNames = [];
  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    temporaryNames.push(from);
    return originalRename(from, to);
  };
  try {
    writeFileAtomic(target, "max-length\n");
  } finally {
    fs.renameSync = originalRename;
  }

  assert.equal(readFileSync(target, "utf8"), "max-length\n");
  assert.equal(temporaryNames.length, 1);
  const temporary = temporaryNames[0];
  assert.equal(dirname(temporary), directory);
  assert.match(temporary.slice(directory.length + 1), /^\.[0-9]+\.[0-9a-f]{12}\.tmp$/);
  assert.equal(temporary.endsWith(maxLengthName), false);
  assert.deepEqual(readdirSync(directory), [maxLengthName]);
});
