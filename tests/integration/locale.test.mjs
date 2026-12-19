import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 7_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("engine exposes live configured locale and localizes image-only prompt fallback", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-locale-engine-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const history = join(root, "history.json");
  const promptLog = join(root, "prompts.jsonl");
  const configFile = join(home, "config.json");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const port = 24_000 + Math.floor(Math.random() * 1_500);
  const token = "c".repeat(64);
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
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const readLocale = async () => {
    const response = await fetch(`${baseUrl}/v1/locale`, { headers });
    return { response, body: await response.json() };
  };
  const setLocale = (locale) => {
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.locale = locale;
    writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  };
  const readPrompts = () => {
    if (!existsSync(promptLog)) return [];
    return readFileSync(promptLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  const sendImageOnlyPrompt = async () => {
    const created = await fetch(`${baseUrl}/v1/sessions`, { method: "POST", headers, body: "{}" });
    assert.equal(created.status, 201);
    const { session } = await created.json();
    const response = await fetch(`${baseUrl}/v1/sessions/${session.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "",
        attachments: [
          {
            name: "pixel.png",
            mimeType: "image/png",
            data: Buffer.from("fake-png").toString("base64"),
          },
        ],
      }),
    });
    assert.equal(response.status, 202);
  };

  const unauthorized = await fetch(`${baseUrl}/v1/locale`);
  assert.equal(unauthorized.status, 401);

  const initial = await readLocale();
  assert.equal(initial.response.status, 200);
  assert.equal(initial.response.headers.get("cache-control"), "no-store");
  assert.deepEqual(initial.body, { locale: "es" });

  setLocale("en");
  assert.deepEqual((await readLocale()).body, { locale: "en" });

  await sendImageOnlyPrompt();
  const prompts = await waitFor(() => {
    const current = readPrompts();
    return current.length >= 1 ? current : null;
  }, "first image-only prompt");
  assert.equal(prompts[0].message, "Attached image");
  assert.equal(prompts[0].images, 1);

  setLocale("es");
  assert.deepEqual((await readLocale()).body, { locale: "es" });

  await sendImageOnlyPrompt();
  const promptsAfter = await waitFor(() => {
    const current = readPrompts();
    return current.length >= 2 ? current : null;
  }, "second image-only prompt");
  assert.equal(promptsAfter[1].message, "Imagen adjunta");
  assert.equal(promptsAfter[1].images, 1);

  setLocale("fr");
  assert.deepEqual((await readLocale()).body, { locale: "es" });
});
