import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../../dist/domain/attachments.js";

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function startEngine(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-attachment-limits-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  const port = 19_700 + Math.floor(Math.random() * 200);
  const token = "e".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_PI_HISTORY: history,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolvePromise(); }, 4_000);
        child.once("close", () => { clearTimeout(timer); resolvePromise(); });
      });
    }
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const createChat = async () => {
    const response = await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 201);
    const created = await response.json();
    return created.session.id;
  };
  const prompt = (chatId, body) => fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body,
  });
  return { home, headers, createChat, prompt };
}

function attachment(name, size) {
  return {
    name,
    mimeType: "application/octet-stream",
    data: Buffer.alloc(size, 0x61).toString("base64"),
  };
}

function uploadsDirectory(home, chatId) {
  return join(home, "uploads", chatId);
}

function uploadFiles(home, chatId) {
  const directory = uploadsDirectory(home, chatId);
  return existsSync(directory) ? readdirSync(directory) : [];
}

test("accepts the documented maximum attachment payload", { timeout: 120_000 }, async (t) => {
  const engine = await startEngine(t);
  const chatId = await engine.createChat();
  const sizesInMiB = [10, 5, 2, 2, 1, 1, 1, 1, 1, 1];
  assert.equal(sizesInMiB.length, MAX_ATTACHMENTS);
  const attachments = sizesInMiB.map((mib, index) => attachment(`part-${index}.bin`, mib * 1024 * 1024));
  const totalBytes = sizesInMiB.reduce((sum, mib) => sum + mib * 1024 * 1024, 0);
  assert.equal(totalBytes, MAX_TOTAL_ATTACHMENT_BYTES);
  assert.ok(Math.max(...sizesInMiB) * 1024 * 1024 <= MAX_ATTACHMENT_BYTES);

  const body = JSON.stringify({ text: "max attachments", attachments });
  assert.ok(body.length > 30_000_000, "payload must exceed the old 30 MB body cap");
  const response = await engine.prompt(chatId, body);
  assert.equal(response.status, 202, await response.clone().text());

  const files = uploadFiles(engine.home, chatId);
  assert.equal(files.length, MAX_ATTACHMENTS);
  const storedBytes = files.reduce((sum, name) => sum + statSync(join(uploadsDirectory(engine.home, chatId), name)).size, 0);
  assert.equal(storedBytes, MAX_TOTAL_ATTACHMENT_BYTES);
});

test("rejects over-limit and invalid attachments with stable codes and no partial files", { timeout: 180_000 }, async (t) => {
  const engine = await startEngine(t);
  const send = async (attachments) => {
    const chatId = await engine.createChat();
    const response = await engine.prompt(chatId, JSON.stringify({ text: "attachments", attachments }));
    const payload = await response.json();
    return { status: response.status, payload, files: uploadFiles(engine.home, chatId) };
  };

  const tooMany = await send(Array.from({ length: 11 }, (_, index) => attachment(`f${index}.txt`, 4)));
  assert.equal(tooMany.status, 413);
  assert.equal(tooMany.payload.code, "too_many_attachments");
  assert.deepEqual(tooMany.files, []);

  const tooLarge = await send([attachment("big.bin", MAX_ATTACHMENT_BYTES + 1)]);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.payload.code, "attachment_too_large");
  assert.match(tooLarge.payload.message, /exceeds 10 MiB/);
  assert.deepEqual(tooLarge.files, []);

  const totalTooLarge = await send([
    attachment("a.bin", 10 * 1024 * 1024),
    attachment("b.bin", 10 * 1024 * 1024),
    attachment("c.bin", 5 * 1024 * 1024),
    attachment("d.bin", 1),
  ]);
  assert.equal(totalTooLarge.status, 413);
  assert.equal(totalTooLarge.payload.code, "attachments_too_large");
  assert.match(totalTooLarge.payload.message, /exceed 25 MiB total/);
  assert.deepEqual(totalTooLarge.files, []);

  const invalid = await send([
    attachment("valid.txt", 4),
    { name: "bad.txt", mimeType: "text/plain", data: "not base64!!" },
  ]);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.payload.code, "invalid_attachment");
  assert.deepEqual(invalid.files, []);
});
