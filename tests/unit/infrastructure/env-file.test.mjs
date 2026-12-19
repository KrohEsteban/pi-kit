import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseEnvValues,
  readEnvValues,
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

test("writeEnvFileAtomic rejects invalid keys and multiline values without leaking secrets", (t) => {
  const root = tempRoot(t);
  const path = join(root, "state", ".env");
  const secret = "super-secret-value-must-not-leak";
  assert.throws(
    () => writeEnvFileAtomic(path, new Map([["lower_case", "value"]])),
    (error) => /Invalid environment variable name/.test(error.message) && !error.message.includes("value"),
  );
  assert.throws(
    () => writeEnvFileAtomic(path, new Map([["PI_KIT_WEB_TOKEN", `${secret}\nextra`]])),
    (error) => /must not contain newlines/.test(error.message) && !error.message.includes(secret),
  );
  assert.throws(
    () => writeEnvFileAtomic(path, new Map([["PI_KIT_WEB_TOKEN", `prefix-${secret}\r`]])),
    (error) => /must not contain newlines/.test(error.message) && !error.message.includes(secret),
  );
});
