import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ChatRepository } from "../../dist/infrastructure/chat-repository.js";
import { ORCHESTRATOR_TOOLS } from "../../dist/infrastructure/pi-rpc-process.js";
import { resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../dist/infrastructure/sqlite-database.js";

function registerExtension(extension, { chatId } = {}) {
  if (chatId === undefined) delete process.env.PI_KIT_CHAT_ID;
  else process.env.PI_KIT_CHAT_ID = chatId;
  const tools = new Map();
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => {
      assert.ok(!commands.has(name), `duplicate command registration: ${name}`);
      commands.set(name, options);
    },
    registerTool: (tool) => {
      assert.ok(!tools.has(tool.name), `duplicate tool registration: ${tool.name}`);
      tools.set(tool.name, tool);
    },
    on: () => () => {},
  });
  return { tools, commands };
}

test("cron extension tool manages durable jobs and returns typed errors", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-cron-tool-"));
  const home = join(root, "home");
  const previousHome = process.env.PI_KIT_HOME;
  const previousChat = process.env.PI_KIT_CHAT_ID;
  process.env.PI_KIT_HOME = home;
  delete process.env.PI_KIT_CHAT_ID;
  t.after(() => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousChat === undefined) delete process.env.PI_KIT_CHAT_ID;
    else process.env.PI_KIT_CHAT_ID = previousChat;
    rmSync(root, { recursive: true, force: true });
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const chats = new ChatRepository(paths.databaseFile);
  chats.create({
    id: "chat-1",
    title: "Target",
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    busy: false,
  });
  chats.close();

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const { tools, commands } = registerExtension(extension);

  assert.equal(tools.has("cron"), true);
  assert.equal([...tools.keys()].filter((name) => name === "cron").length, 1);
  assert.deepEqual([...commands.keys()], ["pi-kit"]);
  assert.equal(commands.has("cron"), false, "cron must not collide with a Pi command");
  assert.ok(ORCHESTRATOR_TOOLS.split(",").includes("cron"));
  const manifest = JSON.parse(readFileSync(resolve("roles/roles.json"), "utf8"));
  for (const role of manifest.roles) {
    assert.ok(!role.tools.includes("cron"), `delegated role ${role.id} must not receive cron`);
  }

  const cron = tools.get("cron");
  assert.match(cron.description, /current chat/i);
  assert.ok(cron.promptGuidelines.some((line) => /later.*reminder.*periodic/i.test(line)));
  assert.ok(cron.promptGuidelines.some((line) => /do not answer in text only/i.test(line)));

  const missingDefaultChat = await cron.execute("1", {
    action: "add",
    name: "Later",
    kind: "interval",
    schedule: "15m",
    message: "Ping me",
  });
  assert.equal(missingDefaultChat.details.ok, false);
  assert.equal(missingDefaultChat.details.error.code, "invalid_job_request");
  assert.match(missingDefaultChat.details.error.message, /chatId is required/);
  assert.match(missingDefaultChat.content[0].text, /cron error \[invalid_job_request\]: chatId is required/);

  for (const explicitBlankChatId of ["", "   "]) {
    const blankChatInTerminal = await cron.execute("1", {
      action: "add",
      name: "Blank chat",
      kind: "interval",
      schedule: "15m",
      message: "Ping me",
      chatId: explicitBlankChatId,
    });
    assert.equal(blankChatInTerminal.details.ok, false);
    assert.equal(blankChatInTerminal.details.error.code, "invalid_chat_id");
    assert.match(blankChatInTerminal.content[0].text, /cron error \[invalid_chat_id\]/);
  }

  const invalidName = await cron.execute("1", {
    action: "add",
    name: "   ",
    kind: "cron",
    schedule: "0 7 * * *",
    message: "Hello",
    chatId: "chat-1",
  });
  assert.equal(invalidName.details.ok, false);
  assert.equal(invalidName.details.error.code, "invalid_job_name");
  assert.match(invalidName.content[0].text, /cron error \[invalid_job_name\]/);

  const missingChat = await cron.execute("1", {
    action: "add",
    name: "Morning",
    kind: "cron",
    schedule: "0 7 * * *",
    message: "Hello",
    chatId: "missing-chat",
  });
  assert.equal(missingChat.details.ok, false);
  assert.equal(missingChat.details.error.code, "chat_not_found");
  assert.match(missingChat.content[0].text, /cron error \[chat_not_found\]/);

  const invalidChatId = await cron.execute("1", {
    action: "add",
    name: "Morning",
    kind: "cron",
    schedule: "0 7 * * *",
    message: "Hello",
    chatId: "bad/chat",
  });
  assert.equal(invalidChatId.details.ok, false);
  assert.equal(invalidChatId.details.error.code, "invalid_chat_id");
  assert.match(invalidChatId.content[0].text, /cron error \[invalid_chat_id\]/);

  const missingJobId = await cron.execute("1", { action: "history" });
  assert.equal(missingJobId.details.ok, false);
  assert.equal(missingJobId.details.error.code, "invalid_job_request");
  const unknownJob = await cron.execute("1", { action: "enable", jobId: "missing-job" });
  assert.equal(unknownJob.details.ok, false);
  assert.equal(unknownJob.details.error.code, "job_not_found");

  const added = await cron.execute("1", {
    action: "add",
    name: "Quarter hour",
    kind: "interval",
    schedule: "15m",
    message: "Check the queue",
    chatId: "chat-1",
  });
  assert.equal(added.details.ok, true);
  const job = added.details.job;
  assert.equal(job.name, "Quarter hour");
  assert.equal(job.scheduleKind, "interval");
  assert.equal(job.scheduleValue, "900");
  assert.equal(job.chatId, "chat-1");
  assert.equal(job.enabled, true);
  assert.match(added.content[0].text, new RegExp(`Added job ${job.id}`));

  const second = await cron.execute("1", {
    action: "add",
    name: "Morning",
    kind: "cron",
    schedule: "0 7 * * *",
    message: "Summarize the day",
    chatId: "chat-1",
  });
  assert.equal(second.details.ok, true);
  assert.equal(second.details.job.scheduleValue, "0 7 * * *");

  const listed = await cron.execute("1", { action: "list" });
  assert.equal(listed.details.ok, true);
  assert.equal(listed.details.jobs.length, 2);
  assert.match(listed.content[0].text, /Quarter hour/);
  assert.match(listed.content[0].text, /Morning/);

  const disabled = await cron.execute("1", { action: "disable", jobId: job.id });
  assert.equal(disabled.details.ok, true);
  assert.equal(disabled.details.job.enabled, false);
  assert.equal(disabled.details.job.nextRunAt, null);
  assert.match(disabled.content[0].text, /Disabled job/);

  const enabled = await cron.execute("1", { action: "enable", jobId: job.id });
  assert.equal(enabled.details.ok, true);
  assert.equal(enabled.details.job.enabled, true);
  assert.equal(typeof enabled.details.job.nextRunAt, "string");
  assert.match(enabled.content[0].text, /Enabled job/);

  const emptyHistory = await cron.execute("1", { action: "history", jobId: job.id });
  assert.deepEqual(emptyHistory.details, { ok: true, jobId: job.id, runs: [] });
  assert.match(emptyHistory.content[0].text, /no runs/);

  const database = openSqliteDatabase(paths.databaseFile);
  try {
    database.prepare(
      `INSERT INTO job_runs
        (id, job_id, trigger, scheduled_for, started_at, finished_at, status, missed_count, summary, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "run-tool-1",
      job.id,
      "catch_up",
      "2026-12-14T12:00:00.000Z",
      "2026-12-14T12:01:00.000Z",
      "2026-12-14T12:02:00.000Z",
      "succeeded",
      2,
      "Catch-up policy: run_once; skipped 2 missed occurrence(s)\ndone",
      null,
    );
  } finally {
    database.close();
  }

  const history = await cron.execute("1", { action: "history", jobId: job.id, limit: 5 });
  assert.equal(history.details.ok, true);
  assert.equal(history.details.runs.length, 1);
  assert.equal(history.details.runs[0].id, "run-tool-1");
  assert.equal(history.details.runs[0].trigger, "catch_up");
  assert.equal(history.details.runs[0].missedCount, 2);
  assert.equal(history.details.runs[0].status, "succeeded");
  assert.match(history.content[0].text, /run=run-tool-1/);
  assert.match(history.content[0].text, /trigger=catch_up/);
  assert.match(history.content[0].text, /missed=2/);

  const removed = await cron.execute("1", { action: "remove", jobId: job.id });
  assert.equal(removed.details.ok, true);
  assert.equal(removed.details.removed, true);
  assert.equal(removed.details.id, job.id);
  assert.match(removed.content[0].text, /Removed job/);

  const afterRemove = await cron.execute("1", { action: "list" });
  assert.equal(afterRemove.details.jobs.length, 1);
  assert.equal(afterRemove.details.jobs[0].name, "Morning");
});

test("cron extension tool defaults add to the current chat and validates explicit chat ids", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-cron-tool-current-chat-"));
  const home = join(root, "home");
  const previousHome = process.env.PI_KIT_HOME;
  const previousChat = process.env.PI_KIT_CHAT_ID;
  process.env.PI_KIT_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousChat === undefined) delete process.env.PI_KIT_CHAT_ID;
    else process.env.PI_KIT_CHAT_ID = previousChat;
    rmSync(root, { recursive: true, force: true });
  });

  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  const chats = new ChatRepository(paths.databaseFile);
  for (const id of ["chat-1", "chat-2"]) {
    chats.create({
      id,
      title: id,
      createdAt: "2026-12-14T12:00:00.000Z",
      updatedAt: "2026-12-14T12:00:00.000Z",
      busy: false,
    });
  }
  chats.close();

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const { tools } = registerExtension(extension, { chatId: "chat-1" });
  const cron = tools.get("cron");

  const defaulted = await cron.execute("1", {
    action: "add",
    name: "Daily reminder",
    kind: "cron",
    schedule: "0 7 * * *",
    message: "Review the queue",
  });
  assert.equal(defaulted.details.ok, true);
  assert.equal(defaulted.details.job.chatId, "chat-1");
  assert.match(defaulted.content[0].text, /chat=chat-1/);

  const explicit = await cron.execute("1", {
    action: "add",
    name: "Other chat reminder",
    kind: "once",
    schedule: "2099-01-01T09:00:00Z",
    message: "Open the other chat",
    chatId: "chat-2",
  });
  assert.equal(explicit.details.ok, true);
  assert.equal(explicit.details.job.chatId, "chat-2");
  assert.match(explicit.content[0].text, /chat=chat-2/);

  for (const explicitBlankChatId of ["", "   "]) {
    const blankChatWithCurrent = await cron.execute("1", {
      action: "add",
      name: "Blank chat",
      kind: "interval",
      schedule: "15m",
      message: "Ping",
      chatId: explicitBlankChatId,
    });
    assert.equal(blankChatWithCurrent.details.ok, false);
    assert.equal(blankChatWithCurrent.details.error.code, "invalid_chat_id");
    assert.match(blankChatWithCurrent.content[0].text, /cron error \[invalid_chat_id\]/);
  }

  const missingExplicit = await cron.execute("1", {
    action: "add",
    name: "Missing chat",
    kind: "interval",
    schedule: "15m",
    message: "Ping",
    chatId: "missing-chat",
  });
  assert.equal(missingExplicit.details.ok, false);
  assert.equal(missingExplicit.details.error.code, "chat_not_found");
});
