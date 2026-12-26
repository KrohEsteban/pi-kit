import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const packageRoot = process.cwd();

function parseReadmeRelativeLinks(markdown) {
  const links = [];
  const prose = markdown
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");
  for (const match of prose.matchAll(/\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)) {
    const raw = match[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) continue;
    const target = raw.split(/[?#]/, 1)[0].replace(/^\.\//, "");
    if (target.length > 0) links.push(target);
  }
  return links;
}

test("package manifest matches the shipped layout", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  assert.equal(manifest.main, undefined, "manifest.main must be removed");
  for (const entry of [
    "doc/",
    "skills/",
    "bin/",
    "extensions/",
    "prompts/",
    "roles/",
    "service/",
    "src/",
    "web/",
    ".docker/",
    "astro.config.mjs",
    "CHANGELOG.md",
  ]) {
    assert.ok(manifest.files.includes(entry), `manifest.files must include ${entry}`);
  }
});

test("offline npm pack dry-run ships required files and resolves README links", (t) => {
  const cache = mkdtempSync(join(tmpdir(), "pi-kit-pack-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));

  const result = spawnSync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline", "--cache", cache],
    {
      cwd: packageRoot,
      encoding: "utf8",
      env: { ...process.env, npm_config_update_notifier: "false" },
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const report = JSON.parse(result.stdout);
  assert.ok(Array.isArray(report) && report.length === 1, "expected one npm pack report entry");
  const files = report[0].files.map((file) => file.path);
  const packed = new Set(files);

  for (const required of [
    "package.json",
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    "bin/pi-kit.mjs",
    "extensions/index.ts",
    "roles/AGENTS.md",
    "prompts/pi-kit-status.md",
    "prompts/pi-kit-batch.md",
    "skills/architecture/SKILL.md",
    "skills/pi-kit-maintenance/SKILL.md",
    "doc/architecture.md",
    "doc/runbook.md",
    "doc/workflow-contract.md",
    "web/public/icons/favicon-16.png",
    "web/public/icons/favicon-32.png",
    "web/public/icons/apple-touch-icon.png",
    "web/public/icons/icon-192.png",
    "web/public/icons/icon-512.png",
    "web/public/icons/icon-maskable-512.png",
    "web/public/manifest.webmanifest",
  ]) {
    assert.ok(packed.has(required), `packed tarball must include ${required}`);
  }

  const links = parseReadmeRelativeLinks(readFileSync(join(packageRoot, "README.md"), "utf8"));
  assert.ok(links.length > 0, "expected relative links in README.md");
  for (const target of links) {
    const resolvedDirectly = packed.has(target);
    const resolvedByDirectory = files.some((file) => file.startsWith(`${target}/`));
    assert.ok(
      resolvedDirectly || resolvedByDirectory,
      `README link target ${target} must be packed directly or as a directory`,
    );
  }

  assert.equal(files.some((file) => file === "dist" || file.startsWith("dist/")), false, "dist/ must not be packed");
  assert.equal(packed.has("dist/cli.js"), false, "dist/cli.js must not be packed");
});
