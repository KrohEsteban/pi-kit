import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatService } from "../../../dist/application/chat-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";

class FakeArtifacts {
  removed = [];
  remove(chatId) { this.removed.push(chatId); }
}

class FakeBackend {
  events = [];
  busy = new Set();
  messages = new Map();
  listeners = new Set();
  removedChats = [];
  getMessagesCalls = [];
  extensionPending = new Map();
  extensionResponses = [];
  extensionCancellations = [];
  async createChat(summary) { this.messages.set(summary.id, []); }
  async getMessages(chatId) { this.getMessagesCalls.push(chatId); return this.messages.get(chatId) ?? []; }
  async prompt(chatId, text) {
    this.busy.add(chatId);
    this.messages.get(chatId).push({ id: "user-1", role: "user", text });
    this.messages.get(chatId).push({ id: "assistant-1", role: "assistant", text: "done" });
    this.busy.delete(chatId);
  }
  async cancel(chatId) { this.busy.delete(chatId); }
  async removeChat(chatId) {
    if (this.busy.has(chatId)) {
      const { AppError } = await import("../../../dist/domain/errors.js");
      throw new AppError("chat_busy", "This chat already has an active run", 409);
    }
    this.removedChats.push(chatId);
    this.messages.delete(chatId);
  }
  async commands(chatId) { return [{ name: `command-${chatId.slice(0, 4)}`, description: "A command", source: "extension" }]; }
  async respondExtensionUi(chatId, requestId, response) {
    const pending = this.extensionPending.get(chatId) ?? [];
    if (!pending.some((request) => request.id === requestId)) {
      throw new AppError("extension_ui_request_not_found", "Interactive extension request not found", 404);
    }
    this.extensionResponses.push({ chatId, requestId, response });
  }
  pendingExtensionUi(chatId) { return [...(this.extensionPending.get(chatId) ?? [])]; }
  cancelPendingExtensionUi(chatId, reason) {
    this.extensionCancellations.push({ chatId, reason });
    this.extensionPending.delete(chatId);
  }
  isBusy(chatId) { return this.busy.has(chatId); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async dispose() {}
}

class TurnBackend {
  busy = new Set();
  listeners = new Set();
  cancelCalls = [];
  promptCalls = [];
  removedChats = [];
  constructor(behavior) { this.behavior = behavior; }
  async createChat() {}
  async getMessages() { return []; }
  async prompt(chatId, text) {
    this.promptCalls.push({ chatId, text });
    return await this.behavior.prompt(chatId, text, this);
  }
  emit(event) {
    for (const listener of [...this.listeners]) listener(event);
  }
  async cancel(chatId) { this.cancelCalls.push(chatId); this.busy.delete(chatId); }
  async removeChat(chatId) { this.removedChats.push(chatId); this.busy.delete(chatId); }
  async commands() { return []; }
  async respondExtensionUi() {}
  pendingExtensionUi() { return []; }
  cancelPendingExtensionUi() {}
  isBusy(chatId) { return this.busy.has(chatId); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async dispose() {}
}

function turnFixture(t, behavior) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-turn-test-"));
  const path = join(directory, "state.sqlite");
  const backend = new TurnBackend(behavior);
  const repository = new ChatRepository(path);
  const artifacts = new FakeArtifacts();
  const service = new ChatService(repository, backend, artifacts, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { service, backend, artifacts };
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-test-"));
  const path = join(directory, "state.sqlite");
  const backend = new FakeBackend();
  const repository = new ChatRepository(path);
  const artifacts = new FakeArtifacts();
  const service = new ChatService(repository, backend, artifacts, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { service, backend, artifacts, repository, path };
}

test("creates, lists, and reads a chat", async (t) => {
  const { service } = fixture(t);
  const created = await service.createChat();
  const snapshot = await service.getChat(created.id);
  assert.equal(snapshot.summary.title, "New chat");
  assert.deepEqual(snapshot.messages, []);
  assert.equal(service.listChats().sessions[0].id, created.id);
});

test("prompts persist messages and derive the title", async (t) => {
  const { service } = fixture(t);
  const created = await service.createChat();
  await service.prompt(created.id, "Explain this repository");
  const snapshot = await service.getChat(created.id);
  assert.equal(snapshot.summary.title, "Explain this repository");
  assert.deepEqual(snapshot.messages.map((message) => message.role), ["user", "assistant"]);
});

test("rejects invalid prompts and unknown chats", async (t) => {
  const { service } = fixture(t);
  const created = await service.createChat();
  await assert.rejects(service.prompt(created.id, " "), /empty/);
  await assert.rejects(service.getChat(crypto.randomUUID()), /not found/);
});

test("lists the backend's dynamic commands for a chat", async (t) => {
  const { service } = fixture(t);
  const created = await service.createChat();
  const commands = await service.listCommands(created.id);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].source, "extension");
  await assert.rejects(service.listCommands(crypto.randomUUID()), /not found/);
});

test("allows image-only prompts and derives an Image title", async (t) => {
  const { service } = fixture(t);
  const created = await service.createChat();
  await service.prompt(created.id, "", [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
  assert.equal((await service.getChat(created.id)).summary.title, "Image");
});

test("runTurn collects the last assistant message and settles on busy false", async (t) => {
  let releaseStarted;
  const started = new Promise((resolvePromise) => { releaseStarted = resolvePromise; });
  const { service, backend } = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      releaseStarted();
      return "started";
    },
  });
  const chat = await service.createChat();
  const controller = new AbortController();
  const pending = service.runTurn(chat.id, "hello", { signal: controller.signal });
  await started;
  backend.emit({ type: "message", chatId: chat.id, message: { id: "a1", role: "assistant", text: "  final answer  " } });
  backend.emit({ type: "status", chatId: chat.id, busy: false });
  assert.deepEqual(await pending, { summary: "final answer" });
  assert.equal(backend.promptCalls.length, 1);
  assert.equal(backend.listeners.size, 0);
});

test("runTurn reports handled commands without an agent turn", async (t) => {
  const { service } = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      self.emit({ type: "status", chatId, busy: false });
      return "handled";
    },
  });
  const chat = await service.createChat();
  assert.deepEqual(
    await service.runTurn(chat.id, "/pi-kit status", { signal: new AbortController().signal }),
    { summary: "Command handled without an agent turn." },
  );
});

test("runTurn falls back when a turn produces no assistant text", async (t) => {
  const { service, backend } = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      return "started";
    },
  });
  const chat = await service.createChat();
  const pending = service.runTurn(chat.id, "hello", { signal: new AbortController().signal });
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  backend.emit({ type: "status", chatId: chat.id, busy: false });
  assert.deepEqual(await pending, { summary: "Turn completed without assistant text." });
});

test("runTurn rejects on backend error events and busy prompts", async (t) => {
  const { service, backend } = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      self.emit({ type: "error", chatId, message: "model exploded" });
      return "started";
    },
  });
  const chat = await service.createChat();
  await assert.rejects(
    service.runTurn(chat.id, "hello", { signal: new AbortController().signal }),
    (error) => error.code === "job_turn_failed" && /model exploded/.test(error.message),
  );
  assert.equal(backend.listeners.size, 0);

  backend.busy.add(chat.id);
  await assert.rejects(
    service.runTurn(chat.id, "hello", { signal: new AbortController().signal }),
    (error) => error.code === "chat_busy",
  );
  assert.equal(backend.listeners.size, 0);
});

test("runTurn rejects prompt failures and aborts by cancelling the backend", async (t) => {
  const failing = turnFixture(t, {
    async prompt() { throw new AppError("pi_rpc_error", "backend refused", 502); },
  });
  const chat = await failing.service.createChat();
  await assert.rejects(
    failing.service.runTurn(chat.id, "hello", { signal: new AbortController().signal }),
    (error) => error.code === "pi_rpc_error",
  );

  const aborting = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      return "started";
    },
  });
  const abortChat = await aborting.service.createChat();
  const controller = new AbortController();
  const pending = aborting.service.runTurn(abortChat.id, "hello", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error) => error.code === "job_run_aborted");
  assert.deepEqual(aborting.backend.cancelCalls, [abortChat.id]);
  await assert.rejects(
    aborting.service.runTurn(abortChat.id, "hello", { signal: controller.signal }),
    (error) => error.code === "job_run_aborted",
  );
});

test("runTurn enforces its own timeout and cancels the backend", async (t) => {
  const { service, backend } = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      return "started";
    },
  });
  const chat = await service.createChat();
  await assert.rejects(
    service.runTurn(chat.id, "hello", { signal: new AbortController().signal, timeoutMs: 10 }),
    (error) => error.code === "job_run_timeout" && /timed out/.test(error.message),
  );
  assert.deepEqual(backend.cancelCalls, [chat.id]);
});

test("repository retains chats across service instances", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-restart-test-"));
  const path = join(directory, "state.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const backend = new FakeBackend();
  const firstRepository = new ChatRepository(path);
  const first = new ChatService(firstRepository, backend, new FakeArtifacts());
  const created = await first.createChat("Persistent");
  await first.prompt(created.id, "hello");
  firstRepository.close();
  const secondRepository = new ChatRepository(path);
  const second = new ChatService(secondRepository, backend, new FakeArtifacts());
  t.after(() => secondRepository.close());
  assert.equal((await second.getChat(created.id)).summary.title, "Persistent");
  assert.equal(second.listChats().sessions.length, 1);
});

test("lists chats with cursor pagination, title filtering, and typed validation errors", async (t) => {
  const { service, repository, backend } = fixture(t);
  const base = Date.parse("2026-12-14T12:00:00.000Z");
  for (let index = 0; index < 35; index += 1) {
    const timestamp = new Date(base + index * 1000).toISOString();
    const padded = String(index).padStart(2, "0");
    repository.create({
      id: `chat-${padded}`,
      title: `Chat ${padded}`,
      createdAt: timestamp,
      updatedAt: timestamp,
      busy: false,
    });
  }
  const defaultPage = service.listChats();
  assert.equal(defaultPage.sessions.length, 30);
  assert.equal(typeof defaultPage.nextCursor, "string");
  assert.equal(defaultPage.sessions[0].id, "chat-34");
  backend.busy.add("chat-34");
  assert.equal(service.listChats({ limit: 1 }).sessions[0].busy, true);
  backend.busy.delete("chat-34");

  const all = service.listChats({ limit: 100 });
  assert.equal(all.sessions.length, 35);
  assert.equal(all.nextCursor, null);

  const first = service.listChats({ limit: "10" });
  assert.equal(first.sessions.length, 10);
  assert.equal(typeof first.nextCursor, "string");
  const second = service.listChats({ limit: "10", cursor: first.nextCursor });
  assert.equal(second.sessions.length, 10);
  assert.equal(second.sessions[0].id, "chat-24");
  const firstIds = new Set(first.sessions.map((session) => session.id));
  assert.equal(second.sessions.some((session) => firstIds.has(session.id)), false);

  const filtered = service.listChats({ q: "  CHAT 2 " });
  assert.ok(filtered.sessions.length > 0);
  assert.ok(filtered.sessions.every((session) => session.title.toLowerCase().includes("chat 2")));

  const specialUpdatedAt = new Date(base + 100_000).toISOString();
  const special = [
    ["special-percent", "100% done"],
    ["special-underscore", "a_b"],
    ["special-backslash", "back\\slash"],
    ["special-plain-percent", "100 done"],
    ["special-plain-underscore", "axb"],
    ["special-plain-backslash", "backslash"],
  ];
  for (const [id, title] of special) {
    repository.create({
      id,
      title,
      createdAt: specialUpdatedAt,
      updatedAt: specialUpdatedAt,
      busy: false,
    });
  }
  assert.deepEqual(service.listChats({ q: "100%" }).sessions.map((session) => session.id), ["special-percent"]);
  assert.deepEqual(service.listChats({ q: "a_b" }).sessions.map((session) => session.id), ["special-underscore"]);
  assert.deepEqual(service.listChats({ q: "\\" }).sessions.map((session) => session.id), ["special-backslash"]);

  for (const limit of [0, -1, 101, 1.5, "0", "101", "abc", "", null]) {
    assert.throws(
      () => service.listChats({ limit }),
      (error) => error.code === "invalid_chat_limit" && error.httpStatus === 400,
      `limit ${JSON.stringify(limit)} must be rejected`,
    );
  }
  const badCursors = [
    "",
    "not a cursor",
    "e30",
    Buffer.from(JSON.stringify({ updatedAt: "2026-12-14T12:00:00.000Z" })).toString("base64url"),
    "a".repeat(600),
  ];
  for (const cursor of badCursors) {
    assert.throws(
      () => service.listChats({ cursor }),
      (error) => error.code === "invalid_chat_cursor" && error.httpStatus === 400,
      `cursor ${JSON.stringify(cursor)} must be rejected`,
    );
  }
  for (const q of [
    "a".repeat(201),
    "bad\nquery",
    "alpha\n",
    "\talpha",
    "\u0085alpha",
    "alpha\u007f",
    42,
    null,
  ]) {
    assert.throws(
      () => service.listChats({ q }),
      (error) => error.code === "invalid_chat_query" && error.httpStatus === 400,
      `q ${JSON.stringify(q)} must be rejected`,
    );
  }
  assert.equal(service.listChats({ q: "  CHAT 2  " }).sessions.length > 0, true);
});

test("validates, trims, and renames chat titles while preserving busy state", async (t) => {
  const { service, backend } = fixture(t);
  const created = await service.createChat("  Project notes  ");
  assert.equal(created.title, "Project notes");
  assert.equal((await service.createChat()).title, "New chat");

  const longTitle = "a".repeat(200);
  const maxTitle = await service.createChat(longTitle);
  assert.equal(maxTitle.title, longTitle);

  for (const invalid of ["", "   ", "bad\ntitle", "a".repeat(201), null, 42]) {
    await assert.rejects(
      () => service.createChat(invalid),
      (error) => error.code === "invalid_chat_title" && error.httpStatus === 400,
    );
  }

  const renamed = await service.renameChat(created.id, "  Renamed  ");
  assert.equal(renamed.title, "Renamed");
  assert.equal(renamed.busy, false);
  assert.ok(new Date(renamed.updatedAt).getTime() >= new Date(created.updatedAt).getTime());

  backend.busy.add(created.id);
  const busyRenamed = await service.renameChat(created.id, "While busy");
  assert.equal(busyRenamed.title, "While busy");
  assert.equal(busyRenamed.busy, true);

  await assert.rejects(
    () => service.renameChat(created.id, "bad\u0000title"),
    (error) => error.code === "invalid_chat_title" && error.httpStatus === 400,
  );
  await assert.rejects(
    () => service.renameChat(crypto.randomUUID(), "Valid"),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );
});

test("deletes chats, artifacts, and backend state but rejects busy chats until cancelled", async (t) => {
  const { service, backend, artifacts, repository } = fixture(t);
  const created = await service.createChat("Delete me");
  const other = await service.createChat("Keep me");

  backend.busy.add(created.id);
  await assert.rejects(
    () => service.deleteChat(created.id),
    (error) => error.code === "chat_busy" && error.httpStatus === 409,
  );
  assert.ok(repository.find(created.id) !== null);
  assert.deepEqual(artifacts.removed, []);
  assert.deepEqual(backend.removedChats, []);

  await service.cancel(created.id);
  await service.deleteChat(created.id);
  assert.equal(repository.find(created.id), null);
  assert.deepEqual(artifacts.removed, [created.id]);
  assert.deepEqual(backend.removedChats, [created.id]);
  await assert.rejects(
    () => service.getChat(created.id),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );
  assert.ok(repository.find(other.id) !== null);

  await assert.rejects(
    () => service.deleteChat(crypto.randomUUID()),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );
});

test("delegates extension UI pending, responses, and disconnect cancellation per chat", async (t) => {
  const { service, backend } = fixture(t);
  const chatA = await service.createChat("Chat A");
  const chatB = await service.createChat("Chat B");
  const requestA = {
    id: "req-a",
    method: "input",
    title: "Value A",
  };
  backend.extensionPending.set(chatA.id, [requestA]);

  assert.deepEqual(service.pendingExtensionUi(chatA.id), [requestA]);
  assert.deepEqual(service.pendingExtensionUi(chatB.id), []);
  assert.throws(
    () => service.pendingExtensionUi(crypto.randomUUID()),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );

  await service.respondExtensionUi(chatA.id, "req-a", { value: "ok" });
  assert.deepEqual(backend.extensionResponses, [{ chatId: chatA.id, requestId: "req-a", response: { value: "ok" } }]);
  await assert.rejects(
    () => service.respondExtensionUi(chatB.id, "req-a", { value: "cross-chat" }),
    (error) => error.code === "extension_ui_request_not_found" && error.httpStatus === 404,
  );
  await assert.rejects(
    () => service.respondExtensionUi(crypto.randomUUID(), "req-a", { value: "ghost" }),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );

  assert.throws(
    () => service.extensionUiClientDisconnected(crypto.randomUUID()),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );
  assert.deepEqual(backend.extensionCancellations, []);
  service.extensionUiClientDisconnected(chatA.id);
  assert.deepEqual(backend.extensionCancellations, [{ chatId: chatA.id, reason: "disconnected" }]);
  assert.deepEqual(service.pendingExtensionUi(chatA.id), []);
  assert.deepEqual(service.pendingExtensionUi(chatB.id), []);
});

test("derives sanitized titles from prompts and falls back for image-only prompts", async (t) => {
  const { service } = fixture(t);
  const newline = await service.createChat();
  await service.prompt(newline.id, "Line one\nLine two\u0000tail");
  assert.equal((await service.getChat(newline.id)).summary.title, "Line one Line two tail");

  const long = await service.createChat();
  await service.prompt(long.id, "x".repeat(120));
  assert.equal((await service.getChat(long.id)).summary.title, "x".repeat(80));

  const image = await service.createChat();
  await service.prompt(image.id, "", [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
  assert.equal((await service.getChat(image.id)).summary.title, "Image");

  const controlOnly = await service.createChat();
  await service.prompt(controlOnly.id, "\u0000\u0001", [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
  assert.equal((await service.getChat(controlOnly.id)).summary.title, "Image");
});

test("getChat includes bounded durable notices for the chat", async (t) => {
  const { service, repository } = fixture(t);
  const created = await service.createChat("Noticed");
  repository.insertNoticeIfAbsent({
    id: "notice-1",
    chatId: created.id,
    createdAt: "2026-12-14T12:00:00.000Z",
    level: "warning",
    title: "Host update cancelled",
    body: "restart-engine: skipped",
    operationId: "op-1",
  });
  const snapshot = await service.getChat(created.id);
  assert.deepEqual(snapshot.notices, [{
    id: "notice-1",
    chatId: created.id,
    createdAt: "2026-12-14T12:00:00.000Z",
    level: "warning",
    title: "Host update cancelled",
    body: "restart-engine: skipped",
    operationId: "op-1",
  }]);
  for (let index = 0; index < 60; index += 1) {
    repository.insertNoticeIfAbsent({
      id: `notice-extra-${index}`,
      chatId: created.id,
      createdAt: `2026-12-14T12:00:${String(index).padStart(2, "0")}.000Z`,
      level: "info",
      title: "Extra",
      body: "body",
      operationId: `op-extra-${index}`,
    });
  }
  assert.equal((await service.getChat(created.id)).notices.length, 50);
  await assert.rejects(service.getChat(crypto.randomUUID()), /not found/);
});

test("getChat prefers session history reader and paginates without calling the backend", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-history-service-"));
  const path = join(directory, "state.sqlite");
  const repository = new ChatRepository(path);
  const backend = new FakeBackend();
  const reads = [];
  const entries = [
    { type: "message", id: "e1", role: "user", text: "old question" },
    { type: "message", id: "e2", role: "assistant", text: "old answer" },
    { type: "message", id: "e3", role: "user", text: "latest question" },
  ];
  const reader = {
    read(chatId) {
      reads.push(chatId);
      return {
        kind: "ok",
        entries,
        legacyMessages: [
          { id: "message-0", role: "user", text: "old question" },
          { id: "message-1", role: "assistant", text: "old answer" },
          { id: "message-2", role: "user", text: "latest question" },
        ],
      };
    },
  };
  const service = new ChatService(
    repository,
    backend,
    new FakeArtifacts(),
    () => new Date("2026-12-14T12:00:00.000Z"),
    reader,
  );
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const created = await service.createChat("History");
  const legacy = await service.getChat(created.id);
  assert.deepEqual(legacy.messages.map((message) => message.text), [
    "old question",
    "old answer",
    "latest question",
  ]);
  assert.equal(legacy.history, undefined);
  assert.equal(backend.getMessagesCalls.length, 0);

  const first = await service.getChat(created.id, { limit: 2 });
  assert.equal(first.messages, undefined);
  assert.deepEqual(first.history.entries.map((entry) => entry.id), ["e2", "e3"]);
  assert.equal(typeof first.history.nextCursor, "string");
  const second = await service.getChat(created.id, { limit: 2, cursor: first.history.nextCursor });
  assert.deepEqual(second.history.entries.map((entry) => entry.id), ["e1"]);
  assert.equal(second.history.nextCursor, null);
  assert.equal(backend.getMessagesCalls.length, 0);

  const readsBefore = reads.length;
  await assert.rejects(
    service.getChat(created.id, { limit: 0 }),
    (error) => error.code === "invalid_chat_history_limit" && error.httpStatus === 400,
  );
  await assert.rejects(
    service.getChat(created.id, { limit: 2, cursor: "bad cursor" }),
    (error) => error.code === "invalid_chat_history_cursor" && error.httpStatus === 400,
  );
  const foreign = Buffer.from(JSON.stringify({ v: 1, chatId: "other-chat", before: "e3" })).toString("base64url");
  await assert.rejects(
    service.getChat(created.id, { limit: 2, cursor: foreign }),
    (error) => error.code === "invalid_chat_history_cursor" && error.httpStatus === 400,
  );
  assert.equal(reads.length, readsBefore, "invalid queries must fail before reading session history");
  assert.equal(backend.getMessagesCalls.length, 0, "invalid queries must fail before backend fallback");
});

test("getChat paginated falls back to backend messages when the session history reader declines", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-history-fallback-"));
  const path = join(directory, "state.sqlite");
  const repository = new ChatRepository(path);
  const backend = new FakeBackend();
  const reader = { read: () => ({ kind: "fallback" }) };
  const service = new ChatService(
    repository,
    backend,
    new FakeArtifacts(),
    () => new Date("2026-12-14T12:00:00.000Z"),
    reader,
  );
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const created = await service.createChat("Fallback");
  await service.prompt(created.id, "first");
  const page = await service.getChat(created.id, { limit: 1 });
  assert.equal(page.messages, undefined);
  assert.equal(page.history.entries.length, 1);
  assert.equal(page.history.entries[0].role, "assistant");
  assert.equal(page.history.entries[0].text, "done");
  assert.equal(typeof page.history.nextCursor, "string");
  const older = await service.getChat(created.id, { limit: 1, cursor: page.history.nextCursor });
  assert.equal(older.history.entries[0].role, "user");
  assert.equal(older.history.entries[0].text, "first");
  assert.equal(older.history.nextCursor, null);
  assert.equal(backend.getMessagesCalls.length, 2);
  const stale = Buffer.from(JSON.stringify({ v: 1, chatId: created.id, before: "missing-entry" })).toString("base64url");
  await assert.rejects(
    service.getChat(created.id, { limit: 1, cursor: stale }),
    (error) => error.code === "invalid_chat_history_cursor" && error.httpStatus === 400,
  );
  assert.equal(
    backend.getMessagesCalls.length,
    3,
    "stale cursor membership is validated after fallback history resolution",
  );
});
