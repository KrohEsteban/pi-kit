import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ArtifactStore } from "../../../dist/infrastructure/artifact-store.js";
import {
  MAX_ARTIFACT_BYTES,
  MAX_CHAT_ARTIFACTS,
} from "../../../dist/domain/artifacts.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-artifact-store-"));
  const home = join(root, "home");
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    home,
    outside,
    artifactsDirectory: join(home, "artifacts"),
    store: new ArtifactStore({ home }),
  };
}

test("writes flat live files with private modes, scans listings, and reads bytes", (t) => {
  const { home, store } = fixture(t);
  const written = store.write("chat-1", "report.md", Buffer.from("# Report\n"));
  assert.equal(written.created, true);
  assert.equal(written.entry.name, "report.md");
  assert.equal(written.entry.size, 9);
  assert.equal(written.entry.kind, "markdown");
  assert.equal(typeof written.entry.mtimeMs, "number");
  assert.equal(statSync(join(home, "artifacts")).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "artifacts", "chat-1")).mode & 0o777, 0o700);
  const target = join(home, "artifacts", "chat-1", "report.md");
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.equal(readFileSync(target, "utf8"), "# Report\n");

  mkdirSync(join(home, "artifacts", "chat-1"), { recursive: true });
  writeFileSync(join(home, "artifacts", "chat-1", "native.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(home, "artifacts", "chat-1", ".hidden"), "skip");
  symlinkSync(join(home, "artifacts", "chat-1", "report.md"), join(home, "artifacts", "chat-1", "link.txt"));
  const listing = store.list("chat-1");
  assert.deepEqual(listing.map((entry) => entry.name), ["native.bin", "report.md"]);
  assert.equal(listing[0].kind, "other");
  assert.equal(listing[0].size, 4);
  assert.equal(listing[1].kind, "markdown");

  const read = store.read("chat-1", "native.bin");
  assert.deepEqual(read.bytes, Buffer.from([0, 1, 2, 3]));
  assert.equal(read.entry.name, "native.bin");
  assert.equal(store.pathFor("chat-1", "report.md"), target);
});

test("rejects conflicts without replace, replaces explicitly, and deletes only regular files", (t) => {
  const { home, outside, store } = fixture(t);
  store.write("chat-1", "note.txt", Buffer.from("v1"));
  assert.throws(
    () => store.write("chat-1", "note.txt", Buffer.from("v2")),
    (error) => error.code === "artifact_exists" && error.httpStatus === 409,
  );
  assert.equal(readFileSync(join(home, "artifacts", "chat-1", "note.txt"), "utf8"), "v1");

  const replaced = store.write("chat-1", "note.txt", Buffer.from("version 2"), { replace: true });
  assert.equal(replaced.created, false);
  assert.equal(replaced.entry.size, 9);
  assert.equal(readFileSync(join(home, "artifacts", "chat-1", "note.txt"), "utf8"), "version 2");

  const deleteTarget = store.write("chat-1", "delete-me.txt", Buffer.from("x")).entry.name;
  assert.equal(store.delete("chat-1", deleteTarget), true);
  assert.equal(store.delete("chat-1", deleteTarget), false);
  assert.throws(
    () => store.read("chat-1", deleteTarget),
    (error) => error.code === "artifact_not_found" && error.httpStatus === 404,
  );

  const secret = join(outside, "secret.txt");
  writeFileSync(secret, "outside");
  symlinkSync(secret, join(home, "artifacts", "chat-1", "escape.txt"));
  assert.equal(store.delete("chat-1", "escape.txt"), false);
  assert.throws(
    () => store.read("chat-1", "escape.txt"),
    (error) => error.code === "artifact_not_found" && error.httpStatus === 404,
  );
  assert.throws(
    () => store.write("chat-1", "escape.txt", Buffer.from("x"), { replace: true }),
    (error) => error.code === "artifact_exists" && error.httpStatus === 409,
  );
  assert.equal(readFileSync(secret, "utf8"), "outside");
});

test("validates chat ids, names, and symlinked roots or chat directories", (t) => {
  const { home, outside, artifactsDirectory } = fixture(t);
  const store = new ArtifactStore({ home });
  for (const chatId of ["../escape", ".hidden", "a/b", "", "chat id"]) {
    assert.throws(
      () => store.list(chatId),
      (error) => error.code === "invalid_chat_id" && error.httpStatus === 400,
    );
  }
  for (const name of ["", ".env", "../escape.txt", "a/b", "a".repeat(256)]) {
    assert.throws(
      () => store.write("chat-1", name, Buffer.from("x")),
      (error) => error.code === "invalid_artifact_name" && error.httpStatus === 400,
    );
  }

  mkdirSync(join(home, "artifacts"), { recursive: true });
  symlinkSync(outside, join(home, "artifacts", "chat-link"));
  assert.deepEqual(store.list("chat-link"), []);
  assert.throws(
    () => store.write("chat-link", "x.txt", Buffer.from("x")),
    (error) => error.code === "artifact_store_unavailable" && error.httpStatus === 500,
  );

  rmSync(artifactsDirectory, { recursive: true, force: true });
  symlinkSync(outside, artifactsDirectory);
  assert.deepEqual(store.list("chat-1"), []);
  assert.throws(
    () => store.write("chat-1", "x.txt", Buffer.from("x")),
    (error) => error.code === "artifact_store_unavailable" && error.httpStatus === 500,
  );
  assert.equal(existsSync(join(outside, "chat-1", "x.txt")), false);

  const explicit = new ArtifactStore({ artifactsDirectory: join(home, "explicit") });
  explicit.write("chat-1", "x.txt", Buffer.from("x"));
  assert.equal(readFileSync(join(home, "explicit", "chat-1", "x.txt"), "utf8"), "x");
});

test("enforces per-file, per-chat total, and file-count limits including replacements", (t) => {
  const { home, store } = fixture(t);
  assert.throws(
    () => store.write("chat-size", "large.bin", Buffer.alloc(MAX_ARTIFACT_BYTES + 1)),
    (error) => error.code === "artifact_too_large" && error.httpStatus === 413,
  );

  const directDirectory = join(home, "artifacts", "chat-direct-large");
  mkdirSync(directDirectory, { recursive: true });
  writeFileSync(join(directDirectory, "direct-huge.bin"), Buffer.alloc(MAX_ARTIFACT_BYTES + 1));
  assert.equal(store.list("chat-direct-large")[0].size, MAX_ARTIFACT_BYTES + 1);
  assert.throws(
    () => store.read("chat-direct-large", "direct-huge.bin"),
    (error) => error.code === "artifact_too_large" && error.httpStatus === 413,
  );

  store.write("chat-total", "one.bin", Buffer.alloc(10 * 1024 * 1024));
  store.write("chat-total", "two.bin", Buffer.alloc(10 * 1024 * 1024));
  store.write("chat-total", "three.bin", Buffer.alloc(5 * 1024 * 1024));
  assert.throws(
    () => store.write("chat-total", "four.bin", Buffer.alloc(1)),
    (error) => error.code === "artifact_chat_too_large" && error.httpStatus === 413,
  );
  assert.equal(store.write("chat-total", "three.bin", Buffer.alloc(1), { replace: true }).entry.size, 1);
  assert.equal(store.write("chat-total", "four.bin", Buffer.alloc(5 * 1024 * 1024 - 1)).entry.size, 5 * 1024 * 1024 - 1);

  for (let index = 0; index < MAX_CHAT_ARTIFACTS; index += 1) {
    store.write("chat-count", `file-${String(index).padStart(2, "0")}.txt`, Buffer.from("x"));
  }
  assert.equal(store.list("chat-count").length, MAX_CHAT_ARTIFACTS);
  assert.throws(
    () => store.write("chat-count", "overflow.txt", Buffer.from("x")),
    (error) => error.code === "too_many_artifacts" && error.httpStatus === 413,
  );
  assert.equal(
    store.write("chat-count", "file-00.txt", Buffer.from("replacement"), { replace: true }).created,
    false,
  );
  assert.equal(store.list("chat-count").length, MAX_CHAT_ARTIFACTS);
});
test("writes and replaces maximum-length artifact names without temp suffix overflow", (t) => {
  const { home, store } = fixture(t);
  const name = "a".repeat(255);
  const target = join(home, "artifacts", "chat-1", name);

  const written = store.write("chat-1", name, Buffer.from("v1"));
  assert.equal(written.created, true);
  assert.equal(written.entry.name, name);
  assert.equal(readFileSync(target, "utf8"), "v1");
  assert.equal(statSync(target).mode & 0o777, 0o600);

  const replaced = store.write("chat-1", name, Buffer.from("v2"), { replace: true });
  assert.equal(replaced.created, false);
  assert.equal(replaced.entry.size, 2);
  assert.equal(readFileSync(target, "utf8"), "v2");
  assert.deepEqual(readdirSync(join(home, "artifacts", "chat-1")), [name]);
});

test("ignores hidden atomic-write temp files in listings and artifact counts", (t) => {
  const { home, store } = fixture(t);
  const directory = join(home, "artifacts", "chat-hidden-temp");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `.${process.pid}.0123456789ab.tmp`), "orphan\n");

  assert.deepEqual(store.list("chat-hidden-temp"), []);
  for (let index = 0; index < MAX_CHAT_ARTIFACTS; index += 1) {
    store.write("chat-hidden-temp", `visible-${String(index).padStart(2, "0")}.txt`, Buffer.from("x"));
  }
  assert.equal(store.list("chat-hidden-temp").length, MAX_CHAT_ARTIFACTS);
  assert.equal(store.list("chat-hidden-temp").some((entry) => entry.name.endsWith(".tmp")), false);
});
