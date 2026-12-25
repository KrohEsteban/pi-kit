import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseEnvValues,
  readEnvValues,
  updateEnvFileAtomic,
  writeEnvFileAtomic,
} from "../../../dist/infrastructure/env-file.js";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-env-file-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("parseEnvValues reads valid entries and ignores comments, blanks, and malformed lines", () => {
  const values = parseEnvValues([
    "# comment",
    "",
    "PI_KIT_ENGINE_TOKEN=abc123",
    "CUSTOM_KEY=value with spaces",
    "lower_case=ignored",
    "BROKEN LINE",
    "SEARXNG_SECRET=secret\r",
    "",
  ].join("\n"));
  assert.deepEqual([...values.entries()], [
    ["PI_KIT_ENGINE_TOKEN", "abc123"],
    ["CUSTOM_KEY", "value with spaces"],
    ["SEARXNG_SECRET", "secret"],
  ]);
});

test("writeEnvFileAtomic preserves unrelated keys, sorts entries, and enforces mode 600", (t) => {
  const root = tempRoot(t);
  const directory = join(root, "state");
  const path = join(directory, ".env");
  writeFileSync(join(root, "placeholder"), "");

  const initial = new Map([
    ["PI_KIT_ENGINE_TOKEN", "old-engine"],
    ["PI_KIT_WEB_TOKEN", "old-web"],
    ["SEARXNG_SECRET", "old-searxng"],
    ["CLOUDFLARED_TOKEN", "cloudflare-sentinel"],
    ["CUSTOM_KEY", "custom value"],
  ]);
  writeEnvFileAtomic(path, initial);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readEnvValues(path), initial);
  assert.ok(readFileSync(path, "utf8").endsWith("\n"));
  assert.deepEqual(readdirSync(directory), [".env"]);

  // Simulate a broader pre-existing mode and verify atomic replacement resets it.
  chmodSync(path, 0o644);
  const updated = readEnvValues(path);
  updated.set("PI_KIT_ENGINE_TOKEN", "new-engine");
  updated.set("PI_KIT_WEB_TOKEN", "new-web");
  updated.set("SEARXNG_SECRET", "new-searxng");
  writeEnvFileAtomic(path, updated);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(directory), [".env"]);
  const reread = readEnvValues(path);
  assert.equal(reread.get("PI_KIT_ENGINE_TOKEN"), "new-engine");
  assert.equal(reread.get("PI_KIT_WEB_TOKEN"), "new-web");
  assert.equal(reread.get("SEARXNG_SECRET"), "new-searxng");
  assert.equal(reread.get("CLOUDFLARED_TOKEN"), "cloudflare-sentinel");
  assert.equal(reread.get("CUSTOM_KEY"), "custom value");
});

test("updateEnvFileAtomic preserves operator layout while updating and appending managed keys", (t) => {
  const root = tempRoot(t);
  const directory = join(root, "state");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, ".env");
  const original = [
    "# operator note",
    "",
    "PI_KIT_ENGINE_TOKEN=old-engine",
    "lowercase_key=preserved",
    "CUSTOM_KEY=custom value",
    "PI_KIT_WEB_TOKEN=old-web",
    "not a valid line",
    "",
  ].join("\n");
  writeFileSync(path, original, { mode: 0o644 });

  updateEnvFileAtomic(path, new Map([
    ["PI_KIT_ENGINE_TOKEN", "new-engine"],
    ["PI_KIT_WEB_TOKEN", "new-web"],
    ["SEARXNG_SECRET", "new-searxng"],
  ]));

  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(directory), [".env"]);
  assert.equal(readFileSync(path, "utf8"), [
    "# operator note",
    "",
    "PI_KIT_ENGINE_TOKEN=new-engine",
    "lowercase_key=preserved",
    "CUSTOM_KEY=custom value",
    "PI_KIT_WEB_TOKEN=new-web",
    "not a valid line",
    "SEARXNG_SECRET=new-searxng",
    "",
  ].join("\n"));
  assert.deepEqual([...readEnvValues(path).entries()], [
    ["PI_KIT_ENGINE_TOKEN", "new-engine"],
    ["CUSTOM_KEY", "custom value"],
    ["PI_KIT_WEB_TOKEN", "new-web"],
    ["SEARXNG_SECRET", "new-searxng"],
  ]);
});

test("updateEnvFileAtomic seeds a missing file with sorted mode-600 entries", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", ".env");
  updateEnvFileAtomic(path, new Map([["PI_KIT_WEB_TOKEN", "web"], ["CLOUDFLARED_TOKEN", ""]]));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, "utf8"), "CLOUDFLARED_TOKEN=\nPI_KIT_WEB_TOKEN=web\n");
  assert.deepEqual(readdirSync(join(root, "state")), [".env"]);
});

test("updateEnvFileAtomic preserves CRLF for updated and appended keys without mixed endings", (t) => {
  const root = tempRoot(t);
  const directory = join(root, "state");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, ".env");
  writeFileSync(path, "# operator note\r\n\r\nPI_KIT_WEB_TOKEN=old-web\r\nlowercase_key=preserved\r\n");

  updateEnvFileAtomic(path, new Map([
    ["PI_KIT_WEB_TOKEN", "new-web"],
    ["SEARXNG_SECRET", "new-searxng"],
  ]));

  const content = readFileSync(path, "utf8");
  assert.equal(content, "# operator note\r\n\r\nPI_KIT_WEB_TOKEN=new-web\r\nlowercase_key=preserved\r\nSEARXNG_SECRET=new-searxng\r\n");
  assert.equal(/\r(?!\n)/.test(content), false, "no bare CR line endings");
  assert.equal(/[^\r]\n/.test(content), false, "no LF-only line endings");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual([...readEnvValues(path).entries()], [
    ["PI_KIT_WEB_TOKEN", "new-web"],
    ["SEARXNG_SECRET", "new-searxng"],
  ]);
});

test("writeEnvFileAtomic and updateEnvFileAtomic reject invalid keys and multiline values without leaking secrets", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", ".env");
  const secret = "super-secret-value-must-not-leak";
  for (const write of [writeEnvFileAtomic, updateEnvFileAtomic]) {
    assert.throws(
      () => write(path, new Map([["lower_case", "value"]])),
      (error) => /Invalid environment variable name/.test(error.message) && !error.message.includes("value"),
    );
    assert.throws(
      () => write(path, new Map([["PI_KIT_WEB_TOKEN", `${secret}\nextra`]])),
      (error) => /must not contain newlines/.test(error.message) && !error.message.includes(secret),
    );
    assert.throws(
      () => write(path, new Map([["PI_KIT_WEB_TOKEN", `prefix-${secret}\r`]])),
      (error) => /must not contain newlines/.test(error.message) && !error.message.includes(secret),
    );
  }
});
