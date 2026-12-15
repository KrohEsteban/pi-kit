import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatService } from "../../../dist/application/chat-service.js";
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
