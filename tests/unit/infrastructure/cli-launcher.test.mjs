import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installCliLauncher } from "../../../dist/infrastructure/cli-launcher.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

test("installs an idempotent executable launcher that embeds the shell-quoted package root", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-launcher-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: state, HOME: root });
  assert.equal(paths.launcherFile, join(root, ".local", "bin", "pi-kit"));
  const packageRoot = join(root, "pkg with 'quote'");
  mkdirSync(join(packageRoot, "bin"), { recursive: true });
  writeFileSync(
    join(packageRoot, "bin", "pi-kit.mjs"),
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
  );
  const stale = join(root, "stale");
  mkdirSync(join(stale, "bin"), { recursive: true });
  writeFileSync(join(stale, "bin", "pi-kit.mjs"), "process.stdout.write('stale');\n");
  mkdirSync(state, { recursive: true });
  symlinkSync(stale, join(state, "current"), "dir");

  const first = installCliLauncher(paths, packageRoot, process.execPath);
  assert.equal(first.changed, true);
  assert.equal(statSync(paths.launcherFile).mode & 0o777, 0o755);
  const content = readFileSync(paths.launcherFile, "utf8");
  assert.ok(content.includes("bin/pi-kit.mjs"));
  assert.ok(!content.includes("$current"));
  assert.ok(!content.includes("$home/current"));
  assert.ok(content.includes(process.execPath));
  assert.doesNotMatch(content, /TOKEN=|SECRET=/);

  const cwd = join(root, "elsewhere");
  mkdirSync(cwd, { recursive: true });
  const result = spawnSync(paths.launcherFile, ["a b", "c"], {
    cwd,
    env: { ...process.env, HOME: root, PI_KIT_HOME: state },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["a b", "c"]);

  const second = installCliLauncher(paths, packageRoot, process.execPath);
  assert.equal(second.changed, false);
});

test("launcher falls back to node on PATH when the embedded binary is missing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-launcher-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: state, HOME: root });
  const packageRoot = join(root, "pkg");
  mkdirSync(join(packageRoot, "bin"), { recursive: true });
  writeFileSync(join(packageRoot, "bin", "pi-kit.mjs"), "process.stdout.write('fallback-ok\\n');\n");
  symlinkSync(process.execPath, join(root, "node"));
  installCliLauncher(paths, packageRoot, join(root, "missing-node"));
  const result = spawnSync(paths.launcherFile, ["anything"], {
    env: { ...process.env, HOME: root, PI_KIT_HOME: state, PATH: `${root}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "fallback-ok");
});

test("launcher reports a missing embedded entrypoint with PI_KIT_HOME context", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-launcher-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: state, HOME: root });
  const packageRoot = join(root, "removed-package");
  installCliLauncher(paths, packageRoot, process.execPath);
  const result = spawnSync(paths.launcherFile, [], {
    env: { ...process.env, HOME: root, PI_KIT_HOME: state },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pi-kit: missing .*bin\/pi-kit\.mjs/);
  assert.ok(result.stderr.includes(`PI_KIT_HOME=${state}`), result.stderr);
  assert.match(result.stderr, /pi-kit service install/);
});
