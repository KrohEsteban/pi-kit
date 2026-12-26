import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function startEngine(context) {
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${context.directory}:${process.env.PATH}`,
      PI_KIT_HOME: context.home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(context.port),
      PI_KIT_ENGINE_TOKEN: context.token,
      FAKE_PI_HISTORY: context.history,
      FAKE_PI_ARGS_APPEND: context.argsLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => (await fetch(`${context.baseUrl}/healthz`)).ok, "engine health");
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("chat context refreshes on profile edits and after profile changes restart the idle chat process", { timeout: 60_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-context-refresh-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    argsLog: join(directory, "args.jsonl"),
    port: 18_600 + Math.floor(Math.random() * 300),
    token: "c".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  mkdirSync(directory, { recursive: true });
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const created = await (await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" })).json();
  const chatId = created.session.id;

  const eventResponse = await fetch(`${context.baseUrl}/v1/events`, { headers });
  const eventReader = eventResponse.body.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  const readingEvents = (async () => {
    try {
      while (true) {
        const { done, value } = await eventReader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
    } catch {
      // The reader is cancelled at the end of the test.
    }
  })();

  const argsLines = () => {
    try {
      return readFileSync(context.argsLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const snapshot = async () => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${chatId}`, { headers });
    return response.json();
  };
  const promptAndWait = async (text, expectedAssistantMessages) => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${chatId}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    assert.equal(response.status, 202);
    return waitFor(async () => {
      const body = await snapshot();
      return body.messages.filter((message) => message.role === "assistant").length >= expectedAssistantMessages ? body : null;
    }, `assistant message ${expectedAssistantMessages}`);
  };

  const contextFile = join(context.home, "memory", "context.md");
  const initialContext = readFileSync(contextFile, "utf8");
  assert.match(initialContext, /<memory_context>/);
  assert.equal(statSync(contextFile).mode & 0o777, 0o600);
  assert.equal(argsLines().length, 0);

  await promptAndWait("first", 1);
  assert.equal(argsLines().length, 1);
  assert.ok(argsLines()[0].some((arg) => arg.endsWith("memory/context.md")));

  await promptAndWait("second", 2);
  assert.equal(argsLines().length, 1, "unchanged context reuses the live chat process");

  const edits = [
    { file: join(context.home, "USER.md"), content: "# User\n\nuser-edit-marker\n" },
    { file: join(context.home, "AGENTS.md"), content: "# Operating rules\n\nagents-edit-marker\n" },
    { file: join(context.home, "memory", "MEMORY.md"), content: "# Long-term memory\n\nmemory-edit-marker\n" },
  ];
  let expectedAssistants = 2;
  for (const [index, edit] of edits.entries()) {
    writeFileSync(edit.file, edit.content);
    expectedAssistants += 1;
    const latest = await promptAndWait(`edit-${index}`, expectedAssistants);
    const spawned = argsLines();
    assert.equal(spawned.length, 2 + index, `edit ${index} restarts the chat process once`);
    assert.ok(spawned.at(-1).some((arg) => arg.endsWith("memory/context.md")));
    const contextText = readFileSync(contextFile, "utf8");
    assert.match(contextText, new RegExp(edit.content.trim().split("\n").at(-1)));
    assert.match(contextText, /<memory_context>/);
    assert.ok(contextText.length <= 8000);
    assert.equal(statSync(contextFile).mode & 0o777, 0o600);
    assert.equal(latest.messages.filter((message) => message.role === "assistant").length, expectedAssistants);
  }
  writeFileSync(join(context.home, "memory", "wiki", "index.md"), "# Wiki index\n\nwiki-edit-marker\n");
  expectedAssistants += 1;
  await promptAndWait("edit-wiki", expectedAssistants);
  assert.equal(argsLines().length, edits.length + 1, "on-demand wiki index edits reuse the live chat process");
  const wikiContext = readFileSync(contextFile, "utf8");
  assert.doesNotMatch(wikiContext, /wiki-edit-marker/);
  assert.match(wikiContext, /memory\/wiki\/index\.md/);
  assert.match(wikiContext, /<memory_context>/);

  const final = await snapshot();
  const userTexts = final.messages.filter((message) => message.role === "user").map((message) => message.text);
  assert.ok(userTexts.includes("first"));
  assert.ok(userTexts.includes("second"));
  assert.ok(userTexts.includes("edit-2"));
  assert.ok(userTexts.includes("edit-wiki"));
  assert.equal(final.summary.title, "first");

  const memoryFile = join(context.home, "memory", "MEMORY.md");
  const topics = Array.from({ length: 120 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    return `- [topic-${String(index).padStart(2, "0")}-2026-01-${day}](wiki/topic-${index}.md) — detail ${index}`;
  });
  writeFileSync(memoryFile, `# Long-term memory\n\nCore.\n\n## Preferences\n\n- pref\n\n## Topics\n\n${topics.join("\n")}\n`);
  expectedAssistants += 1;
  await promptAndWait("edit-overcap", expectedAssistants);
  await waitFor(() => readFileSync(memoryFile, "utf8").length <= 3800, "refresh-path memory compaction");
  assert.equal((readFileSync(memoryFile, "utf8").match(/archive-index-\d{4}-\d{2}-\d{2}\.md\)/g) ?? []).length, 1);
  const archive = readdirSync(join(context.home, "memory", "wiki")).find((name) => name.startsWith("archive-index-"));
  assert.ok(archive, "refresh-triggered compactor writes an archive index");
  assert.match(readFileSync(join(context.home, "memory", "context.md"), "utf8"), /<memory_context>/);

  await eventReader.cancel();
  await readingEvents;
  assert.ok(!sseText.includes('"type":"error"'), "restarting the chat process must not emit an error event");
});
