import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatRepository } from "../../../dist/infrastructure/chat-repository.js";

function openRepository(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-chat-repository-test-"));
  const repository = new ChatRepository(join(directory, "state.sqlite"));
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return repository;
}

const BASE = Date.parse("2026-12-14T12:00:00.000Z");

function seed(repository, rows) {
  for (const [index, row] of rows.entries()) {
    const timestamp = new Date(BASE + index * 1000).toISOString();
    repository.create({
      id: row.id,
      title: row.title ?? row.id,
      createdAt: timestamp,
      updatedAt: row.updatedAt ?? timestamp,
      busy: false,
    });
  }
}

test("keyset pagination walks more than 200 chats without gaps or duplicates", (t) => {
  const repository = openRepository(t);
  const rows = Array.from({ length: 250 }, (_, index) => ({
    id: `chat-${String(index).padStart(3, "0")}`,
    title: `Chat ${index}`,
  }));
  seed(repository, rows);

  const seen = [];
  let after;
  let pages = 0;
  while (true) {
    const page = repository.listPage({
      limit: 30,
      ...(after === undefined ? {} : { after }),
    });
    pages += 1;
    assert.ok(page.rows.length <= 30);
    seen.push(...page.rows.map((row) => row.id));
    if (!page.hasMore) {
      assert.equal(page.rows.length, 10);
      break;
    }
    assert.equal(page.rows.length, 30);
    const last = page.rows.at(-1);
    after = { updatedAt: last.updatedAt, id: last.id };
  }

  assert.equal(pages, 9);
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
  const expected = rows.map((row) => row.id).reverse();
  assert.deepEqual(seen, expected);
  assert.ok(seen.includes("chat-000"), "rows beyond the old silent 200-row cap remain reachable");
});

test("listPage handles exact page boundaries, final partial pages, and empty results", (t) => {
  const repository = openRepository(t);
  seed(repository, Array.from({ length: 5 }, (_, index) => ({ id: `chat-${index}` })));

  const first = repository.listPage({ limit: 2 });
  assert.deepEqual(first.rows.map((row) => row.id), ["chat-4", "chat-3"]);
  assert.equal(first.hasMore, true);
  const firstLast = first.rows.at(-1);
  const second = repository.listPage({
    limit: 2,
    after: { updatedAt: firstLast.updatedAt, id: firstLast.id },
  });
  assert.deepEqual(second.rows.map((row) => row.id), ["chat-2", "chat-1"]);
  assert.equal(second.hasMore, true);
  const secondLast = second.rows.at(-1);
  const third = repository.listPage({
    limit: 2,
    after: { updatedAt: secondLast.updatedAt, id: secondLast.id },
  });
  assert.deepEqual(third.rows.map((row) => row.id), ["chat-0"]);
  assert.equal(third.hasMore, false);
  const thirdLast = third.rows.at(-1);
  const empty = repository.listPage({
    limit: 2,
    after: { updatedAt: thirdLast.updatedAt, id: thirdLast.id },
  });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.hasMore, false);

  const exact = repository.listPage({ limit: 5 });
  assert.equal(exact.rows.length, 5);
  assert.equal(exact.hasMore, false);

  const fresh = openRepository(t);
  const freshPage = fresh.listPage({ limit: 10 });
  assert.deepEqual(freshPage.rows, []);
  assert.equal(freshPage.hasMore, false);
});

test("listPage orders deterministically by id when updated_at ties", (t) => {
  const repository = openRepository(t);
  const tied = new Date(BASE).toISOString();
  seed(repository, [
    { id: "chat-b", updatedAt: tied },
    { id: "chat-a", updatedAt: tied },
    { id: "chat-c", updatedAt: tied },
  ]);

  const first = repository.listPage({ limit: 2 });
  assert.deepEqual(first.rows.map((row) => row.id), ["chat-c", "chat-b"]);
  assert.equal(first.hasMore, true);
  const last = first.rows.at(-1);
  const second = repository.listPage({
    limit: 2,
    after: { updatedAt: last.updatedAt, id: last.id },
  });
  assert.deepEqual(second.rows.map((row) => row.id), ["chat-a"]);
  assert.equal(second.hasMore, false);
});

test("listPage filters titles case-insensitively for ASCII and escapes LIKE metacharacters", (t) => {
  const repository = openRepository(t);
  seed(repository, [
    { id: "percent", title: "100% done" },
    { id: "plain-percent", title: "100 done" },
    { id: "underscore", title: "a_b" },
    { id: "plain-underscore", title: "axb" },
    { id: "backslash", title: "back\\slash" },
    { id: "plain-backslash", title: "backslash" },
    { id: "hello", title: "Hello World" },
    { id: "other", title: "Other" },
  ]);

  const ids = (q) => repository.listPage({ limit: 50, q }).rows.map((row) => row.id).sort();
  assert.deepEqual(ids("100%"), ["percent"]);
  assert.deepEqual(ids("a_b"), ["underscore"]);
  assert.deepEqual(ids("\\"), ["backslash"]);
  assert.deepEqual(ids("back\\slash"), ["backslash"]);
  assert.deepEqual(ids("HELLO"), ["hello"]);
  assert.equal(repository.listPage({ limit: 50 }).rows.length, 8);
});

test("chat notices are ordered, bounded, idempotent per operation and chat, and removed on delete", (t) => {
  const repository = openRepository(t);
  seed(repository, [{ id: "chat-a" }, { id: "chat-b" }]);
  const notice = (id, chatId, createdAt, operationId) => ({
    id,
    chatId,
    createdAt,
    level: "info",
    title: "Host update succeeded",
    body: "body",
    operationId,
  });
  assert.equal(repository.insertNoticeIfAbsent(notice("n-b", "chat-a", "2026-01-02T00:00:00.000Z", "op-1")), true);
  assert.equal(repository.insertNoticeIfAbsent(notice("n-a", "chat-a", "2026-01-01T00:00:00.000Z", "op-0")), true);
  assert.equal(
    repository.insertNoticeIfAbsent(notice("n-duplicate", "chat-a", "2026-01-03T00:00:00.000Z", "op-1")),
    false,
    "the same operation cannot deliver twice to one chat",
  );
  assert.equal(repository.insertNoticeIfAbsent(notice("n-other-chat", "chat-b", "2026-01-01T00:00:00.000Z", "op-1")), true);
  assert.deepEqual(
    repository.listNotices("chat-a", 10).map((row) => row.id),
    ["n-a", "n-b"],
  );
  assert.deepEqual(repository.listNotices("chat-a", 1).map((row) => row.id), ["n-b"]);

  assert.equal(repository.delete("chat-a"), true);
  assert.deepEqual(repository.listNotices("chat-a", 10), []);
  assert.deepEqual(repository.listNotices("chat-b", 10).map((row) => row.id), ["n-other-chat"]);
});

test("listNotices retains the newest 50 rows chronologically with rowid ties", (t) => {
  const repository = openRepository(t);
  seed(repository, [{ id: "chat-many" }, { id: "chat-ties" }]);
  const notice = (chatId, id, createdAt) => ({
    id,
    chatId,
    createdAt,
    level: "info",
    title: id,
    body: "body",
    operationId: id,
  });

  const base = Date.parse("2026-01-01T00:00:00.000Z");
  for (let index = 0; index < 60; index += 1) {
    const id = `n-${String(index).padStart(2, "0")}`;
    const createdAt = new Date(base + index * 1000).toISOString();
    assert.equal(repository.insertNoticeIfAbsent(notice("chat-many", id, createdAt)), true);
  }
  const expectedIds = Array.from({ length: 50 }, (_, offset) => `n-${offset + 10}`);
  assert.deepEqual(repository.listNotices("chat-many", 50).map((row) => row.id), expectedIds);
  assert.deepEqual(
    repository.listNotices("chat-many", 100).map((row) => row.id),
    expectedIds,
    "callers cannot request more than the newest 50 notices",
  );
  assert.deepEqual(
    repository.listNotices("chat-many", 5).map((row) => row.id),
    ["n-55", "n-56", "n-57", "n-58", "n-59"],
  );

  const tied = "2026-02-01T00:00:00.000Z";
  for (let index = 0; index < 52; index += 1) {
    const id = `tie-${String(index).padStart(2, "0")}`;
    assert.equal(repository.insertNoticeIfAbsent(notice("chat-ties", id, tied)), true);
  }
  const tiedIds = repository.listNotices("chat-ties", 100).map((row) => row.id);
  assert.equal(tiedIds.length, 50);
  assert.equal(tiedIds[0], "tie-02");
  assert.equal(tiedIds[49], "tie-51");

  assert.equal(repository.delete("chat-many"), true);
  assert.deepEqual(repository.listNotices("chat-many", 50), []);
  assert.equal(repository.listNotices("chat-ties", 50).length, 50);
});

test("listAll returns every chat newest first for retention scans", (t) => {
  const repository = openRepository(t);
  seed(repository, [
    { id: "chat-a", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "chat-b", updatedAt: "2026-01-03T00:00:00.000Z" },
    { id: "chat-c", updatedAt: "2026-01-02T00:00:00.000Z" },
  ]);
  assert.deepEqual(
    repository.listAll().map((chat) => chat.id),
    ["chat-b", "chat-c", "chat-a"],
  );
  assert.ok(repository.listAll().every((chat) => chat.busy === false));
  assert.deepEqual(openRepository(t).listAll(), []);
});
