import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("extension dispatches strict /pi-kit arguments without leaking flags into backup", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-extension-command-args-"));
  const previousHome = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = home;

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const operationsModule = await jiti.import(resolve("src/application/operations.ts"));
  const originalBackup = operationsModule.Operations.prototype.backup;
  const originalClose = operationsModule.Operations.prototype.close;
  const backupCalls = [];
  let closeCalls = 0;

  operationsModule.Operations.prototype.backup = function (destination) {
    backupCalls.push(destination);
    return Promise.resolve({ destination: destination ?? null });
  };
  operationsModule.Operations.prototype.close = function () {
    closeCalls += 1;
    return originalClose.call(this);
  };
  t.after(() => {
    operationsModule.Operations.prototype.backup = originalBackup;
    operationsModule.Operations.prototype.close = originalClose;
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  const runCommand = async (args) => {
    const notices = [];
    await commands.get("pi-kit").handler(args, {
      ui: { notify: (message, level) => { notices.push({ message, level }); } },
    });
    assert.equal(notices.length, 1, JSON.stringify(notices));
    return { level: notices[0].level, payload: JSON.parse(notices[0].message) };
  };

  const custom = await runCommand("backup /tmp/custom.tar.gz");
  assert.equal(custom.level, "info");
  assert.deepEqual(custom.payload, { destination: "/tmp/custom.tar.gz" });
  assert.deepEqual(backupCalls, ["/tmp/custom.tar.gz"]);
  assert.equal(closeCalls, 1);

  const rejected = await runCommand("backup --tunnel");
  assert.equal(rejected.level, "error");
  assert.equal(rejected.payload.code, "invalid_command_usage");
  assert.match(rejected.payload.message, /backup/);
  assert.match(rejected.payload.message, /--tunnel/);
  assert.deepEqual(backupCalls, ["/tmp/custom.tar.gz"], "rejected flags must never reach backup");
  assert.equal(closeCalls, 1, "argument errors are rejected before operations are created");

  const extra = await runCommand("backup /tmp/a /tmp/b");
  assert.equal(extra.level, "error");
  assert.equal(extra.payload.code, "invalid_command_usage");
  assert.match(extra.payload.message, /\/tmp\/b/);
  assert.deepEqual(backupCalls, ["/tmp/custom.tar.gz"]);
  assert.equal(closeCalls, 1);

  const defaultBackup = await runCommand("backup");
  assert.equal(defaultBackup.level, "info");
  assert.deepEqual(defaultBackup.payload, { destination: null });
  assert.deepEqual(backupCalls, ["/tmp/custom.tar.gz", undefined]);
  assert.equal(closeCalls, 2);

  const job = await runCommand("job list");
  assert.equal(job.level, "info");
  assert.equal(job.payload.code, "invalid_command");
  assert.match(job.payload.message, /Commands:.*backup/);
  assert.equal(closeCalls, 2, "CLI-only commands must not create operations");
});
