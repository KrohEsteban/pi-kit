import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BackupService } from "../../../dist/application/backup-service.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

class FakeRunner {
  calls = [];
  result = { code: 0, stdout: "", stderr: "" };

  async run(command, args, timeoutMs) {
    this.calls.push({ command, args, timeoutMs });
    if (this.result.code === 0) writeFileSync(args[1], "tarball\n");
    return this.result;
  }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-backup-test-"));
  const home = join(root, "state");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const runner = new FakeRunner();
  const service = new BackupService(paths, runner, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, paths, runner, service };
}

test("creates a tar.gz of PI_KIT_HOME with an explicit or default destination", async (t) => {
  const { root, home, runner, service } = fixture(t);
  const target = join(root, "backups", "state.tar.gz");
  const result = await service.create(target);
  assert.equal(result.path, target);
  assert.equal(result.bytes, 8);
  assert.ok(existsSync(target));
  const call = runner.calls[0];
  assert.equal(call.command, "tar");
  assert.deepEqual(call.args, ["-czf", target, "-C", root, "state"]);

  const defaults = await service.create();
  assert.match(defaults.path, /pi-kit-2026-12-14T12-00-00-000Z\.tar\.gz$/);
  assert.ok(home !== "");
});

test("rejects destinations inside PI_KIT_HOME and propagates tar failures", async (t) => {
  const { home, runner, service } = fixture(t);
  await assert.rejects(() => service.create(join(home, "backup.tar.gz")), /outside PI_KIT_HOME/);
  assert.equal(runner.calls.length, 0);
  runner.result = { code: 2, stdout: "", stderr: "tar failed\n" };
  await assert.rejects(() => service.create(join(home, "..", "x.tar.gz")), /tar failed/);
});
