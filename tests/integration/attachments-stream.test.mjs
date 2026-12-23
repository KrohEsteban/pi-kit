import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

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

test("accepts multiple image and file attachments and streams thinking, tool, and text events", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-attachments-test-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  const promptLog = join(root, "prompts.jsonl");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const port = 19_500 + Math.floor(Math.random() * 200);
  const token = "f".repeat(64);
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
      FAKE_PROMPT_LOG: promptLog,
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
  const created = await (await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" })).json();
  const chatId = created.session.id;

  const eventResponse = await fetch(`${baseUrl}/v1/events`, { headers });
  const reader = eventResponse.body.getReader();
  let sseText = "";
  const streamDone = (async () => {
    const decoder = new TextDecoder();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (
        sseText.includes('"type":"thinking"') &&
        sseText.includes('"type":"tool"') &&
        sseText.includes('"type":"delta"') &&
        sseText.includes('"busy":false')
      ) {
        break;
      }
    }
  })();

  const imageBase64 = Buffer.from("fake-png").toString("base64");
  const secondImageBase64 = Buffer.from("fake-jpeg").toString("base64");
  const fileBase64 = Buffer.from("hola archivo\n").toString("base64");
  const promptResponse = await fetch(`${baseUrl}/v1/sessions/${chatId}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      text: "Mira estos adjuntos",
      attachments: [
        { name: "pixel.png", mimeType: "image/png", data: imageBase64 },
        { name: "notes.txt", mimeType: "text/plain", data: fileBase64 },
        { name: "photo.jpg", mimeType: "image/jpeg", data: secondImageBase64 },
      ],
    }),
  });
  assert.equal(promptResponse.status, 202);
  assert.deepEqual(await promptResponse.json(), { accepted: true, disposition: "started" });
  await streamDone;
  await reader.cancel();

  assert.match(sseText, /"type":"thinking"/);
  assert.match(sseText, /"type":"tool"/);
  assert.match(sseText, /"type":"delta"/);
  assert.match(sseText, /"status":"done"/);
  assert.match(sseText, /tool result/);

  const prompts = readFileSync(promptLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].images, 2);
  assert.match(prompts[0].message, /Attached file:/);
  assert.match(prompts[0].message, /notes\.txt/);

  const uploads = join(home, "uploads", chatId);
  assert.ok(existsSync(uploads));
  const files = readdirSync(uploads).sort();
  assert.equal(files.length, 3);
  assert.equal(files.some((name) => name.endsWith(".tmp")), false);
  assert.ok(files.some((name) => name.endsWith("pixel.png")));
  assert.ok(files.some((name) => name.endsWith("photo.jpg")));
  const textFile = files.find((name) => name.endsWith("notes.txt"));
  assert.ok(textFile);
  assert.equal(readFileSync(join(uploads, textFile), "utf8"), "hola archivo\n");

  const snapshot = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/sessions/${chatId}`, { headers });
    const body = await response.json();
    return body.messages.some((message) => message.role === "assistant") ? body : null;
  }, "assistant message");
  assert.match(snapshot.messages.find((message) => message.role === "user").text, /Attached file:/);
});
