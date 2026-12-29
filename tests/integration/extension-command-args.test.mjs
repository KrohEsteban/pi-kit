import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const piKitCommand = commands.get("pi-kit");
  assert.equal(typeof piKitCommand.getArgumentCompletions, "function");
  const completions = (prefix) => piKitCommand.getArgumentCompletions(prefix);
  assert.deepEqual(
    completions("").map((item) => item.label),
    [
      "start",
      "stop",
      "restart",
      "update",
      "status",
      "doctor",
      "memory",
      "dream",
      "compact",
      "backup",
      "rotate-secrets",
      "service",
    ],
  );
  assert.deepEqual(completions("memory ").map((item) => item.value), ["memory status"]);
  assert.deepEqual(completions("service ").map((item) => item.value), ["service install"]);
  assert.deepEqual(completions("dream ").map((item) => item.value), ["dream --recover-lock"]);
  assert.deepEqual(completions("start ").map((item) => item.value), ["start --tunnel"]);
  assert.deepEqual(completions("restart ").map((item) => item.value), ["restart --tunnel"]);
  assert.deepEqual(completions("update ").map((item) => item.value), ["update --tunnel"]);
  assert.equal(completions("backup "), null);
  assert.equal(completions("unknown "), null);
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

test("extension /pi-kit preserves Error code values at the command border", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-extension-error-code-"));
  const previousHome = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = home;
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const operationsModule = await jiti.import(resolve("src/application/operations.ts"));
  const originalStatus = operationsModule.Operations.prototype.status;
  t.after(() => {
    operationsModule.Operations.prototype.status = originalStatus;
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  operationsModule.Operations.prototype.status = function () {
    throw Object.assign(new Error("status probe failed"), { code: "compose_status_failed" });
  };
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  const notices = [];
  await commands.get("pi-kit").handler("status", {
    ui: { notify: (message, level) => { notices.push({ message, level }); } },
  });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "error");
  const payload = JSON.parse(notices[0].message);
  assert.equal(payload.code, "compose_status_failed");
  assert.equal(payload.message, "status probe failed");
});

test("extension /pi-kit compact triggers Pi compaction without creating host operations", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-extension-compact-"));
  const previousHome = process.env.PI_KIT_HOME;
  const previousChatId = process.env.PI_KIT_CHAT_ID;
  process.env.PI_KIT_HOME = home;
  delete process.env.PI_KIT_CHAT_ID;
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const operationsModule = await jiti.import(resolve("src/application/operations.ts"));
  const originalClose = operationsModule.Operations.prototype.close;
  let closeCalls = 0;
  operationsModule.Operations.prototype.close = function () {
    closeCalls += 1;
    return originalClose.call(this);
  };
  t.after(() => {
    operationsModule.Operations.prototype.close = originalClose;
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousChatId === undefined) delete process.env.PI_KIT_CHAT_ID;
    else process.env.PI_KIT_CHAT_ID = previousChatId;
    rmSync(home, { recursive: true, force: true });
  });
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  const notices = [];
  const compactCalls = [];
  const ctx = {
    ui: { notify: (message, level) => { notices.push({ message, level }); } },
    compact: (options) => { compactCalls.push(options); },
  };
  await commands.get("pi-kit").handler("compact", ctx);
  assert.equal(compactCalls.length, 1);
  assert.equal(typeof compactCalls[0], "object");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "info");
  assert.equal(notices[0].message, "Compactando contexto…");
  assert.ok(!notices[0].message.includes("{"), "compact must not emit raw JSON");
  compactCalls[0].onComplete({ summary: "done" });
  assert.deepEqual(notices[1], { message: "Compactación finalizada", level: "info" });
  compactCalls[0].onError(new Error("Compaction failed: provider down"));
  assert.deepEqual(notices[2], { message: "Falló la compactación", level: "error" });
  compactCalls[0].onError(new Error("Compaction cancelled"));
  assert.deepEqual(notices[3], { message: "Compactación cancelada", level: "info" });
  assert.equal(notices.length, 4);

  writeFileSync(join(home, "config.json"), JSON.stringify({ locale: "en" }));
  await commands.get("pi-kit").handler("compact", ctx);
  assert.equal(notices[4].message, "Compacting context…");
  compactCalls[1].onComplete({ summary: "done" });
  assert.deepEqual(notices[5], { message: "Compaction finished", level: "info" });
  compactCalls[1].onError(new Error("Compaction failed: provider down"));
  assert.deepEqual(notices[6], { message: "Compaction failed", level: "error" });

  process.env.PI_KIT_CHAT_ID = "chat-1";
  const webJiti = createJiti(import.meta.url, { moduleCache: false });
  const webExtension = await webJiti.import(resolve("extensions/index.ts"));
  const webCommands = new Map();
  webExtension.default({
    registerCommand: (name, options) => webCommands.set(name, options),
    registerTool: () => {},
    on: () => () => {},
  });
  const noticesBeforeWebCompact = notices.length;
  await webCommands.get("pi-kit").handler("compact", ctx);
  assert.equal(compactCalls.length, 3);
  assert.equal(notices.length, noticesBeforeWebCompact, "web chat suppresses duplicate extension compaction notices");
  compactCalls[2].onComplete({ summary: "done" });
  compactCalls[2].onError(new Error("Compaction cancelled"));
  compactCalls[2].onError(new Error("Compaction failed: provider down"));
  assert.equal(
    notices.length,
    noticesBeforeWebCompact,
    "web chat compaction end events are left to localized SSE notices",
  );
  assert.equal(closeCalls, 0, "compact must not create host operations");
});
