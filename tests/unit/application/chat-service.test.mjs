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
  contexts = new Map();
  extensionPending = new Map();
  extensionResponses = [];
  extensionCancellations = [];
  promptCalls = [];
  promptDisposition = undefined;
  async createChat(summary) { this.messages.set(summary.id, []); }
  async getMessages(chatId) { this.getMessagesCalls.push(chatId); return this.messages.get(chatId) ?? []; }
  async contextUsage(chatId) { return this.contexts.get(chatId) ?? null; }
  async prompt(chatId, text, images) {
    this.promptCalls.push({ chatId, text, images });
    this.busy.add(chatId);
    this.messages.get(chatId).push({ id: "user-1", role: "user", text });
    this.messages.get(chatId).push({ id: "assistant-1", role: "assistant", text: "done" });
    this.busy.delete(chatId);
    return this.promptDisposition;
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
  async contextUsage() { return null; }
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

class FakeAttachmentStore {
  calls = [];
  cleanupCalls = 0;
  cleanupError = undefined;
  stage(chatId, attachments) {
    this.calls.push({ chatId, attachments });
    const images = [];
    const fileLines = [];
    const paths = [];
    for (const [index, attachment] of attachments.entries()) {
      const path = `/fake/uploads/${chatId}/${index}-${attachment.name}`;
      paths.push(path);
      if (attachment.isImage) {
        images.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType });
      } else {
        fileLines.push(`Attached file: ${path}`);
      }
    }
    return {
      images,
      fileLines,
      paths,
      cleanup: () => {
        this.cleanupCalls += 1;
        if (this.cleanupError !== undefined) throw this.cleanupError;
      },
    };
  }
}

function textAttachment(name = "note.txt", content = "note") {
  return {
    name,
    mimeType: "text/plain",
    data: Buffer.from(content).toString("base64"),
    bytes: Buffer.from(content),
    isImage: false,
  };
}

function imageAttachment(name = "pixel.png", content = "pixel") {
  return {
    name,
    mimeType: "image/png",
    data: Buffer.from(content).toString("base64"),
    bytes: Buffer.from(content),
    isImage: true,
  };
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

function fixture(t, attachmentStore) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-test-"));
  const path = join(directory, "state.sqlite");
  const backend = new FakeBackend();
  const repository = new ChatRepository(path);
  const artifacts = new FakeArtifacts();
  const service = new ChatService(
    repository,
    backend,
    artifacts,
    () => new Date("2026-12-14T12:00:00.000Z"),
    undefined,
    attachmentStore,
  );
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { service, backend, artifacts, repository, path };
}

test("creates, lists, and reads a chat", async (t) => {
  const { service, backend } = fixture(t);
  const created = await service.createChat();
  const snapshot = await service.getChat(created.id);
  assert.equal(snapshot.summary.title, "New chat");
  assert.deepEqual(snapshot.messages, []);
  assert.equal(snapshot.context, null);
  backend.contexts.set(created.id, { tokens: 68000, contextWindow: 200000, percent: 34 });
  assert.deepEqual((await service.getChat(created.id)).context, {
    tokens: 68000,
    contextWindow: 200000,
    percent: 34,
  });
  assert.deepEqual((await service.getChat(created.id, { limit: 10 })).context, {
    tokens: 68000,
    contextWindow: 200000,
    percent: 34,
  });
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

test("prompt returns started, queued, and handled dispositions for text prompts", async (t) => {
  const { service, backend } = fixture(t);
  const created = await service.createChat();
  for (const disposition of ["started", "queued", "handled"]) {
    backend.promptDisposition = disposition;
    assert.equal(await service.prompt(created.id, `prompt ${disposition}`), disposition);
  }
});

test("prompt normalizes undefined, void, and unrecognized backend dispositions to started", async (t) => {
  const { service, backend } = fixture(t);
  const created = await service.createChat();
  assert.equal(await service.prompt(created.id, "void prompt"), "started");
  backend.promptDisposition = undefined;
  assert.equal(await service.prompt(created.id, "undefined prompt"), "started");
  backend.promptDisposition = "unknown";
  assert.equal(await service.prompt(created.id, "unknown prompt"), "started");
});

test("attachment prompts return backend dispositions while preserving Image title and updatedAt", async (t) => {
  const store = new FakeAttachmentStore();
  const { backend, repository, artifacts } = fixture(t, store);
  let now = Date.parse("2026-12-14T12:00:00.000Z");
  const service = new ChatService(
    repository,
    backend,
    artifacts,
    () => new Date(now),
    undefined,
    store,
  );
  for (const disposition of ["started", "queued", "handled"]) {
    now += 60_000;
    const created = await service.createChat();
    backend.promptDisposition = disposition;
    const result = await service.promptWithAttachments(created.id, {
      text: "  ",
      attachments: [imageAttachment()],
      imageOnlyFallback: "Imagen adjunta",
    });
    assert.equal(result, disposition);
    const after = repository.require(created.id);
    assert.equal(after.title, "Image");
    assert.equal(after.updatedAt, new Date(now).toISOString());
  }
});

test("cancelled pre-send prompts do not mutate chat title or updated_at", async (t) => {
  const { backend, repository, artifacts } = fixture(t);
  let now = Date.parse("2026-12-14T12:00:00.000Z");
  const service = new ChatService(repository, backend, artifacts, () => new Date(now));
  const created = await service.createChat();
  const before = repository.require(created.id);
  now += 60_000;
  backend.prompt = async () => {
    throw new AppError("prompt_cancelled", "Prompt cancelled before dispatch", 409);
  };
  await assert.rejects(
    () => service.prompt(created.id, "must not become the title"),
    (error) => error.code === "prompt_cancelled" && error.httpStatus === 409,
  );
  const after = repository.require(created.id);
  assert.equal(after.title, before.title);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.deepEqual((await service.getChat(created.id)).messages, []);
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
  await service.prompt(
    created.id,
    "",
    [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    "Attached image",
  );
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
  await service.prompt(
    image.id,
    "",
    [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    "Attached image",
  );
  assert.equal((await service.getChat(image.id)).summary.title, "Image");

  const controlOnly = await service.createChat();
  await service.prompt(
    controlOnly.id,
    "\u0000\u0001",
    [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    "Attached image",
  );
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
  const capped = (await service.getChat(created.id)).notices;
  assert.equal(capped.length, 50);
  assert.equal(capped[0].id, "notice-extra-10");
  assert.equal(capped[49].id, "notice-extra-59");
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
  assert.equal(first.history.noticesMerged, true);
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
  assert.equal(page.history.noticesMerged, true);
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

test("getChat structured history merges notices chronologically and keeps legacy fields", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-history-notices-"));
  const path = join(directory, "state.sqlite");
  const repository = new ChatRepository(path);
  const backend = new FakeBackend();
  const entries = [
    { type: "message", id: "e1", role: "user", text: "one", createdAt: "2026-12-14T12:00:01.000Z" },
    { type: "message", id: "e2", role: "assistant", text: "two", createdAt: "2026-12-14T12:00:04.000Z" },
    { type: "message", id: "e3", role: "user", text: "three", createdAt: "2026-12-14T12:00:06.000Z" },
  ];
  const reader = {
    read: () => ({
      kind: "ok",
      entries,
      legacyMessages: entries.map((entry, index) => ({
        id: `message-${index}`,
        role: entry.role,
        text: entry.text,
      })),
    }),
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
  const created = await service.createChat("Merged");
  const insertNotice = (id, createdAt, level, operationId) => repository.insertNoticeIfAbsent({
    id,
    chatId: created.id,
    createdAt,
    level,
    title: `Title ${id}`,
    body: `Body ${id}`,
    operationId,
  });
  insertNotice("n-early", "2026-12-14T12:00:02.000Z", "info", "op-1");
  insertNotice("n-equal", "2026-12-14T12:00:04.000Z", "warning", "op-2");
  insertNotice("n-late", "2026-12-14T12:00:05.000Z", "error", null);

  const legacy = await service.getChat(created.id);
  assert.equal(legacy.history, undefined);
  assert.equal(legacy.messages.length, 3);
  assert.deepEqual(legacy.notices.map((notice) => notice.id), ["n-early", "n-equal", "n-late"]);

  const structured = await service.getChat(created.id, { limit: 10 });
  assert.equal(structured.messages, undefined);
  assert.equal(structured.history.noticesMerged, true);
  assert.deepEqual(structured.history.entries.map((entry) => entry.id), [
    "e1",
    "n-early",
    "e2",
    "n-equal",
    "n-late",
    "e3",
  ]);
  assert.deepEqual(structured.history.entries.find((entry) => entry.id === "n-equal"), {
    type: "notice",
    id: "n-equal",
    createdAt: "2026-12-14T12:00:04.000Z",
    level: "warning",
    title: "Title n-equal",
    body: "Body n-equal",
    operationId: "op-2",
  });
  assert.deepEqual(structured.notices.map((notice) => notice.id), ["n-early", "n-equal", "n-late"]);

  const first = await service.getChat(created.id, { limit: 2 });
  assert.deepEqual(first.history.entries.map((entry) => entry.id), ["n-late", "e3"]);
  const second = await service.getChat(created.id, { limit: 2, cursor: first.history.nextCursor });
  assert.deepEqual(second.history.entries.map((entry) => entry.id), ["e2", "n-equal"]);
  const third = await service.getChat(created.id, { limit: 2, cursor: second.history.nextCursor });
  assert.deepEqual(third.history.entries.map((entry) => entry.id), ["e1", "n-early"]);
  assert.equal(third.history.nextCursor, null);

  const beforeNotice = Buffer.from(JSON.stringify({ v: 1, chatId: created.id, before: "n-equal" })).toString("base64url");
  const crossingNotice = await service.getChat(created.id, { limit: 2, cursor: beforeNotice });
  assert.deepEqual(crossingNotice.history.entries.map((entry) => entry.id), ["n-early", "e2"]);

  const stale = Buffer.from(JSON.stringify({ v: 1, chatId: created.id, before: "missing" })).toString("base64url");
  await assert.rejects(
    service.getChat(created.id, { limit: 2, cursor: stale }),
    (error) => error.code === "invalid_chat_history_cursor" && error.httpStatus === 400,
  );
});

test("getChat structured history caps merged notices at the newest 50 and handles empty or notice-only history", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-history-notice-cap-"));
  const path = join(directory, "state.sqlite");
  const repository = new ChatRepository(path);
  const backend = new FakeBackend();
  const reader = { read: () => ({ kind: "ok", entries: [], legacyMessages: [] }) };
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

  const empty = await service.createChat("Empty");
  assert.deepEqual(await service.getChat(empty.id, { limit: 10 }), {
    summary: { ...empty, busy: false },
    history: { entries: [], nextCursor: null, noticesMerged: true },
    notices: [],
    context: null,
  });

  const noticed = await service.createChat("Noticed");
  const base = Date.parse("2026-12-14T12:00:00.000Z");
  for (let index = 0; index < 60; index += 1) {
    repository.insertNoticeIfAbsent({
      id: `notice-${String(index).padStart(2, "0")}`,
      chatId: noticed.id,
      createdAt: new Date(base + index * 1000).toISOString(),
      level: "info",
      title: `Notice ${index}`,
      body: "body",
      operationId: `op-${index}`,
    });
  }
  const expectedIds = Array.from({ length: 50 }, (_, offset) => `notice-${String(offset + 10).padStart(2, "0")}`);
  const page = await service.getChat(noticed.id, { limit: 100 });
  assert.equal(page.history.noticesMerged, true);
  assert.deepEqual(page.history.entries.map((entry) => entry.id), expectedIds);
  assert.ok(page.history.entries.every((entry) => entry.type === "notice"));
  assert.deepEqual(page.notices.map((notice) => notice.id), expectedIds);

  const legacy = await service.getChat(noticed.id);
  assert.equal(legacy.history, undefined);
  assert.deepEqual(legacy.messages, []);
  assert.deepEqual(legacy.notices.map((notice) => notice.id), expectedIds);

  const excluded = Buffer.from(JSON.stringify({ v: 1, chatId: noticed.id, before: "notice-00" })).toString("base64url");
  await assert.rejects(
    service.getChat(noticed.id, { limit: 5, cursor: excluded }),
    (error) => error.code === "invalid_chat_history_cursor" && error.httpStatus === 400,
  );

  const fallbackChat = await service.createChat("Fallback notice");
  backend.messages.set(fallbackChat.id, [
    { id: "m1", role: "user", text: "fallback question" },
    { id: "m2", role: "assistant", text: "fallback answer" },
  ]);
  repository.insertNoticeIfAbsent({
    id: "fallback-notice",
    chatId: fallbackChat.id,
    createdAt: "2026-12-14T12:00:05.000Z",
    level: "warning",
    title: "Fallback notice",
    body: "body",
    operationId: "op-fallback",
  });
  const fallbackService = new ChatService(
    repository,
    backend,
    new FakeArtifacts(),
    () => new Date("2026-12-14T12:00:00.000Z"),
    { read: () => ({ kind: "fallback" }) },
  );
  const fallbackPage = await fallbackService.getChat(fallbackChat.id, { limit: 10 });
  assert.equal(fallbackPage.history.noticesMerged, true);
  assert.deepEqual(fallbackPage.history.entries.map((entry) => entry.id), [
    "m1",
    "m2",
    "fallback-notice",
  ]);
  assert.equal(fallbackPage.notices.length, 1);
});

test("validates chat existence, busy state, empty text, and length before staging attachments", async (t) => {
  const store = new FakeAttachmentStore();
  const { service, backend } = fixture(t, store);
  const attachments = [textAttachment()];

  await assert.rejects(
    service.promptWithAttachments(crypto.randomUUID(), {
      text: "hello",
      attachments,
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "chat_not_found" && error.httpStatus === 404,
  );
  assert.equal(store.calls.length, 0);

  const created = await service.createChat();
  backend.busy.add(created.id);
  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "hello",
      attachments,
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "chat_busy" && error.httpStatus === 409,
  );
  assert.equal(store.calls.length, 0);
  backend.busy.delete(created.id);

  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "x".repeat(32_001),
      attachments,
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "prompt_too_long" && error.httpStatus === 413,
  );
  assert.equal(store.calls.length, 0);

  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "   ",
      attachments: [],
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "empty_prompt" && error.httpStatus === 400,
  );
  assert.equal(store.calls.length, 0);
});

test("composes long user text with generated attachment lines without truncation and retains staged files", async (t) => {
  const store = new FakeAttachmentStore();
  const { service, backend } = fixture(t, store);
  const created = await service.createChat();
  const text = "x".repeat(32_000);
  const attachments = [imageAttachment(), textAttachment("notes.txt", "content")];
  await service.promptWithAttachments(created.id, {
    text,
    attachments,
    imageOnlyFallback: "Imagen adjunta",
  });

  assert.equal(store.calls.length, 1);
  assert.equal(store.cleanupCalls, 0);
  const call = backend.promptCalls[0];
  assert.equal(call.text, `${text}\n\nAttached file: /fake/uploads/${created.id}/1-notes.txt`);
  assert.ok(call.text.length > 32_000);
  assert.equal(call.images.length, 1);
  assert.deepEqual(call.images[0], {
    type: "image",
    data: imageAttachment().data,
    mimeType: "image/png",
  });
  const snapshot = await service.getChat(created.id);
  assert.equal(snapshot.summary.title, "x".repeat(80));
  assert.equal(snapshot.messages.find((message) => message.role === "user").text, call.text);
});

test("composes the localized image-only fallback while preserving Image title semantics", async (t) => {
  const store = new FakeAttachmentStore();
  const { service, backend } = fixture(t, store);
  const created = await service.createChat();
  await service.promptWithAttachments(created.id, {
    text: "  ",
    attachments: [imageAttachment()],
    imageOnlyFallback: "Imagen adjunta",
  });
  assert.equal(backend.promptCalls[0].text, "Imagen adjunta");
  assert.equal((await service.getChat(created.id)).summary.title, "Image");
  assert.equal(store.cleanupCalls, 0);
});

test("rejects image-only prompts without a localized fallback before staging", async (t) => {
  const store = new FakeAttachmentStore();
  const { service } = fixture(t, store);
  const created = await service.createChat();
  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "  ",
      attachments: [imageAttachment()],
    }),
    (error) => error.code === "invalid_prompt" && error.httpStatus === 400,
  );
  await assert.rejects(
    service.prompt(created.id, "", [imageAttachment()]),
    (error) => error.code === "invalid_prompt" && error.httpStatus === 400,
  );
  assert.equal(store.calls.length, 0);
  assert.equal(store.cleanupCalls, 0);
});

test("updates title and updated_at after accepted attachment prompts", async (t) => {
  const { backend, repository, artifacts } = fixture(t);
  const store = new FakeAttachmentStore();
  let now = Date.parse("2026-12-14T12:00:00.000Z");
  const service = new ChatService(
    repository,
    backend,
    artifacts,
    () => new Date(now),
    undefined,
    store,
  );
  const created = await service.createChat();
  now += 60_000;
  await service.promptWithAttachments(created.id, {
    text: "  Accepted prompt  ",
    attachments: [textAttachment()],
    imageOnlyFallback: "Attached image",
  });
  const after = repository.require(created.id);
  assert.ok(after.title.startsWith("Accepted prompt  Attached file: /fake/uploads/"));
  assert.equal(after.title.length, 80);
  assert.equal(after.updatedAt, new Date(now).toISOString());
  assert.equal(store.cleanupCalls, 0);
});

test("cleans staged attachments only on definite pre-send rejection including prompt_cancelled", async (t) => {
  const { backend, repository } = fixture(t);
  const store = new FakeAttachmentStore();
  const service = new ChatService(
    repository,
    backend,
    new FakeArtifacts(),
    () => new Date("2026-12-14T12:00:05.000Z"),
    undefined,
    store,
  );
  const created = await service.createChat();
  const before = repository.require(created.id);
  backend.prompt = async () => {
    throw new AppError("prompt_cancelled", "Prompt cancelled before dispatch", 409);
  };
  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "cancelled",
      attachments: [textAttachment()],
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "prompt_cancelled" && error.httpStatus === 409,
  );
  assert.equal(store.cleanupCalls, 1);
  const after = repository.require(created.id);
  assert.equal(after.title, before.title);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.deepEqual((await service.getChat(created.id)).messages, []);

  backend.prompt = async () => {
    throw new AppError("chat_capacity", "Maximum resident chat processes reached", 503);
  };
  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "capacity",
      attachments: [textAttachment()],
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "chat_capacity" && error.httpStatus === 503,
  );
  assert.equal(store.cleanupCalls, 2);
});

test("retains staged attachments on ambiguous post-dispatch timeout, process exit, not-running, unknown typed failures, and running cancel", async (t) => {
  const store = new FakeAttachmentStore();
  const { service, backend } = fixture(t, store);
  const created = await service.createChat();
  const failures = [
    new AppError("pi_rpc_timeout", "Pi RPC command timed out", 504),
    new AppError("pi_process_exited", "Pi exited with code 1", 502),
    new AppError("pi_not_running", "Pi is not running", 503),
    new AppError("pi_rpc_error", "Pi RPC command failed", 502),
    new AppError("pi_process_stopped", "Pi process stopped", 503),
    new AppError("startup_failure", "Pi failed to start", 500),
    new Error("socket hang up"),
  ];
  for (const [index, failure] of failures.entries()) {
    backend.prompt = async () => { throw failure; };
    await assert.rejects(
      service.promptWithAttachments(created.id, {
        text: `ambiguous-${index}`,
        attachments: [textAttachment()],
        imageOnlyFallback: "Attached image",
      }),
      (error) => error === failure,
    );
  }
  assert.equal(store.cleanupCalls, 0);

  backend.prompt = async () => "started";
  await service.promptWithAttachments(created.id, {
    text: "running cancel is ambiguous",
    attachments: [textAttachment()],
    imageOnlyFallback: "Attached image",
  });
  assert.equal(store.cleanupCalls, 0);
});

test("retains staged attachments when a dispatched prompt rejects after post-dispatch cancellation", async (t) => {
  const store = new FakeAttachmentStore();
  const { service, backend } = fixture(t, store);
  const created = await service.createChat();
  const before = (await service.getChat(created.id)).summary;
  const failures = [
    new AppError("pi_rpc_timeout", "Pi RPC command timed out", 504),
    new AppError("pi_process_exited", "Pi exited with code 1", 502),
    new AppError("pi_not_running", "Pi is not running", 503),
  ];
  for (const [index, failure] of failures.entries()) {
    let rejectPrompt;
    let markDispatched;
    const dispatched = new Promise((resolvePromise) => { markDispatched = resolvePromise; });
    backend.prompt = async () => {
      markDispatched();
      return await new Promise((_, reject) => { rejectPrompt = reject; });
    };
    const pending = service.promptWithAttachments(created.id, {
      text: `post-dispatch-${index}`,
      attachments: [textAttachment()],
      imageOnlyFallback: "Attached image",
    });
    await dispatched;
    await service.cancel(created.id);
    assert.equal(typeof rejectPrompt, "function");
    rejectPrompt(failure);
    await assert.rejects(pending, (error) => error === failure);
  }
  assert.equal(store.calls.length, failures.length);
  assert.equal(store.cleanupCalls, 0);
  const after = (await service.getChat(created.id)).summary;
  assert.equal(after.title, before.title);
  assert.equal(after.updatedAt, before.updatedAt);
});

test("logs cleanup failure through the injected logger without masking the primary prompt rejection", async (t) => {
  const store = new FakeAttachmentStore();
  store.cleanupError = new Error("cleanup exploded");
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-test-"));
  const path = join(directory, "state.sqlite");
  const backend = new FakeBackend();
  const repository = new ChatRepository(path);
  const logs = [];
  const service = new ChatService(
    repository,
    backend,
    new FakeArtifacts(),
    () => new Date("2026-12-14T12:00:00.000Z"),
    undefined,
    store,
    { logger: (entry) => { logs.push(entry); } },
  );
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const created = await service.createChat();
  backend.prompt = async () => {
    throw new AppError("prompt_cancelled", "Prompt cancelled before dispatch", 409);
  };
  await assert.rejects(
    service.promptWithAttachments(created.id, {
      text: "cancelled with cleanup failure",
      attachments: [textAttachment()],
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "prompt_cancelled" && error.httpStatus === 409,
  );
  assert.equal(store.cleanupCalls, 1);
  assert.ok(logs.some((entry) => (
    entry.code === "prompt_attachment_cleanup_failed"
    && entry.message === "cleanup exploded"
    && entry.chat_id === created.id
  )));
});

test("throwing cleanup logger does not mask the primary prompt rejection", async (t) => {
  const store = new FakeAttachmentStore();
  store.cleanupError = new Error("cleanup exploded");
  const { backend, repository } = fixture(t, store);
  const loggerService = new ChatService(
    repository,
    backend,
    new FakeArtifacts(),
    () => new Date("2026-12-14T12:00:00.000Z"),
    undefined,
    store,
    { logger: () => { throw new Error("logger exploded"); } },
  );
  const created = await loggerService.createChat();
  backend.prompt = async () => {
    throw new AppError("prompt_cancelled", "Prompt cancelled before dispatch", 409);
  };
  await assert.rejects(
    loggerService.promptWithAttachments(created.id, {
      text: "cancelled with throwing logger",
      attachments: [textAttachment()],
      imageOnlyFallback: "Attached image",
    }),
    (error) => error.code === "prompt_cancelled" && error.httpStatus === 409,
  );
  assert.equal(store.cleanupCalls, 1);
});

test("runTurn applies the same trimmed prompt length rule before backend dispatch", async (t) => {
  const { service, backend } = turnFixture(t, {
    async prompt(chatId, _text, self) {
      self.emit({ type: "status", chatId, busy: true });
      return "started";
    },
  });
  const chat = await service.createChat();
  const before = (await service.getChat(chat.id)).summary;
  await assert.rejects(
    service.runTurn(chat.id, "x".repeat(32_001), { signal: new AbortController().signal }),
    (error) => error.code === "prompt_too_long" && error.httpStatus === 413,
  );
  assert.equal(backend.promptCalls.length, 0);
  assert.equal(backend.listeners.size, 0);
  const after = (await service.getChat(chat.id)).summary;
  assert.equal(after.title, before.title);
  assert.equal(after.updatedAt, before.updatedAt);
});
