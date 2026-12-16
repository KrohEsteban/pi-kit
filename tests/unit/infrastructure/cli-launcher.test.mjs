import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installCliLauncher } from "../../../dist/infrastructure/cli-launcher.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

test("installs an idempotent executable launcher that follows the current link", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-launcher-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "state"), HOME: root });
  assert.equal(paths.launcherFile, join(root, ".local", "bin", "pi-kit"));

  const first = installCliLauncher(paths, process.execPath);
  assert.equal(first.changed, true);
  assert.equal(statSync(paths.launcherFile).mode & 0o777, 0o755);
  const content = readFileSync(paths.launcherFile, "utf8");
  assert.match(content, /\$home\/current/);
  assert.ok(content.includes(process.execPath));
  assert.doesNotMatch(content, /TOKEN=|SECRET=/);

  const second = installCliLauncher(paths, process.execPath);
  assert.equal(second.changed, false);
});

test("launcher falls back to node on PATH when the embedded binary is missing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-launcher-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: state, HOME: root });
  mkdirSync(state, { recursive: true });
  mkdirSync(join(root, "pkg", "bin"), { recursive: true });
  writeFileSync(join(root, "pkg", "bin", "pi-kit.mjs"), "process.stdout.write('fallback-ok\\n');\n");
  symlinkSync(join(root, "pkg"), join(state, "current"), "dir");
  symlinkSync(process.execPath, join(root, "node"));
  installCliLauncher(paths, join(root, "missing-node"));
  const result = spawnSync(paths.launcherFile, ["anything"], {
    env: { ...process.env, HOME: root, PI_KIT_HOME: state, PATH: `${root}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "fallback-ok");
});
