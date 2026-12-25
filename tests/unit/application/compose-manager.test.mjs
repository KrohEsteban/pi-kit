import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ComposeManager } from "../../../dist/infrastructure/compose-manager.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

class FakeRunner {
  calls = [];
  async run(command, args) {
    this.calls.push([command, ...args]);
    return { code: 0, stdout: "", stderr: "" };
  }
}

test("start uses the packaged Compose file and no source copy", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-compose-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const runner = new FakeRunner();
  const manager = new ComposeManager(process.cwd(), paths, runner);
  await manager.start(true);
  const command = runner.calls[0].join(" ");
  assert.match(command, /docker compose --project-name pi-kit/);
  assert.match(command, /--profile tunnel/);
  assert.match(command, /up -d --build/);
  assert.equal(existsSync(join(paths.home, "current")), false);
  assert.ok(readFileSync(paths.launcherFile, "utf8").includes(resolve(process.cwd(), "bin", "pi-kit.mjs")));
  assert.equal(existsSync(join(paths.home, "web")), false);
  assert.equal(statSync(paths.launcherFile).mode & 0o777, 0o755);
});

test("stop is a no-op before initialization", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-stop-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const manager = new ComposeManager(process.cwd(), paths, new FakeRunner());
  assert.deepEqual(await manager.stop(), { stopped: false });
});
