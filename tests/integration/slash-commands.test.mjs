import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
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
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.children.push(child);
  await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/healthz`);
    return response.ok;
  }, "engine health");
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

test("lists Pi's dynamic commands and streams command notices", { timeout: 45_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-slash-"));
  const context = {
    directory,
    home: join(directory, "home"),
    history: join(directory, "history.json"),
    port: 19_000 + Math.floor(Math.random() * 1_000),
    token: "b".repeat(64),
    children: [],
  };
  context.baseUrl = `http://127.0.0.1:${context.port}`;
  const fakePi = join(directory, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  t.after(async () => {
    for (const child of context.children) await stopEngine(child);
    rmSync(directory, { recursive: true, force: true });
  });

  await startEngine(context);
  const headers = { authorization: `Bearer ${context.token}`, "content-type": "application/json" };
  const createdResponse = await fetch(`${context.baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
  assert.equal(createdResponse.status, 201);
  const { session } = await createdResponse.json();

  const commandsResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/commands`, { headers });
  assert.equal(commandsResponse.status, 200);
  const { commands } = await commandsResponse.json();
  const expectedNames = [
    "pi-kit",
    "pi-kit-status",
    "skill:architecture",
    "skill:build-project",
    "skill:ci-cd",
    "skill:code-review",
    "skill:conventions",
    "skill:create-pr",
    "skill:docker",
    "skill:pi-kit-maintenance",
    "skill:project-layout",
    "skill:quality-gates",
    "skill:security",
    "skill:testing",
  ];
  assert.deepEqual(commands.map((command) => command.name), expectedNames);
  assert.deepEqual(
    commands.map((command) => command.source),
    ["extension", "prompt", ...expectedNames.slice(2).map(() => "skill")],
  );
  assert.ok(commands.length > 12, "command list is not truncated to 12");
  assert.deepEqual(
    [...new Set(commands.map((command) => command.source))].sort(),
    ["extension", "prompt", "skill"],
    "all three command sources are represented",
  );
  assert.ok(
    !commands.some((command) => command.name === "llama" || command.name === "mcp"),
    "chat child must not expose built-in extension commands /llama or /mcp",
  );

  const eventResponse = await fetch(`${context.baseUrl}/v1/events`, { headers });
  assert.equal(eventResponse.status, 200);
  const reader = eventResponse.body.getReader();
  const notice = (async () => {
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return null;
      text += decoder.decode(value, { stream: true });
      const line = text.split("\n").find((candidate) => candidate.includes('"type":"notice"'));
      if (line !== undefined) return JSON.parse(line.replace(/^data: /, ""));
    }
  })();

  const promptResponse = await fetch(`${context.baseUrl}/v1/sessions/${session.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "/pi-kit doctor" }),
  });
  assert.equal(promptResponse.status, 202);
  assert.deepEqual(await promptResponse.json(), { accepted: true, disposition: "handled" });
  const event = await notice;
  assert.equal(event.type, "notice");
  assert.equal(event.level, "info");
  assert.equal(event.message, "pi-kit doctor: ok");
  await reader.cancel();

  const snapshot = await waitFor(async () => {
    const response = await fetch(`${context.baseUrl}/v1/sessions/${session.id}`, { headers });
    const body = await response.json();
    return body.summary.busy === false ? body : null;
  }, "settled command");
  assert.deepEqual(snapshot.messages, []);
});
