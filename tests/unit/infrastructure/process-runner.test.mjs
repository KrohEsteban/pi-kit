import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SystemProcessRunner } from "../../../dist/infrastructure/process-runner.js";

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test("SystemProcessRunner normal completion is unchanged", async () => {
  const runner = new SystemProcessRunner();
  const result = await runner.run(process.execPath, ["-e", "process.stdout.write('ok')"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "ok");
  assert.equal(result.stderr, "");
});

test("SystemProcessRunner abort kills the child and rejects with Command aborted", { timeout: 15_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-process-runner-abort-"));
  const pidFile = join(directory, "pid");
  const previous = process.env.FAKE_ABORT_PID_FILE;
  process.env.FAKE_ABORT_PID_FILE = pidFile;
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_ABORT_PID_FILE;
    else process.env.FAKE_ABORT_PID_FILE = previous;
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The child already exited.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const runner = new SystemProcessRunner();
  const controller = new AbortController();
  const pending = runner.run(
    process.execPath,
    [
      "-e",
      "const fs=require('node:fs');fs.writeFileSync(process.env.FAKE_ABORT_PID_FILE,String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);",
    ],
    30_000,
    { signal: controller.signal },
  );
  await waitFor(() => existsSync(pidFile), "child pid file");
  const started = Date.now();
  controller.abort();
  await assert.rejects(() => pending, /Command aborted/);
  assert.ok(Date.now() - started >= 1_500, "the ignored SIGTERM waits for kill escalation");
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => !isProcessAlive(pid), "child exit");
});

test("SystemProcessRunner rejects an already aborted signal before spawning", async () => {
  const runner = new SystemProcessRunner();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runner.run(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], 1_000, { signal: controller.signal }),
    /Command aborted/,
  );
});
