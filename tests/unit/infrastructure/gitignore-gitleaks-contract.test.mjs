import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const gitleaks = readFileSync(resolve(".gitleaks.toml"), "utf8");
const gitleaksHistory = readFileSync(resolve(".gitleaks-history.toml"), "utf8");

function allowlistPatterns(config, file = ".gitleaks.toml") {
  const section = /\[allowlist\][\s\S]*?\bpaths\s*=\s*\[([\s\S]*?)\]/.exec(config);
  assert.ok(section, `${file} must define allowlist.paths`);
  return [...section[1].matchAll(/'''([\s\S]*?)'''/g)].map((match) => new RegExp(match[1]));
}

function isIgnored(path) {
  const result = spawnSync("git", ["check-ignore", "-q", "--no-index", path], { encoding: "utf8" });
  assert.ok(result.status === 0 || result.status === 1, result.stderr || "git check-ignore failed");
  return result.status === 0;
}

const allowlisted = allowlistPatterns(gitleaks);
const allowlistedHistory = allowlistPatterns(gitleaksHistory, ".gitleaks-history.toml");
const isAllowlisted = (path) => allowlisted.some((pattern) => pattern.test(path));
const isAllowlistedHistory = (path) => allowlistedHistory.some((pattern) => pattern.test(path));

test("generated Playwright outputs are both git-ignored and gitleaks-allowlisted", () => {
  for (const path of [
    "tests/e2e/test-results/trace.zip",
    "tests/e2e/playwright-report/index.html",
  ]) {
    assert.equal(isIgnored(path), true, `${path} must be ignored by .gitignore`);
    assert.equal(isAllowlisted(path), true, `${path} must be allowlisted in .gitleaks.toml`);
  }
});

test("gitleaks allowlist anchors repo-root outputs and rejects nested copies", () => {
  for (const path of [
    "tests/e2e/test-results/leak.txt",
    "tests/e2e/playwright-report/index.html",
    ".docker/.env",
  ]) {
    assert.equal(isAllowlisted(path), true, `${path} must be allowlisted at the repo root`);
  }
  for (const path of [
    "other/tests/e2e/test-results/leak.txt",
    "other/tests/e2e/playwright-report/index.html",
    "x/.docker/.env",
  ]) {
    assert.equal(isAllowlisted(path), false, `${path} must not be allowlisted outside the repo root`);
  }
});

test("gitleaks history allowlist anchors .docker/.env to the repo root", () => {
  assert.equal(isAllowlistedHistory(".docker/.env"), true, ".docker/.env must be allowlisted at the repo root");
  for (const path of [
    "nested/.docker/.env",
    "other/.docker/.env",
    ".docker/.env.bak",
  ]) {
    assert.equal(isAllowlistedHistory(path), false, `${path} must not be allowlisted in history config`);
  }
});

test("test-results paths keep .gitignore and gitleaks allowlist aligned", () => {
  for (const path of [
    "test-results/trace.zip",
    "nested/test-results/trace.zip",
  ]) {
    assert.equal(
      isAllowlisted(path),
      isIgnored(path),
      `${path} must be allowlisted only when .gitignore hides it`,
    );
  }
});
