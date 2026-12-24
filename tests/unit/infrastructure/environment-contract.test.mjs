import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const readme = readFileSync(resolve("README.md"), "utf8");
const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");
const changelog = readFileSync(resolve("CHANGELOG.md"), "utf8");
const envTemplate = readFileSync(resolve(".docker/.env.dist"), "utf8");
const makefile = readFileSync(resolve("Makefile"), "utf8");

function envTemplateValues(content) {
  const values = new Map();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(trimmed);
    assert.ok(match, `env template line must be KEY=value: ${line}`);
    values.set(match[1], match[2]);
  }
  return values;
}

test("committed .docker/.env.dist carries only local mock/placeholder secrets", () => {
  const values = envTemplateValues(envTemplate);
  assert.equal(values.get("PI_KIT_ENGINE_TOKEN"), "local-engine-token-change-me");
  assert.equal(values.get("SEARXNG_SECRET"), "local-searxng-secret-change-me");
  assert.equal(values.get("CLOUDFLARED_TOKEN"), "");
  assert.match(envTemplate, /non-secret placeholder/i);
  assert.match(envTemplate, /make setup/i);
  assert.match(envTemplate, /production[\s\S]*replace/i);
  for (const [key, value] of values) {
    if (!/TOKEN|SECRET/.test(key)) continue;
    assert.ok(
      value === "" || value.endsWith("-change-me"),
      `${key} in .docker/.env.dist must be empty or a -change-me placeholder`,
    );
  }
  assert.doesNotMatch(envTemplate, /[a-f0-9]{32,}/, "no generated/real secrets in the template");
});

test("Makefile setup copies .docker/.env.dist to mode-600 .docker/.env", () => {
  assert.match(makefile, /^ENV_FILE := \.docker\/\.env$/m);
  assert.match(makefile, /^ENV_TEMPLATE := \.docker\/\.env\.dist$/m);
  assert.match(makefile, /install -m 600 "\$\(ENV_TEMPLATE\)" "\$\(ENV_FILE\)"/);
  assert.match(makefile, /chmod 600 "\$\(ENV_FILE\)"/);
  assert.match(makefile, /setup:.*placeholder.*production/i);
});

test("docs pin the template flow, production replacement, and delegated test environment", () => {
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ]) {
    assert.match(content, /\.docker\/\.env\.dist/, `${label} must document the committed template`);
    assert.match(content, /\.docker\/\.env\b/, `${label} must document copying to .docker/.env`);
    assert.match(content, /make setup/, `${label} must document make setup`);
    assert.match(content, /mock|placeholder/i, `${label} must describe mock/placeholder values`);
    assert.match(content, /production[\s\S]{0,160}replace/i, `${label} must require production replacement`);
    assert.match(content, /~\/\.pi-kit\/\.env/, `${label} must keep real runtime secrets in ~/.pi-kit/.env`);
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ]) {
    assert.match(content, /HARNESS_ENV_KEYS|harness-only markers|harness markers/, `${label} must document harness marker scrubbing`);
    assert.match(content, /env -u/, `${label} must document that delegated test runs do not need env -u workarounds`);
    assert.match(content, /bash\/test subprocesses|test subprocesses/, `${label} must describe delegated test subprocess environment`);
    assert.match(content, /ENGINE_SECRET_KEYS/, `${label} must name the secret key contract`);
  }
  assert.match(readme, /delegated test runs do not need\s+`env -u \.\.\.` workarounds/);
  assert.match(runbook, /delegated test runs do not depend on `env -u \.\.\.` workarounds/);
  const unreleased = changelog.slice(changelog.indexOf("## [Unreleased]"), changelog.indexOf("\n## ", changelog.indexOf("## [Unreleased]") + 1));
  assert.match(unreleased, /\(issue #251\)/);
  assert.match(unreleased, /HARNESS_ENV_KEYS/);
  assert.match(unreleased, /\.docker\/\.env\.dist/);
  assert.match(unreleased, /scrubHarnessEnvironment/);
  assert.match(unreleased, /no new dependencies, schema/);
});
