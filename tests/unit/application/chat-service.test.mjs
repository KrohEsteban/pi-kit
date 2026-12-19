import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatService } from "../../../dist/application/chat-service.js";
import { AppError } from "../../../dist/domain/errors.js";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";

class FakeBackend {
  events = [];
  busy = new Set();
  messages = new Map();
  listeners = new Set();
  async createChat(summary) { this.messages.set(summary.id, []); }
  async getMessages(chatId) { return this.messages.get(chatId) ?? []; }
  async prompt(chatId, text) {
    this.busy.add(chatId);
    this.messages.get(chatId).push({ id: "user-1", role: "user", text });
    this.messages.get(chatId).push({ id: "assistant-1", role: "assistant", text: "done" });
    this.busy.delete(chatId);
  }
  async cancel(chatId) { this.busy.delete(chatId); }
  async commands(chatId) { return [{ name: `command-${chatId.slice(0, 4)}`, description: "A command", source: "extension" }]; }
  isBusy(chatId) { return this.busy.has(chatId); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async dispose() {}
}

class TurnBackend {
  busy = new Set();
  listeners = new Set();
  cancelCalls = [];
  promptCalls = [];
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
  async commands() { return []; }
  isBusy(chatId) { return this.busy.has(chatId); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async dispose() {}
}

function turnFixture(t, behavior) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-turn-test-"));
  const path = join(directory, "state.sqlite");
  const backend = new TurnBackend(behavior);
  const repository = new ChatRepository(path);
  const service = new ChatService(repository, backend, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { service, backend };
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-test-"));
  const path = join(directory, "state.sqlite");
  const backend = new FakeBackend();
  const repository = new ChatRepository(path);
  const service = new ChatService(repository, backend, () => new Date("2026-12-14T12:00:00.000Z"));
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { service, backend, path };
}

test("creates, lists, and reads a chat", async (t) => {
  const { service } = fixture(t);
  const created = await service.createChat();
  const snapshot = await service.getChat(created.id);
  assert.equal(snapshot.summary.title, "New chat");
  assert.deepEqual(snapshot.messages, []);
  assert.equal(service.listChats()[0].id, created.id);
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
  const first = new ChatService(firstRepository, backend);
  const created = await first.createChat("Persistent");
  await first.prompt(created.id, "hello");
  firstRepository.close();
  const secondRepository = new ChatRepository(path);
  const second = new ChatService(secondRepository, backend);
  t.after(() => secondRepository.close());
  assert.equal((await second.getChat(created.id)).summary.title, "Persistent");
  assert.equal(second.listChats().length, 1);
});
